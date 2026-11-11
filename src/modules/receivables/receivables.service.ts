import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  Logger,
} from '@nestjs/common';
import { Prisma, TenderMode } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { ageBills, assessCredit, CreditStandingService, standingOf } from '../customers/credit-standing.service';
import { CustomersService } from '../customers/customers.service';
import { ageingBuckets, AGE_BUCKETS } from '../customers/ageing.util';
import { ReceiptLedgerService, MintedReceipt } from './receipt-ledger.service';
import {
  RecordCollectionDto,
  CounterSaleReceiptDto,
  ListReceiptsQueryDto,
  ReceivablesOverviewQueryDto,
  PaymentComponentDto,
} from './dto/receivables.dto';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { dateRange, orderByStable, searchAcross } from '../../common/dto/list-query';
import { pageOrCursor } from '../../common/dto/keyset-list';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import {
  CASH_CUSTODY,
  CUSTOMER_AUDIT_ACTIONS,
  ERROR_CODES,
  RECEIPT_CONTEXT,
  UNASSIGNED_OWNER,
} from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { addDays, businessDayRange, startOfBusinessToday } from '../../common/utils/date.util';

export interface ChargedToAccountEvent {
  orderId: string;
  orderNo?: string;
  companyId: string;
  customerId: string;
  invoiceNo: string;
  amount: number;
  billedAt: string;
  // The business date it falls due
  dueDate: string;
  tripId?: string | null;
}

export interface DeliveredEvent {
  tripId: string;
  orderId: string;
  deliveredByDriverId: string;
  deliveredAt?: string;
  collection?: PaymentComponentDto[];
}

@Injectable()
export class ReceivablesService {
  private readonly logger = new Logger(ReceivablesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: ReceiptLedgerService,
    private readonly creditStanding: CreditStandingService,
    private readonly customers: CustomersService,
    private readonly orders: OrderReaderService,
    private readonly staff: StaffReaderService,
  ) {}

  /**
   * The book's open bills by age, in the demo's buckets (not due, 0-7, 8-15, 16-30, over 30 days overdue), as one statement.
   * The literal "pending" > 0 is what lets the partial index customer_bills_companyId_dueDate_open_idx serve it in any plan:
   * Prisma's "pending" > $n under a generic plan cannot prove the index's predicate (migration 20261110100000).
   */
  private async ageingBuckets(companyId: string, today: Date): Promise<{ _sum: { pending: Prisma.Decimal | null }; _count: { _all: number } }[]> {
    const ago = (days: number) => addDays(today, -days).toISOString();
    const rows = await this.prisma.$queryRaw<{ bucket: number; amount: Prisma.Decimal | null; bills: number }[]>`
      SELECT CASE
               WHEN "dueDate" >= ${today.toISOString()}::timestamp THEN 0
               WHEN "dueDate" >= ${ago(7)}::timestamp THEN 1
               WHEN "dueDate" >= ${ago(15)}::timestamp THEN 2
               WHEN "dueDate" >= ${ago(30)}::timestamp THEN 3
               ELSE 4
             END AS bucket,
             SUM(pending) AS amount,
             COUNT(*)::int AS bills
        FROM customer_bills
       WHERE "companyId" = ${companyId} AND pending > 0
       GROUP BY 1`;
    const byBucket = new Map(rows.map((r) => [Number(r.bucket), r]));
    return [0, 1, 2, 3, 4].map((i) => ({ _sum: { pending: byBucket.get(i)?.amount ?? null }, _count: { _all: Number(byBucket.get(i)?.bills ?? 0) } }));
  }

  /** Every customer with what it owes, aged by the demo's buckets, largest outstanding first. */
  async getOverview(companyId: string, query: ReceivablesOverviewQueryDto) {
    const where: Prisma.CustomerWhereInput = { companyId };
    if (query.customerType) where.customerType = query.customerType;
    if (query.channel) where.channel = query.channel;
    if (query.ownerId === UNASSIGNED_OWNER) {
      where.ownerId = null;
      where.sisterCompany = null;
    } else if (query.ownerId) {
      where.ownerId = query.ownerId;
    }
    const or = searchAcross(query.search, ['name', 'code']);
    if (or) where.OR = or;

    const today = startOfBusinessToday();

    const [customers, total, totals, [notDue, d0to7, d8to15, d16to30, d30plus]] = await Promise.all([
      this.prisma.customer.findMany({
        where,
        include: { owner: true },
        skip: query.skip,
        take: query.limit,
        orderBy: orderByStable(query.sortBy ?? 'currentOutstanding', query.sortOrder ?? 'desc'),
      }),
      this.prisma.customer.count({ where }),
      this.prisma.customer.aggregate({
        where: { companyId },
        _sum: { currentOutstanding: true },
      }),
      this.ageingBuckets(companyId, today),
    ]);

    const ids = customers.map((c) => c.id);
    const [bills, rules, lastReceipts, withDues, credits] = await Promise.all([
      this.creditStanding.loadOpenBills(ids),
      this.creditStanding.rules(companyId),
      this.prisma.receipt.groupBy({ by: ['customerId'], where: { companyId, customerId: { in: ids } }, _max: { createdAt: true } }),
      this.prisma.customer.count({ where: { companyId, currentOutstanding: { gt: 0 } } }),
      this.prisma.creditNote.groupBy({ by: ['customerId'], where: { companyId, customerId: { in: ids }, status: 'ISSUED', onAccount: { gt: 0 } }, _sum: { onAccount: true } }),
    ]);
    const onAccount = new Map(credits.map((c) => [c.customerId, c._sum.onAccount]));
    const lastAt = new Map(lastReceipts.map((r) => [r.customerId, r._max.createdAt]));

    const items = customers.map((c) => {
      const open = bills.get(c.id) ?? [];
      const standing = standingOf(c, open, rules);
      const aged = ageBills(open);
      return {
        customer: this.customers.toCustomerView(c, bills, rules),
        customerId: c.id,
        code: c.code,
        name: c.name,
        customerType: c.customerType,
        area: c.area,
        phone: c.phone,
        creditLimit: toNumber(c.creditLimit),
        currentOutstanding: toNumber(c.currentOutstanding),
        // Credit not yet set against a bill. currentOutstanding is already net of it, and can go below zero
        onAccount: toNumber(onAccount.get(c.id)),
        buckets: ageingBuckets(aged),
        overdueAmount: standing.overdueAmount,
        oldestOverdueDays: standing.oldestOverdueDays,
        // Sum of pending x days past due: weights old money more than new
        riskScore: toNumber(aged.reduce((acc, b) => acc.plus(dec(b.pending).times(b.overdueDays)), ZERO)),
        openBills: aged.length,
        lastReceiptAt: lastAt.get(c.id)?.toISOString() ?? null,
        stage: standing.stage,
      };
    });

    const overdueTotal = [d0to7, d8to15, d16to30, d30plus].reduce((acc, b) => acc.plus(dec(b._sum.pending)), ZERO);
    const buckets = [notDue, d0to7, d8to15, d16to30, d30plus].map((b, i) => ({
      ...AGE_BUCKETS[i],
      amount: toNumber(b._sum.pending),
      bills: b._count._all,
    }));

    return {
      summary: {
        totalOutstanding: toNumber(totals._sum.currentOutstanding),
        customersWithOutstanding: withDues,
        overdueTotal: toNumber(overdueTotal),
        buckets,
      },
      ...buildPaginatedResponse(items, total, query.page, query.limit),
    };
  }

  /** A payment against old bills, split across tender modes: an RCT receipt, and standing recomputed from the bills. */
  async recordCollection(user: RequestUser, companyId: string, dto: RecordCollectionDto) {
    const customer = await this.prisma.customer.findFirst({ where: { id: dto.customerId, companyId } });
    if (!customer) {
      throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_NOT_FOUND, message: `Customer ${dto.customerId} does not exist` });
    }
    if (dto.allocation === 'SELECTED' && !dto.billIds?.length) {
      throw new BadRequestException({ error: ERROR_CODES.NO_BILLS, message: 'Select at least one bill to settle.' });
    }

    const components = this.ledger.normalizeTenders(dto.components);
    const total = this.ledger.sumComponents(components);
    const cash = this.ledger.sumCash(components);
    if (dto.cashTendered !== undefined && dec(dto.cashTendered).lt(cash)) {
      throw new BadRequestException({ error: ERROR_CODES.CASH_SHORT, message: `Notes tendered are less than the ${formatInr(cash)} cash portion.` });
    }
    const change = dto.cashTendered !== undefined ? dec(dto.cashTendered).minus(cash) : ZERO;

    // Desk staff drop cash straight into the drawer; field collectors hold it until handover
    const isDesk = this.hasPermission(user, PERMISSIONS.CASH_DESK_RECONCILE);
    const cashCustody = cash.gt(0) && !isDesk ? CASH_CUSTODY.HELD : CASH_CUSTODY.DESK;

    // Reads before the transaction: they reach another database
    const rules = await this.creditStanding.rules(companyId);
    const before = standingOf(customer, (await this.creditStanding.loadOpenBills([customer.id])).get(customer.id) ?? [], rules).stage;

    const { receipt, standing } = await this.prisma.$transaction(async (tx) => {
      const allocations = await this.ledger.allocate(tx, {
        customerId: customer.id,
        amount: total,
        billIds: dto.allocation === 'SELECTED' ? dto.billIds : undefined,
      });

      const minted = await this.ledger.mint(tx, {
        companyId,
        customerId: customer.id,
        context: RECEIPT_CONTEXT.COLLECTION,
        total,
        change,
        cashCustody,
        createdBy: user.id,
        components,
        allocations,
      });
      const after = await tx.customer.findUniqueOrThrow({ where: { id: customer.id } });
      const standingNow = standingOf(after, (await this.creditStanding.loadOpenBills([customer.id], tx)).get(customer.id) ?? [], rules);
      await tx.customerAuditLog.create({
        data: {
          companyId,
          action: CUSTOMER_AUDIT_ACTIONS.COLLECTION,
          customerId: customer.id,
          detail: `${minted.receiptNo}: ${formatInr(total)} from ${customer.name} against ${allocations.map((a) => `${a.ref} ${formatInr(a.amount)}`).join(', ')}${
            before !== standingNow.stage ? `; credit standing ${before} → ${standingNow.stage}` : ''
          }`,
          actorId: user.id,
          actorRole: user.roleCode ?? 'UNKNOWN',
          refs: { receiptId: minted.id, receiptNo: minted.receiptNo, receiptContext: minted.context, amount: toNumber(total), against: allocations.map((a) => a.ref).join(', ') },
        },
      });
      await this.ledger.publishMinted(tx, minted);
      return { receipt: minted, standing: standingNow };
    });

    return { receipt: this.ledger.toReceiptView(receipt), standing, change: toNumber(change) };
  }

  /**
   * Counter sale receipt, triggered by order-sales-service on counter checkout, for what was paid now: an on-account part
   * reaches the ledger through choice.order.charged_to_account. Tendered cash above the cash part is change, kept off the receipt.
   */
  async recordCounterSale(user: RequestUser, companyId: string, dto: CounterSaleReceiptDto) {
    // Idempotent per order: a caller retrying after a timeout gets the receipt already minted
    const minted = await this.findCounterReceipt(dto.orderId);
    if (minted && minted.companyId !== companyId) {
      throw new NotFoundException({
        error: ERROR_CODES.RECEIPT_NOT_FOUND,
        message: `No counter receipt for order ${dto.orderId} in ${companyId}`,
      });
    }
    if (minted) return this.ledger.toReceiptView(minted);

    await this.assertCustomerExists(companyId, dto.customerId);

    const amount = dec(dto.amount);
    // This route is open to anyone at the counter, so a receipt must be for a real order: this book, this customer, not above its total
    const order = (await this.orders.ordersOf([dto.orderId])).get(dto.orderId);
    if (!order || order.companyId !== companyId || order.customerId !== dto.customerId || amount.gt(order.grandTotal)) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.COUNTER_RECEIPT_MISMATCH,
        message: `The receipt does not match order ${dto.orderId}`,
      });
    }
    const components = this.ledger.normalizeTenders(dto.components);
    const tendered = this.ledger.sumComponents(components);
    const cash = this.ledger.sumCash(components);
    const change = tendered.minus(amount);

    if (change.lt(0)) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.COLLECTION_AMOUNT_MISMATCH,
        message: `Tendered ${formatInr(tendered)} is less than the ${formatInr(amount)} paid`,
        details: { tendered: toNumber(tendered), amount: toNumber(amount), shortage: toNumber(change.negated()) },
      });
    }
    if (change.gt(cash)) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.COLLECTION_AMOUNT_MISMATCH,
        message: 'Change can only be returned against cash tendered; non-cash tenders must not exceed the invoice value',
        details: { tendered: toNumber(tendered), amount: toNumber(amount), cashTendered: toNumber(cash) },
      });
    }

    let receipt: MintedReceipt;
    try {
      receipt = await this.prisma.$transaction(async (tx) => {
        const created = await this.ledger.mint(tx, {
          companyId,
          customerId: dto.customerId,
          orderId: dto.orderId,
          context: RECEIPT_CONTEXT.COUNTER,
          total: amount,
          change,
          cashCustody: CASH_CUSTODY.DESK,
          createdBy: user.id,
          components: this.withoutChange(components, change),
          allocations: [],
        });
        await this.ledger.publishMinted(tx, created);
        return created;
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.findCounterReceipt(dto.orderId);
        if (winner) return this.ledger.toReceiptView(winner);
      }
      throw err;
    }

    return this.ledger.toReceiptView(receipt);
  }

  // The receipt carries the cash kept, as the demo: the drawer, the registers and the overview all add it up
  private withoutChange(components: PaymentComponentDto[], change: Prisma.Decimal): PaymentComponentDto[] {
    let left = change;
    return components
      .map((c) => {
        if (c.mode !== TenderMode.CASH || left.lte(0)) return c;
        const taken = Prisma.Decimal.min(left, dec(c.amount));
        left = left.minus(taken);
        return { ...c, amount: toNumber(dec(c.amount).minus(taken)) };
      })
      .filter((c) => c.amount > 0);
  }

  private findCounterReceipt(orderId: string) {
    return this.prisma.receipt.findUnique({
      where: { orderId_context: { orderId, context: RECEIPT_CONTEXT.COUNTER } },
      include: { components: true, allocations: true },
    });
  }

  async listReceipts(companyId: string, query: ListReceiptsQueryDto) {
    const where: Prisma.ReceiptWhereInput = { companyId };
    if (query.customerId) where.customerId = query.customerId;
    if (query.orderId) where.orderId = query.orderId;
    if (query.tripId) where.tripId = query.tripId;
    if (query.context?.length) where.context = { in: query.context };
    const createdAt = dateRange(query.from, query.to);
    if (createdAt) where.createdAt = createdAt;

    // page or cursor on (sortBy, id); createdAt is served by [companyId, createdAt desc, id desc] (AGENT.md §3.3)
    const sortBy = query.sortBy ?? 'createdAt';
    const { rows: receipts, pagination, nextCursor } = await pageOrCursor(
      query,
      { sortBy, sortOrder: query.sortOrder ?? 'desc', date: sortBy === 'createdAt' },
      where,
      (args) =>
        this.prisma.receipt.findMany({
          ...args,
          include: { components: true, allocations: true, customer: { select: { id: true, code: true, name: true, gstin: true, phone: true } } },
        }),
      (w) => this.prisma.receipt.count({ where: w }),
    );
    const [orders, names] = await Promise.all([
      this.orders.ordersOf(receipts.map((r) => r.orderId ?? '')),
      this.staff.namesOf(receipts.map((r) => r.createdBy)),
    ]);

    const items = receipts.map((r) => {
      const order = r.orderId ? orders.get(r.orderId) : undefined;
      const name = names.get(r.createdBy);
      return {
        ...this.ledger.toReceiptView(r),
        customer: r.customer,
        // Null for collections against old bills: see allocations
        order: order ? { id: order.orderId, orderNo: order.orderNo, invoiceNo: order.invoiceNo, grandTotal: toNumber(order.grandTotal) } : null,
        user: name ? { id: r.createdBy, fullName: name } : null,
      };
    });
    return { items, pagination, nextCursor };
  }

  /**
   * choice.order.charged_to_account: a new bill-wise entry for what went on account, due after the credit days. Cash on
   * delivery never reaches here: it is not on account. Idempotent on the customer's invoice number (opening bills apart).
   */
  async handleChargedToAccount(event: ChargedToAccountEvent) {
    const customer = await this.prisma.customer.findUnique({ where: { id: event.customerId } });
    if (!customer) {
      this.logger.warn(`charged_to_account: unknown customer ${event.customerId}, skipping ${event.invoiceNo}`);
      return;
    }
    const existing = await this.prisma.customerBill.findUnique({
      where: {
        companyId_customerId_ref_opening: { companyId: customer.companyId, customerId: customer.id, ref: event.invoiceNo, opening: false },
      },
    });
    if (existing) return;

    const amount = dec(event.amount);
    // Read before the transaction opens: it reaches another database
    const rules = await this.creditStanding.rules(customer.companyId);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.customerBill.create({
          data: {
            companyId: customer.companyId,
            customerId: customer.id,
            ref: event.invoiceNo,
            billDate: new Date(event.billedAt),
            dueDate: businessDayRange(event.dueDate).start,
            amount,
            pending: amount,
            orderId: event.orderId,
            tripId: event.tripId ?? null,
          },
        });
        const after = await tx.customer.update({
          where: { id: customer.id },
          data: { currentOutstanding: { increment: amount } },
        });

        const bills = (await this.creditStanding.loadOpenBills([customer.id], tx)).get(customer.id) ?? [];
        const standing = assessCredit(after, bills, rules, ZERO, 'CREDIT');
        if (standing.stage === 'BLOCK') {
          await this.creditStanding.emitBreach(tx, after, standing, 'BILL_POSTED');
        }
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return;
      throw err;
    }
  }

  /**
   * choice.logistics.delivered: mint a DELIVERY receipt for what the driver collected. It settles a cash-on-delivery
   * invoice, never on account, so no bill moves. Idempotent on (orderId, DELIVERY context).
   */
  async handleDelivered(event: DeliveredEvent) {
    const validModes = Object.values(TenderMode) as string[];
    const components = (event.collection ?? []).filter(
      (c) => c && validModes.includes(c.mode) && Number(c.amount) > 0,
    );
    if (components.length === 0) return;

    const duplicate = await this.prisma.receipt.findFirst({
      where: { orderId: event.orderId, context: RECEIPT_CONTEXT.DELIVERY },
      select: { id: true },
    });
    if (duplicate) return;

    // Read before the transaction opens: it reaches another database. A failed read retries the message
    const order = (await this.orders.ordersOf([event.orderId])).get(event.orderId);
    if (!order) {
      this.logger.warn(`delivered ${event.orderId}: order not found, cannot attribute collection`);
      return;
    }

    const total = this.ledger.sumComponents(components);
    await this.prisma.$transaction(async (tx) => {
      const receipt = await this.ledger.mint(tx, {
        companyId: order.companyId,
        customerId: order.customerId,
        orderId: event.orderId,
        tripId: event.tripId,
        context: RECEIPT_CONTEXT.DELIVERY,
        total,
        cashCustody: CASH_CUSTODY.HELD,
        createdBy: event.deliveredByDriverId,
        components,
        allocations: [],
      });
      await this.ledger.publishMinted(tx, receipt);
    });
  }

  private async assertCustomerExists(companyId: string, customerId: string) {
    const exists = await this.prisma.customer.findFirst({
      where: { id: customerId, companyId },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException({
        error: ERROR_CODES.CUSTOMER_NOT_FOUND,
        message: `Customer ${customerId} does not exist`,
      });
    }
  }

  private hasPermission(user: RequestUser, permission: string): boolean {
    const perms = user.permissions ?? [];
    return perms.includes('*') || perms.includes('*.*') || perms.includes(permission);
  }
}
