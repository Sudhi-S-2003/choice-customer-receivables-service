import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxClient, OutboxService } from '../../infrastructure/messaging/outbox.service';
import {
  ERROR_CODES,
  KAFKA_EVENTS,
  KAFKA_TOPICS,
} from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { NUMBER_PENDING_TEXT } from '../../common/utils/voucher-number.util';
import { inChunks, MAX_BINDS } from '../../common/dto/bounded-list';
import { addDays, businessToday, fromDbDate, InstantLike } from '../../common/utils/date.util';
import { AGE_BUCKETS, AgeBucket, ageingBuckets, daysOverdue } from './ageing.util';
import { ComplianceSettingsReaderService, CreditRules } from '../../infrastructure/readers/compliance-settings-reader.service';
import { cycleOf } from './credit-terms.rules';

export type StandingStage = 'GOOD' | 'WARN' | 'BLOCK';

export interface BillFacts {
  id: string;
  customerId: string;
  ref: string | null; // null while the sale waits for its number from Tally (0.2.0 step 4-3)
  // A DATE column: UTC midnight of the bill's business date (the invoice date, or the opening file's date)
  billDate: Date;
  // A DATE column: UTC midnight of the business date it falls due
  dueDate: Date;
  amount: Prisma.Decimal;
  pending: Prisma.Decimal;
  orderId: string | null;
}

/** What all of a customer's open bills come to, aged on today's business date. */
export interface OpenTotals {
  count: number;
  overdueAmount: Prisma.Decimal;
  /** The bill longest past due, null when none is. */
  oldestOverdue: { ref: string | null; days: number } | null;
  buckets: { key: AgeBucket; label: string; amount: number; bills: number }[];
  /** Sum of pending x days past due: weights old money more than new. */
  riskScore: number;
}

/**
 * A customer's open bills as a standing reads them (loadOpenBills): `bills` the most overdue few (none for a list row), `totals` what all
 * of its open bills come to, summed by PostgreSQL. totals is null only where a caller passes bills alone (worked out from them).
 */
export interface OpenBills {
  bills: BillFacts[];
  totals: OpenTotals | null;
}

/** The ledger's open bills, oldest by bill date: at most this many (its first page only; a cursor page leaves them out since step 2a-2). */
export const MAX_BILLS_OF_ONE = 1_000;
/**
 * The bills a customer view, a credit check or a payment's standing shows (0.2.0 A4): the most overdue, with billsTotal saying how many
 * are open in all. Every open bill is a page of GET /customers/:id/open-bills. A list row (GET /customers, GET /receivables) shows none.
 */
export const MOST_OVERDUE_SHOWN = 20;

/** One customer's row of openTotals. */
interface OpenTotalsRow {
  customerId: string;
  bills: number;
  overdue: Prisma.Decimal;
  oldest_days: number;
  oldest_ref: string | null;
  risk: Prisma.Decimal;
  a0: Prisma.Decimal;
  a1: Prisma.Decimal;
  a2: Prisma.Decimal;
  a3: Prisma.Decimal;
  a4: Prisma.Decimal;
  n0: number;
  n1: number;
  n2: number;
  n3: number;
  n4: number;
}

/** The figures of some open bills, when those are all of a customer's. */
function totalsOf(aged: AgedBill[]): OpenTotals {
  const overdue = aged.filter((b) => b.overdueDays > 0);
  const oldest = overdue.reduce<AgedBill | null>((o, b) => (!o || b.overdueDays > o.overdueDays ? b : o), null);
  return {
    count: aged.length,
    overdueAmount: overdue.reduce((acc, b) => acc.plus(b.pending), ZERO),
    oldestOverdue: oldest && { ref: oldest.ref, days: oldest.overdueDays },
    buckets: ageingBuckets(aged),
    riskScore: toNumber(aged.reduce((acc, b) => acc.plus(dec(b.pending).times(b.overdueDays)), ZERO)),
  };
}

const openOf = (bills: BillFacts[] | OpenBills): OpenBills => (Array.isArray(bills) ? { bills, totals: null } : bills);

/** A customer's open bills aged, in the order given, with the figures of all of them. */
export function agedOpen(open: BillFacts[] | OpenBills | undefined, now: InstantLike = new Date()): { bills: AgedBill[]; totals: OpenTotals } {
  const { bills, totals } = openOf(open ?? []);
  const aged = ageBills(bills, now);
  return { bills: aged, totals: totals ?? totalsOf(aged) };
}

export interface AgedBill {
  id: string;
  ref: string | null;
  billDate: string;
  dueDate: string;
  amount: number;
  pending: number;
  orderId: string | null;
  /** Days past the due date: 0 when due today or later, 1 when it was due yesterday. */
  overdueDays: number;
}

/** The demo's CreditAssessment. */
export interface CreditStanding {
  stage: StandingStage;
  reasons: string[];
  /** False for cash and UPI orders: they never add to the ledger, so never block. */
  applies: boolean;
  limit: number;
  outstanding: number;
  overdueAmount: number;
  oldestOverdueDays: number;
  available: number;
  orderAmount: number;
  projected: number;
  availableAfter: number;
  /** null when money is owed with no limit at all (the demo's Infinity, which JSON cannot carry). */
  utilisationPct: number | null;
  /** The most overdue open bills (MOST_OVERDUE_SHOWN at most; none on a list row), and how many are open in all. */
  bills: AgedBill[];
  billsTotal: number;
}

type CreditCustomer = { creditLimit: Prisma.Decimal; currentOutstanding: Prisma.Decimal };

/** The open bills as read (open only, in the order PostgreSQL gave them), aged in that order. */
export function ageBills(bills: BillFacts[], now: InstantLike = new Date()): AgedBill[] {
  return bills.map((b) => ({
    id: b.id,
    ref: b.ref,
    billDate: fromDbDate(b.billDate),
    dueDate: fromDbDate(b.dueDate),
    amount: toNumber(b.amount),
    pending: toNumber(b.pending),
    orderId: b.orderId,
    overdueDays: daysOverdue(b.dueDate, now),
  }));
}

/**
 * Dual-stage credit control, port of the blueprint's services/credit.ts. Keep it in step with order-sales-service's
 * credit-policy.ts.
 *   Warn:  overdue bills inside the grace window, or utilisation at or above the warn %.
 *   Block: projected outstanding above the limit, no credit facility, or a bill overdue past the grace window.
 */
export function assessCredit(
  customer: CreditCustomer,
  open: BillFacts[] | OpenBills,
  rules: CreditRules,
  orderAmount: Prisma.Decimal,
  paymentMode: string | null,
  now: Date = new Date(),
): CreditStanding {
  const { bills, totals } = agedOpen(open, now);
  const applies = paymentMode === 'CREDIT';
  const { overdueAmount, oldestOverdue: oldest } = totals;
  const oldestOverdueDays = oldest?.days ?? 0;
  const limit = customer.creditLimit;
  const projected = customer.currentOutstanding.plus(applies ? orderAmount : ZERO);
  const pct = limit.gt(0) ? projected.times(100).div(limit).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : null;

  const block: string[] = [];
  const warn: string[] = [];
  if (applies && limit.lte(0)) block.push('No credit facility on this account');
  if (applies && limit.gt(0) && projected.gt(limit)) block.push(`Exceeds credit limit by ${formatInr(projected.minus(limit))}`);
  if (oldest && oldestOverdueDays > rules.overdueGraceDays) {
    (applies ? block : warn).push(`Bill ${oldest.ref ?? NUMBER_PENDING_TEXT} overdue ${oldestOverdueDays} days (grace ${rules.overdueGraceDays})`);
  } else if (overdueAmount.gt(0)) {
    warn.push(`${formatInr(overdueAmount)} overdue, oldest ${oldestOverdueDays} day${oldestOverdueDays === 1 ? '' : 's'} past due`);
  }
  if (limit.gt(0) && pct !== null && pct.gte(rules.warnPct) && projected.lte(limit)) {
    warn.push(`${pct.toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toString()}% of credit limit used`);
  }

  return {
    stage: block.length ? 'BLOCK' : warn.length ? 'WARN' : 'GOOD',
    reasons: [...block, ...warn],
    applies,
    limit: toNumber(limit),
    outstanding: toNumber(customer.currentOutstanding),
    overdueAmount: toNumber(overdueAmount),
    oldestOverdueDays,
    available: toNumber(limit.minus(customer.currentOutstanding)),
    orderAmount: toNumber(orderAmount),
    projected: toNumber(projected),
    availableAfter: toNumber(limit.minus(projected)),
    utilisationPct: pct !== null ? toNumber(pct) : projected.gt(0) ? null : 0,
    bills,
    billsTotal: totals.count,
  };
}

/** Standing before any new order. Cash-only accounts are never blocked by it. */
export function standingOf(customer: CreditCustomer, bills: BillFacts[] | OpenBills, rules: CreditRules): CreditStanding {
  return assessCredit(customer, bills, rules, ZERO, customer.creditLimit.gt(0) ? 'CREDIT' : null);
}

@Injectable()
export class CreditStandingService {
  private readonly logger = new Logger(CreditStandingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly settings: ComplianceSettingsReaderService,
  ) {}

  /**
   * This company's warning percentage and overdue grace, fresh on every use (AGENT.md §3.10). Read before a transaction.
   */
  rules(companyId: string): Promise<CreditRules> {
    return this.settings.getSettings(companyId);
  }

  /** The same for a page showing standing, never a decision (0.2.0 F15): an outage shows it by the constants, not a refusal. */
  displayRules(companyId: string): Promise<CreditRules> {
    return this.settings.creditRulesForDisplay(companyId);
  }

  /**
   * What a standing needs of these customers' open bills (0.2.0 A1, A4): the figures of all of them, summed by PostgreSQL over the partial
   * index of each customer's open bills (no bill is read for them), and, with `shown`, each customer's most overdue bills, that many at
   * most. A list row asks for none; one customer's view, credit check or payment for MOST_OVERDUE_SHOWN. Raw SQL with the literal
   * pending > 0: a bound pending > $n cannot prove the indexes' condition in a generic plan. A customer with no open bill is not in the
   * answer. The statements run one after the other (`db` may be a transaction).
   */
  async loadOpenBills(customerIds: string[], db: Prisma.TransactionClient = this.prisma, shown = 0): Promise<Map<string, OpenBills>> {
    const ids = [...new Set(customerIds)];
    const result = new Map<string, OpenBills>();
    if (ids.length === 0) return result;
    for (const [id, totals] of await this.openTotals(ids, db)) result.set(id, { bills: [], totals });
    if (shown > 0) {
      for (const bill of await this.mostOverdue(ids, shown, db)) result.get(bill.customerId)?.bills.push(bill);
    }
    return result;
  }

  /**
   * Each customer's most overdue open bills, `shown` at most: by due date, then id, read in that order from the partial index of the
   * customer's open bills by due date (the customer as a range and in the ORDER BY, so only an index that starts with it and goes on by
   * due date and id gives the order: by equality the planner may read all of a customer's bills by a smaller index and sort them).
   */
  private async mostOverdue(customerIds: string[], shown: number, db: Prisma.TransactionClient): Promise<BillFacts[]> {
    return inChunks(customerIds, (ids) => db.$queryRaw<BillFacts[]>`
      SELECT b.id, b."customerId", b.ref, b."billDate", b."dueDate", b.amount, b.pending, b."orderId"
        FROM unnest(${ids}::uuid[]) AS c(id)
       CROSS JOIN LATERAL (
         SELECT * FROM customer_bills WHERE "customerId" >= c.id AND "customerId" <= c.id AND pending > 0 ORDER BY "customerId", "dueDate", id LIMIT ${shown}
       ) b
       ORDER BY b."customerId", b."dueDate", b.id`, MAX_BINDS);
  }

  /**
   * One customer's open bills, the oldest by bill date, `take` at most (the ledger's first page): read in that order from the partial
   * index of the customer's open bills by bill date (the customer as a range, as mostOverdue says why).
   */
  async oldestOpenBills(customerId: string, take: number): Promise<BillFacts[]> {
    return this.prisma.$queryRaw<BillFacts[]>`
      SELECT id, "customerId", ref, "billDate", "dueDate", amount, pending, "orderId" FROM customer_bills
       WHERE "customerId" >= ${customerId}::uuid AND "customerId" <= ${customerId}::uuid AND pending > 0
       ORDER BY "customerId", "billDate", id LIMIT ${take}`;
  }

  /**
   * What every open bill of these customers comes to, one row a customer, summed by PostgreSQL on the partial index of a customer's open
   * bills: how many, what is past due, the bill longest past due (by due date, then bill date and id: the one totalsOf picks), the risk
   * score, and each age bucket's amount and bills, by days past the due date on today's business date as ageBucket counts them.
   */
  private async openTotals(customerIds: string[], db: Prisma.TransactionClient): Promise<Map<string, OpenTotals>> {
    const today = businessToday();
    const [d7, d15, d30] = [7, 15, 30].map((days) => addDays(today, -days));
    const rows = await inChunks(customerIds, (ids) => db.$queryRaw<OpenTotalsRow[]>`
      SELECT "customerId",
             COUNT(*)::int AS bills,
             COALESCE(SUM(pending) FILTER (WHERE "dueDate" < ${today}::date), 0) AS overdue,
             GREATEST(${today}::date - MIN("dueDate"), 0)::int AS oldest_days,
             (ARRAY_AGG(ref ORDER BY "dueDate", "billDate", id))[1] AS oldest_ref,
             COALESCE(SUM(pending * GREATEST(${today}::date - "dueDate", 0)), 0) AS risk,
             COALESCE(SUM(pending) FILTER (WHERE "dueDate" >= ${today}::date), 0) AS a0,
             (COUNT(*) FILTER (WHERE "dueDate" >= ${today}::date))::int AS n0,
             COALESCE(SUM(pending) FILTER (WHERE "dueDate" >= ${d7}::date AND "dueDate" < ${today}::date), 0) AS a1,
             (COUNT(*) FILTER (WHERE "dueDate" >= ${d7}::date AND "dueDate" < ${today}::date))::int AS n1,
             COALESCE(SUM(pending) FILTER (WHERE "dueDate" >= ${d15}::date AND "dueDate" < ${d7}::date), 0) AS a2,
             (COUNT(*) FILTER (WHERE "dueDate" >= ${d15}::date AND "dueDate" < ${d7}::date))::int AS n2,
             COALESCE(SUM(pending) FILTER (WHERE "dueDate" >= ${d30}::date AND "dueDate" < ${d15}::date), 0) AS a3,
             (COUNT(*) FILTER (WHERE "dueDate" >= ${d30}::date AND "dueDate" < ${d15}::date))::int AS n3,
             COALESCE(SUM(pending) FILTER (WHERE "dueDate" < ${d30}::date), 0) AS a4,
             (COUNT(*) FILTER (WHERE "dueDate" < ${d30}::date))::int AS n4
        FROM customer_bills
       WHERE "customerId" = ANY(${ids}::uuid[]) AND pending > 0
       GROUP BY "customerId"`, MAX_BINDS);
    return new Map(
      rows.map((r): [string, OpenTotals] => {
        const days = Number(r.oldest_days);
        const amounts = [r.a0, r.a1, r.a2, r.a3, r.a4];
        const counts = [r.n0, r.n1, r.n2, r.n3, r.n4];
        return [
          r.customerId,
          {
            count: Number(r.bills),
            overdueAmount: dec(r.overdue),
            oldestOverdue: days > 0 ? { ref: (r.oldest_ref as string | null) ?? null, days } : null,
            buckets: AGE_BUCKETS.map((b, i) => ({ ...b, amount: toNumber(amounts[i]), bills: Number(counts[i]) })),
            riskScore: toNumber(r.risk),
          },
        ];
      }),
    );
  }

  /**
   * Real-time credit check used by order-sales-service before order submission. Credit data is never cached (AGENT.md §3.10).
   */
  async checkCredit(companyId: string, customerId: string, orderAmount: number, paymentMode = 'CREDIT') {
    // Billing profile lets order-sales-service price and tax the order from this single call
    const customer = await this.prisma.customer.findFirst({ where: { id: customerId, companyId } });
    if (!customer) {
      throw new NotFoundException({
        error: ERROR_CODES.CUSTOMER_NOT_FOUND,
        message: `Customer ${customerId} does not exist`,
      });
    }
    const [bills, rules] = await Promise.all([this.loadOpenBills([customerId], this.prisma, MOST_OVERDUE_SHOWN), this.rules(companyId)]);
    const amount = dec(orderAmount);
    const standing = assessCredit(customer, bills.get(customerId) ?? [], rules, amount, paymentMode);

    if (standing.stage === 'BLOCK') {
      // A credit check changes nothing in the database, so there is no transaction for this event to join
      await this.emitBreach(this.prisma, customer, standing, 'CREDIT_CHECK').catch((err: any) => {
        this.logger.error(`Credit breach alert for ${customerId} not saved: ${err?.code ?? err?.name}`);
      });
    }

    return {
      customerId,
      customerName: customer.name,
      customer: {
        code: customer.code,
        customerType: customer.customerType,
        gstin: customer.gstin,
        stateCode: customer.stateCode,
        priceLevelId: customer.priceLevelId,
        priceLevelCode: customer.priceLevelCode,
        creditDays: customer.creditDays,
        creditCycle: cycleOf(customer.creditCycle),
        active: customer.active,
      },
      orderAmount: toNumber(amount),
      creditLimit: toNumber(customer.creditLimit),
      currentOutstanding: toNumber(customer.currentOutstanding),
      projectedOutstanding: standing.projected,
      availableCredit: standing.available,
      allowed: standing.stage !== 'BLOCK',
      standing,
    };
  }

  async emitBreach(
    tx: OutboxClient,
    customer: { id: string; name: string; creditLimit: Prisma.Decimal; currentOutstanding: Prisma.Decimal },
    standing: CreditStanding,
    trigger: 'CREDIT_CHECK' | 'BILL_POSTED',
  ) {
    await this.outbox.add(tx, {
      topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
      key: customer.id,
      headers: { eventType: KAFKA_EVENTS.CREDIT_LIMIT_BREACHED },
      value: {
        eventType: KAFKA_EVENTS.CREDIT_LIMIT_BREACHED,
        customerId: customer.id,
        customerName: customer.name,
        trigger,
        creditLimit: toNumber(customer.creditLimit),
        currentOutstanding: toNumber(customer.currentOutstanding),
        projectedOutstanding: standing.projected,
        overdueAmount: standing.overdueAmount,
        oldestOverdueDays: standing.oldestOverdueDays,
        reasons: standing.reasons,
        timestamp: new Date().toISOString(),
      },
    });
  }
}
