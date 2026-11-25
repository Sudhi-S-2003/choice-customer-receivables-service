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
import { inChunks, MAX_BINDS } from '../../common/dto/bounded-list';
import { businessToday, fromDbDate, InstantLike } from '../../common/utils/date.util';
import { AGE_BUCKETS, AgeBucket, ageBucket, ageingBuckets, daysOverdue } from './ageing.util';
import { ComplianceSettingsReaderService, CreditRules } from '../../infrastructure/readers/compliance-settings-reader.service';
import { cycleOf } from './credit-terms.rules';

export type StandingStage = 'GOOD' | 'WARN' | 'BLOCK';

export interface BillFacts {
  id: string;
  customerId: string;
  ref: string;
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
  oldestOverdue: { ref: string; days: number } | null;
  buckets: { key: AgeBucket; label: string; amount: number; bills: number }[];
  /** Sum of pending x days past due: weights old money more than new. */
  riskScore: number;
}

/**
 * A customer's open bills: the oldest by bill date, at most MAX_BILLS_OF_ONE for one customer and MAX_BILLS_IN_LIST each for a page of
 * them. totals is null when those are all of its open bills (they are worked out from them), else what PostgreSQL summed over all.
 */
export interface OpenBills {
  bills: BillFacts[];
  totals: OpenTotals | null;
}

export const MAX_BILLS_OF_ONE = 1_000;
export const MAX_BILLS_IN_LIST = 100;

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

/** A customer's open bills aged, oldest first, with the figures of all of them. */
export function agedOpen(open: BillFacts[] | OpenBills | undefined, now: InstantLike = new Date()): { bills: AgedBill[]; totals: OpenTotals } {
  const { bills, totals } = openOf(open ?? []);
  const aged = ageBills(bills, now);
  return { bills: aged, totals: totals ?? totalsOf(aged) };
}

export interface AgedBill {
  id: string;
  ref: string;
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
  /** The oldest open bills, and how many there are in all. */
  bills: AgedBill[];
  billsTotal: number;
}

type CreditCustomer = { creditLimit: Prisma.Decimal; currentOutstanding: Prisma.Decimal };

/** Oldest bill first. */
export function ageBills(bills: BillFacts[], now: InstantLike = new Date()): AgedBill[] {
  return bills
    .filter((b) => b.pending.gt(0))
    .sort((a, b) => a.billDate.getTime() - b.billDate.getTime() || a.ref.localeCompare(b.ref))
    .map((b) => ({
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
    (applies ? block : warn).push(`Bill ${oldest.ref} overdue ${oldestOverdueDays} days (grace ${rules.overdueGraceDays})`);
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

  /**
   * The open bills of one customer, or of a page of them: for each the oldest, read in order from the partial index of the customer's
   * open bills by bill date (one more than is kept, to know whether there are more; the customer is a range and in the order, so
   * that index alone gives it: by equality the planner reads all of a customer's few bills by a smaller index and sorts them). Only a customer with more has all of its open bills read, summed by PostgreSQL. Raw SQL with the literal pending > 0: a bound pending > $n cannot prove the index's condition in
   * a generic plan, and would read the settled bills too. A customer with no open bill is not in the answer.
   */
  async loadOpenBills(customerIds: string[], db: Prisma.TransactionClient = this.prisma): Promise<Map<string, OpenBills>> {
    const result = new Map<string, OpenBills>();
    const most = customerIds.length === 1 ? MAX_BILLS_OF_ONE : MAX_BILLS_IN_LIST;
    const bills = await inChunks([...new Set(customerIds)], (ids) => db.$queryRaw<BillFacts[]>`
      SELECT b.id, b."customerId", b.ref, b."billDate", b."dueDate", b.amount, b.pending, b."orderId"
        FROM unnest(${ids}::text[]) AS c(id)
       CROSS JOIN LATERAL (
         SELECT * FROM customer_bills WHERE "customerId" >= c.id AND "customerId" <= c.id AND pending > 0 ORDER BY "customerId", "billDate", id LIMIT ${most + 1}
       ) b`, MAX_BINDS);
    for (const b of bills) {
      const open = result.get(b.customerId);
      if (open) open.bills.push(b);
      else result.set(b.customerId, { bills: [b], totals: null });
    }
    const more = [...result].filter(([, open]) => open.bills.length > most);
    if (more.length > 0) {
      const totals = await this.openTotals(more.map(([id]) => id), db);
      for (const [id, open] of more) {
        open.bills.sort((a, b) => a.billDate.getTime() - b.billDate.getTime() || (a.id < b.id ? -1 : 1));
        open.bills.length = most;
        open.totals = totals.get(id) ?? null;
      }
    }
    return result;
  }

  /** What every open bill of these customers comes to: reads them all. Ages and buckets as ageing.util.ts counts them. */
  private async openTotals(customerIds: string[], db: Prisma.TransactionClient): Promise<Map<string, OpenTotals>> {
    const today = businessToday();
    const rows = await inChunks(customerIds, (ids) => db.$queryRaw<{ customerId: string; days: number; ref: string; bills: number; amount: Prisma.Decimal }[]>`
      SELECT "customerId", GREATEST(${today}::date - "dueDate", 0) AS days, (array_agg(ref ORDER BY "billDate", ref))[1] AS ref, COUNT(*)::int AS bills, SUM(pending) AS amount
        FROM customer_bills
       WHERE "customerId" = ANY(${ids}::text[]) AND pending > 0
       GROUP BY 1, 2`, MAX_BINDS);
    const byCustomer = new Map<string, typeof rows>();
    for (const r of rows) byCustomer.set(r.customerId, [...(byCustomer.get(r.customerId) ?? []), r]);
    return new Map(
      [...byCustomer].map(([id, days]): [string, OpenTotals] => {
        const overdue = days.filter((d) => Number(d.days) > 0);
        const oldest = overdue.reduce<(typeof days)[number] | null>((o, d) => (!o || Number(d.days) > Number(o.days) ? d : o), null);
        const sum = (of: typeof days) => of.reduce((acc, d) => acc.plus(d.amount), ZERO);
        return [
          id,
          {
            count: days.reduce((n, d) => n + Number(d.bills), 0),
            overdueAmount: sum(overdue),
            oldestOverdue: oldest && { ref: oldest.ref, days: Number(oldest.days) },
            buckets: AGE_BUCKETS.map((b) => {
              const within = days.filter((d) => ageBucket(Number(d.days)) === b.key);
              return { ...b, amount: toNumber(sum(within)), bills: within.reduce((n, d) => n + Number(d.bills), 0) };
            }),
            riskScore: toNumber(days.reduce((acc, d) => acc.plus(dec(d.amount).times(Number(d.days))), ZERO)),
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
    const [bills, rules] = await Promise.all([this.loadOpenBills([customerId]), this.rules(companyId)]);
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
