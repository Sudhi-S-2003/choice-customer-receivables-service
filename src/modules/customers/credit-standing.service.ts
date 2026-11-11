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
import { businessDate, daysOverdue } from '../../common/utils/date.util';
import { ComplianceSettingsReaderService, CreditRules } from '../../infrastructure/readers/compliance-settings-reader.service';

export type StandingStage = 'GOOD' | 'WARN' | 'BLOCK';

export interface BillFacts {
  id: string;
  customerId: string;
  ref: string;
  billDate: Date;
  dueDate: Date;
  amount: Prisma.Decimal;
  pending: Prisma.Decimal;
  orderId: string | null;
}

export interface AgedBill {
  id: string;
  ref: string;
  billDate: string;
  dueDate: string;
  amount: number;
  pending: number;
  orderId: string | null;
  /** Days past the due date (0 when not yet due). */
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
  bills: AgedBill[];
}

type CreditCustomer = { creditLimit: Prisma.Decimal; currentOutstanding: Prisma.Decimal };

/** Oldest bill first. */
export function ageBills(bills: BillFacts[], now: Date = new Date()): AgedBill[] {
  return bills
    .filter((b) => b.pending.gt(0))
    .sort((a, b) => a.billDate.getTime() - b.billDate.getTime() || a.ref.localeCompare(b.ref))
    .map((b) => ({
      id: b.id,
      ref: b.ref,
      billDate: businessDate(b.billDate),
      dueDate: businessDate(b.dueDate),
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
  allBills: BillFacts[],
  rules: CreditRules,
  orderAmount: Prisma.Decimal,
  paymentMode: string | null,
  now: Date = new Date(),
): CreditStanding {
  const bills = ageBills(allBills, now);
  const applies = paymentMode === 'CREDIT';
  const overdue = bills.filter((b) => b.overdueDays > 0);
  const overdueAmount = overdue.reduce((acc, b) => acc.plus(b.pending), ZERO);
  const oldest = overdue.reduce<AgedBill | null>((o, b) => (!o || b.overdueDays > o.overdueDays ? b : o), null);
  const oldestOverdueDays = oldest?.overdueDays ?? 0;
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
  };
}

/** Standing before any new order. Cash-only accounts are never blocked by it. */
export function standingOf(customer: CreditCustomer, bills: BillFacts[], rules: CreditRules): CreditStanding {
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
   * The open bills of a page of customers. Bounded by the page: a customer's open bills are few. Raw SQL with the literal
   * "pending" > 0, so the partial index customer_bills_customerId_open_idx serves it in any plan (a bound "pending" > $n under
   * a generic plan cannot prove the index's predicate, and would fall back to the full ("customerId", "dueDate") index).
   */
  async loadOpenBills(customerIds: string[], db: Prisma.TransactionClient = this.prisma): Promise<Map<string, BillFacts[]>> {
    const result = new Map<string, BillFacts[]>();
    if (customerIds.length === 0) return result;
    const bills = await db.$queryRaw<BillFacts[]>`
      SELECT id, "customerId", ref, "billDate", "dueDate", amount, pending, "orderId"
        FROM customer_bills
       WHERE "customerId" = ANY(${customerIds}::text[]) AND pending > 0`;
    for (const b of bills) {
      const list = result.get(b.customerId);
      if (list) list.push(b);
      else result.set(b.customerId, [b]);
    }
    return result;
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
        defaultPriceLevel: customer.defaultPriceLevel,
        creditDays: customer.creditDays,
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
