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
import { agedOpen, assessCredit, CreditStandingService, standingOf } from '../customers/credit-standing.service';
import { CustomersService } from '../customers/customers.service';
import { AGE_BUCKETS, AgeBucket } from '../customers/ageing.util';
import { ReceiptLedgerService, MintedReceipt } from './receipt-ledger.service';
import {
  RecordCollectionDto,
  CounterSaleReceiptDto,
  ListReceiptsQueryDto,
  ReceivablesOverviewQueryDto,
  PaymentComponentDto,
} from './dto/receivables.dto';
import { assertShallow, boundedList, boundedMeta } from '../../common/dto/bounded-list';
import { cursorPage, decodeCursor } from '../../common/dto/cursor';
import { assertCursorValue, assertSortServed } from '../../common/dto/list-plan';
import { dateRange, escapeLike, searchAcross } from '../../common/dto/list-query';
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
import { addDays, businessDateOf, businessToday, parseBusinessDate, parseInstant, toDbDate } from '../../common/utils/date.util';

export interface ChargedToAccountEvent {
  orderId: string;
  orderNo?: string;
  companyId: string;
  customerId: string;
  invoiceNo: string;
  amount: number;
  // When the invoice was raised, RFC 3339 in UTC
  billedAt: string;
  // The invoice's business date, YYYY-MM-DD, the day the due date counts from (D-C1). When the event leaves it out, it is the
  // business date of billedAt in the business zone
  invoiceDate?: string;
  // The business date it falls due, YYYY-MM-DD
  dueDate: string;
  tripId?: string | null;
}

const RECEIPT_ROW_INCLUDE = {
  components: true,
  allocations: true,
  customer: { select: { id: true, code: true, name: true, gstin: true, phone: true } },
} satisfies Prisma.ReceiptInclude;
type ReceiptRow = Prisma.ReceiptGetPayload<{ include: typeof RECEIPT_ROW_INCLUDE }>;

/**
 * Each age bucket's due-date range, as business dates (YYYY-MM-DD, compared with the DATE column "dueDate"): what
 * ageBucket(daysOverdue(dueDate)) gives for a bill due inside it, and the CASE of ageingBuckets(). Not yet due from today on
 * (due today is not overdue); 0-7 days is due in the seven days before today.
 */
export function bucketBounds(today: string): Record<AgeBucket, { gte?: string; lt?: string }> {
  const ago = (days: number) => addDays(today, -days);
  return {
    CURRENT: { gte: today },
    D0_7: { gte: ago(7), lt: today },
    D8_15: { gte: ago(15), lt: ago(7) },
    D16_30: { gte: ago(30), lt: ago(15) },
    D30_PLUS: { lt: ago(30) },
  };
}

export interface DeliveredEvent {
  tripId: string;
  orderId: string;
  deliveredByDriverId: string;
  deliveredAt?: string;
  collection?: PaymentComponentDto[];
}

/** A search of the receipts reads up to this many customers one at a time. */
const MAX_SEARCH_CUSTOMERS = 20;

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
   * The literal "pending" > 0 is what lets the partial index customer_bills_companyId_open_idx serve it in any plan:
   * Prisma's "pending" > $n under a generic plan cannot prove the index's predicate (migration 20261110100000).
   */
  private async ageingBuckets(companyId: string, today: string): Promise<{ _sum: { pending: Prisma.Decimal | null }; _count: { _all: number } }[]> {
    const ago = (days: number) => addDays(today, -days);
    const rows = await this.prisma.$queryRaw<{ bucket: number; amount: Prisma.Decimal | null; bills: number }[]>`
      SELECT CASE
               WHEN "dueDate" >= ${today}::date THEN 0
               WHEN "dueDate" >= ${ago(7)}::date THEN 1
               WHEN "dueDate" >= ${ago(15)}::date THEN 2
               WHEN "dueDate" >= ${ago(30)}::date THEN 3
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

  /**
   * The customers the overview's filters select, as one SQL condition on customers c: the page, its count and the filtered
   * summary all use it, so they always agree. bucket and overdue look for an open bill (the literal pending > 0, so the
   * partial open-bill index serves the EXISTS) with its due date in the bucket's range, the ranges ageBucket(daysOverdue())
   * gives and ageingBuckets() counts. search matches name or code, case-insensitive, its wildcards escaped as searchAcross does.
   * A deactivated customer (M3) stays in while it owes money (its balance above zero): deactivation stops new business, it never
   * hides a debt from collections. One that owes nothing only with includeInactive.
   */
  private overviewFilter(companyId: string, query: ReceivablesOverviewQueryDto, today: string): Prisma.Sql {
    const parts: Prisma.Sql[] = [Prisma.sql`c."companyId" = ${companyId}`];
    if (!query.includeInactive) parts.push(Prisma.sql`(c.active OR c."currentOutstanding" > 0)`);
    if (query.customerType) parts.push(Prisma.sql`c."customerType" = ${query.customerType}::"CustomerType"`);
    if (query.channel) parts.push(Prisma.sql`c.channel = ${query.channel}::"CustomerChannel"`);
    if (query.ownerId === UNASSIGNED_OWNER) parts.push(Prisma.sql`c."ownerId" IS NULL AND c."sisterCompany" IS NULL`);
    else if (query.ownerId) parts.push(Prisma.sql`c."ownerId" = ${query.ownerId}`);
    if (query.search) {
      const pattern = `%${escapeLike(query.search)}%`;
      parts.push(Prisma.sql`(c.name ILIKE ${pattern} OR c.code ILIKE ${pattern})`);
    }
    if (query.bucket?.length) {
      const bounds = bucketBounds(today);
      const within = Prisma.join(
        query.bucket.map((key) => {
          const { gte, lt } = bounds[key];
          return Prisma.sql`(${gte ? Prisma.sql`b."dueDate" >= ${gte}::date` : Prisma.sql`TRUE`} AND ${lt ? Prisma.sql`b."dueDate" < ${lt}::date` : Prisma.sql`TRUE`})`;
        }),
        ' OR ',
      );
      parts.push(Prisma.sql`EXISTS (SELECT 1 FROM customer_bills b WHERE b."customerId" = c.id AND b.pending > 0 AND (${within}))`);
    }
    if (query.overdue !== undefined) {
      const overdue = Prisma.sql`EXISTS (SELECT 1 FROM customer_bills b WHERE b."customerId" = c.id AND b.pending > 0 AND b."dueDate" < ${today}::date)`;
      parts.push(query.overdue ? overdue : Prisma.sql`NOT ${overdue}`);
    }
    return Prisma.join(parts, ' AND ');
  }

  /**
   * The overview's summary for the filters in force: how many customers, what they owe, how many owe anything or have a bill
   * past due, and their open bills by age (amount, bills and customers per bucket). Two statements over overviewFilter.
   */
  private async filteredSummary(companyId: string, filter: Prisma.Sql, today: string) {
    const ago = (days: number) => addDays(today, -days);
    const [[totals], rows] = await Promise.all([
      this.prisma.$queryRaw<{ customers: number; outstanding: Prisma.Decimal | null; with_outstanding: number; overdue_customers: number }[]>`
        SELECT COUNT(*)::int AS customers,
               SUM(c."currentOutstanding") AS outstanding,
               (COUNT(*) FILTER (WHERE c."currentOutstanding" > 0))::int AS with_outstanding,
               (COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM customer_bills o WHERE o."customerId" = c.id AND o.pending > 0 AND o."dueDate" < ${today}::date)))::int AS overdue_customers
          FROM customers c
         WHERE ${filter}`,
      this.prisma.$queryRaw<{ bucket: number; amount: Prisma.Decimal | null; bills: number; customers: number }[]>`
        SELECT CASE
                 WHEN bl."dueDate" >= ${today}::date THEN 0
                 WHEN bl."dueDate" >= ${ago(7)}::date THEN 1
                 WHEN bl."dueDate" >= ${ago(15)}::date THEN 2
                 WHEN bl."dueDate" >= ${ago(30)}::date THEN 3
                 ELSE 4
               END AS bucket,
               SUM(bl.pending) AS amount,
               COUNT(*)::int AS bills,
               COUNT(DISTINCT bl."customerId")::int AS customers
          FROM customer_bills bl
          JOIN customers c ON c.id = bl."customerId"
         WHERE bl."companyId" = ${companyId} AND bl.pending > 0 AND ${filter}
         GROUP BY 1`,
    ]);
    const byBucket = new Map(rows.map((r) => [Number(r.bucket), r]));
    const buckets = AGE_BUCKETS.map((b, i) => ({
      ...b,
      amount: toNumber(byBucket.get(i)?.amount),
      bills: Number(byBucket.get(i)?.bills ?? 0),
      customers: Number(byBucket.get(i)?.customers ?? 0),
    }));
    return {
      customers: Number(totals?.customers ?? 0),
      totalOutstanding: toNumber(totals?.outstanding),
      customersWithOutstanding: Number(totals?.with_outstanding ?? 0),
      overdueCustomers: Number(totals?.overdue_customers ?? 0),
      overdueTotal: toNumber(rows.filter((r) => Number(r.bucket) > 0).reduce((acc, r) => acc.plus(dec(r.amount)), ZERO)),
      buckets,
    };
  }

  /**
   * The whole book's figures, whatever the filters: every customer's balance, and every open bill by age. Each reads the book's own
   * index (companyId, currentOutstanding, id), and the partial index of its open bills.
   */
  private async bookSummary(companyId: string, today: string) {
    const [[totals], [notDue, ...overdue]] = await Promise.all([
      this.prisma.$queryRaw<{ outstanding: Prisma.Decimal | null; with_outstanding: number }[]>`
        SELECT SUM("currentOutstanding") AS outstanding, (COUNT(*) FILTER (WHERE "currentOutstanding" > 0))::int AS with_outstanding
          FROM customers WHERE "companyId" = ${companyId}`,
      this.ageingBuckets(companyId, today),
    ]);
    return {
      totalOutstanding: toNumber(totals?.outstanding),
      customersWithOutstanding: Number(totals?.with_outstanding ?? 0),
      overdueTotal: toNumber(overdue.reduce((acc, b) => acc.plus(dec(b._sum.pending)), ZERO)),
      buckets: [notDue, ...overdue].map((b, i) => ({ ...AGE_BUCKETS[i], amount: toNumber(b._sum.pending), bills: b._count._all })),
    };
  }

  /**
   * Every customer with what it owes, aged by the demo's buckets, largest outstanding first. Filters (search, type, channel,
   * owner, age bucket, overdue) run in the database, and the page is ordered and cut there, by cursor or a shallow page number. A
   * numbered page carries summary, the whole book's figures, and filtered, the same for the customers the filters select, so its
   * customers count is the page's exact total: they read every customer the filters select and every open bill of the book, on each
   * such page. The cursor path reads its own rows only: summary and filtered are null, and there is no total.
   */
  async getOverview(companyId: string, query: ReceivablesOverviewQueryDto) {
    const today = businessToday();
    const filter = this.overviewFilter(companyId, query, today);
    // sortBy comes from the DTO's allowlist, so only these two columns can reach ORDER BY; id breaks ties the same way round, so the
    // page after a cursor is one row comparison
    const sortBy = query.sortBy ?? 'currentOutstanding';
    const sortOrder = query.sortOrder ?? 'desc';
    const byName = sortBy === 'name';
    // By name the whole list (or a search, a bucket, overdue, which no order serves); one type, channel or owner by what is owed
    const owed = { set: true, sorts: ['currentOutstanding'] };
    assertSortServed(sortBy, { customerType: { ...owed, set: !!query.customerType }, channel: { ...owed, set: !!query.channel }, ownerId: { ...owed, set: !!query.ownerId } });
    const sortColumn = byName ? Prisma.sql`c.name` : Prisma.sql`c."currentOutstanding"`;
    const direction = sortOrder === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    const byCursor = query.cursor !== undefined;
    let after = Prisma.empty;
    if (byCursor) {
      assertCursorValue(query, sortBy, sortOrder, byName ? 'text' : 'number');
      const position = decodeCursor(query.cursor!, sortBy, sortOrder);
      const value = byName ? Prisma.sql`${String(position.value)}` : Prisma.sql`${String(position.value)}::numeric`;
      after = Prisma.sql`AND (${sortColumn}, c.id) ${sortOrder === 'asc' ? Prisma.sql`>` : Prisma.sql`<`} (${value}, ${position.id})`;
    } else {
      assertShallow(query);
    }

    const [keys, filtered, summary] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; value: string | Prisma.Decimal }[]>`
        SELECT c.id, ${sortColumn} AS value FROM customers c
         WHERE ${filter} ${after}
         ORDER BY ${sortColumn} ${direction}, c.id ${direction}
         LIMIT ${query.limit + 1} OFFSET ${byCursor ? 0 : query.skip}`,
      byCursor ? null : this.filteredSummary(companyId, filter, today),
      byCursor ? null : this.bookSummary(companyId, today),
    ]);
    const page = cursorPage(keys, query.limit, sortBy, sortOrder, (r) => String(r.value));
    const ids = page.items.map((r) => r.id);
    const rowsById = new Map((await this.prisma.customer.findMany({ where: { companyId, id: { in: ids } }, include: { owner: true }, take: query.limit })).map((c) => [c.id, c]));
    const customers = ids.flatMap((id) => rowsById.get(id) ?? []);

    const [bills, rules, lastReceipts, credits] = await Promise.all([
      this.creditStanding.loadOpenBills(ids),
      this.creditStanding.rules(companyId),
      // One index entry a customer
      this.prisma.$queryRaw<{ customerId: string; at: Date }[]>`
        SELECT c.id AS "customerId", r."createdAt" AS at FROM unnest(${ids}::text[]) AS c(id)
         CROSS JOIN LATERAL (SELECT "createdAt" FROM receipts WHERE "companyId" = ${companyId} AND "customerId" = c.id ORDER BY "createdAt" DESC, id DESC LIMIT 1) r`,
      // The partial index of the notes with credit on account (its condition written out)
      this.prisma.$queryRaw<{ customerId: string; amount: Prisma.Decimal }[]>`
        SELECT "customerId", SUM("onAccount") AS amount FROM credit_notes
         WHERE "companyId" = ${companyId} AND "customerId" = ANY(${ids}::text[]) AND status = 'ISSUED' AND "onAccount" > 0
         GROUP BY "customerId"`,
    ]);
    const onAccount = new Map(credits.map((c) => [c.customerId, c.amount]));
    const lastAt = new Map(lastReceipts.map((r) => [r.customerId, r.at]));

    const items = customers.map((c) => {
      const open = bills.get(c.id) ?? [];
      const standing = standingOf(c, open, rules);
      const { totals } = agedOpen(open);
      return {
        customer: this.customers.toCustomerView(c, bills, rules),
        customerId: c.id,
        code: c.code,
        name: c.name,
        customerType: c.customerType,
        // False for a deactivated customer still owing money (M3), so the screen can mark it
        active: c.active,
        area: c.area,
        phone: c.phone,
        creditLimit: toNumber(c.creditLimit),
        currentOutstanding: toNumber(c.currentOutstanding),
        // Credit not yet set against a bill. currentOutstanding is already net of it, and can go below zero
        onAccount: toNumber(onAccount.get(c.id)),
        buckets: totals.buckets,
        overdueAmount: standing.overdueAmount,
        oldestOverdueDays: standing.oldestOverdueDays,
        riskScore: totals.riskScore,
        openBills: totals.count,
        lastReceiptAt: lastAt.get(c.id)?.toISOString() ?? null,
        stage: standing.stage,
      };
    });

    return {
      summary,
      filtered,
      items,
      pagination: filtered ? boundedMeta(query, { total: filtered.customers, capped: false }) : page.pagination,
      nextCursor: page.nextCursor,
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
    const sortBy = query.sortBy ?? 'createdAt';
    const sortOrder = query.sortOrder ?? 'desc';
    const contexts = [...new Set(query.context ?? [])];
    const createdAt = dateRange(query.from, query.to);
    const created = { set: true, sorts: ['createdAt'] };
    assertSortServed(sortBy, {
      customerId: { ...created, set: !!query.customerId },
      context: { ...created, set: contexts.length > 0 },
      'from and to': { ...created, set: !!createdAt },
      search: { ...created, set: !!query.search },
    });
    if (sortBy === 'receiptNo') assertCursorValue(query, sortBy, sortOrder, 'text');
    const search = await this.receiptSearch(companyId, query);
    // Several contexts are read one at a time, each on its own index range, of a customer too; an order's or a trip's receipts are few,
    // and so are a search's matches
    const branched = contexts.length > 1 && !query.orderId && !query.tripId && !query.search;
    const each: Prisma.ReceiptWhereInput[] | null = search.each ?? (branched ? contexts.map((context) => ({ context })) : null);
    const where: Prisma.ReceiptWhereInput = {
      companyId,
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.orderId ? { orderId: query.orderId } : {}),
      ...(query.tripId ? { tripId: query.tripId } : {}),
      ...(contexts.length === 1 ? { context: contexts[0] } : contexts.length && !branched ? { context: { in: contexts } } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...search.where,
    };

    // page or cursor on (sortBy, id); createdAt is served by [companyId, createdAt desc, id desc] (AGENT.md §3.3)
    const { rows: receipts, pagination, nextCursor } = await boundedList(
      query,
      { sortBy, sortOrder, date: sortBy === 'createdAt' },
      where,
      (args) => this.prisma.receipt.findMany({ ...args, include: RECEIPT_ROW_INCLUDE }),
      (args) => this.prisma.receipt.count(args),
      each ? { each, keys: (args) => this.prisma.receipt.findMany({ ...args, select: { id: true, createdAt: true } }) } : undefined,
    );
    return { items: await this.receiptRows(receipts), pagination, nextCursor };
  }

  /**
   * The receipts whose number holds the search, or whose customer's name or code does. An OR across the two tables can use no index of
   * either, so the customers are found first, on their own trigram indexes, and each is a branch of its own: the matching numbers, and
   * then each customer's other receipts. Within one customer, order or trip, or from a day on, the rows read are bounded by that, and
   * the OR is checked on each. More customers than MAX_SEARCH_CUSTOMERS and none of those: 400 SEARCH_TOO_BROAD.
   */
  private async receiptSearch(companyId: string, query: ListReceiptsQueryDto): Promise<{ each: Prisma.ReceiptWhereInput[] | null; where: Prisma.ReceiptWhereInput }> {
    const or = searchAcross(query.search, ['receiptNo']);
    if (!or) return { each: null, where: {} };
    const customer: Prisma.CustomerWhereInput = { OR: searchAcross(query.search, ['name', 'code']) };
    const within: Prisma.ReceiptWhereInput = { OR: [...or, { customer }] };
    if (query.customerId || query.orderId || query.tripId) return { each: null, where: within };
    const found = await this.prisma.customer.findMany({ where: { companyId, ...customer }, select: { id: true }, take: MAX_SEARCH_CUSTOMERS + 1 });
    if (found.length === 0) return { each: null, where: { OR: or } };
    if (found.length <= MAX_SEARCH_CUSTOMERS) return { each: [{ OR: or }, ...found.map((c) => ({ customerId: c.id, NOT: or }))], where: {} };
    if (query.from) return { each: null, where: within };
    throw new BadRequestException({
      error: ERROR_CODES.SEARCH_TOO_BROAD,
      message: `The search matches more than ${MAX_SEARCH_CUSTOMERS} customers: type more of the name or the number, or give a first day.`,
      details: { maxCustomers: MAX_SEARCH_CUSTOMERS },
    });
  }

  /** GET /receivables/receipts/:id: one receipt as a row of the list. Another book's receipt is the same 404 as an unknown id. */
  async getReceipt(companyId: string, id: string) {
    const receipt = await this.prisma.receipt.findFirst({ where: { id, companyId }, include: RECEIPT_ROW_INCLUDE });
    if (!receipt) {
      throw new NotFoundException({ error: ERROR_CODES.RECEIPT_NOT_FOUND, message: `Receipt ${id} does not exist` });
    }
    return (await this.receiptRows([receipt]))[0];
  }

  /** The list's row: the receipt, its customer, the order it settled (null for collections against old bills) and who took it. */
  private async receiptRows(receipts: ReceiptRow[]) {
    const [orders, names] = await Promise.all([
      this.orders.ordersOf(receipts.map((r) => r.orderId ?? '')),
      this.staff.namesOf(receipts.map((r) => r.createdBy)),
    ]);
    return receipts.map((r) => {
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
  }

  /**
   * choice.order.charged_to_account: a new bill-wise entry for what went on account, due on the event's dueDate (computed once
   * by order-sales from the customer's terms; a later terms change never moves it). Cash on delivery never reaches here: it is
   * not on account. Idempotent on the customer's invoice number (opening bills apart).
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
    const billedAt = parseInstant(event.billedAt);
    const billDate = event.invoiceDate ? parseBusinessDate(event.invoiceDate) : businessDateOf(billedAt);
    // Read before the transaction opens: it reaches another database
    const rules = await this.creditStanding.rules(customer.companyId);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.customerBill.create({
          data: {
            companyId: customer.companyId,
            customerId: customer.id,
            ref: event.invoiceNo,
            // A DATE, the invoice's business date; billedAt the moment it was raised
            billDate: toDbDate(billDate),
            billedAt,
            // A DATE: the business date order-sales computed once at invoicing (dueDateFor), stored as it came
            dueDate: toDbDate(event.dueDate),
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
    // HELD is what the driver has to hand over, cash or a cheque. A trip of UPI and cards alone has nothing to hand over and is never
    // received, so its receipts would stay HELD for good, and what a counter day reads of them would only grow
    const toHandOver = components.some((c) => c.mode === TenderMode.CASH || c.mode === TenderMode.CHEQUE);
    await this.prisma.$transaction(async (tx) => {
      const receipt = await this.ledger.mint(tx, {
        companyId: order.companyId,
        customerId: order.customerId,
        orderId: event.orderId,
        tripId: event.tripId,
        context: RECEIPT_CONTEXT.DELIVERY,
        total,
        cashCustody: toHandOver ? CASH_CUSTODY.HELD : CASH_CUSTODY.DESK,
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
