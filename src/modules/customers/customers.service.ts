import { Injectable, NotFoundException, ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { ChannelSource, CollectionOwner, Customer, CustomerBill, CustomerChannel, Prisma } from '@prisma/client';
import { CustomerInvoice, OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import {
  SearchCustomersQueryDto,
  CreateCustomerDto,
  UpdateCustomerDto,
  UpdateCustomerEmailDto,
  UpdateCustomerChannelDto,
  AssignCustomerOwnerDto,
  CustomerLedgerQueryDto,
  CustomerOpenBillsQueryDto,
  TallyGroupSyncedDto,
  UpdateCreditTermsDto,
  UpdateShelfLifeDto,
  CustomerStatusDto,
  SisterCompanyDto,
  nullFieldsOf,
} from './dto/customer.dto';
import { boundedList } from '../../common/dto/bounded-list';
import { assertCursorValue, assertSortServed, rawPage } from '../../common/dto/list-plan';
import { dateRange, dbDateRange, escapeLike, searchAcross } from '../../common/dto/list-query';
import { cursorPage, decodeCursor, encodeCursor } from '../../common/dto/cursor';
import { cursorInstant } from '../../common/dto/cursor-instant';
import {
  CASH_CUSTOMER_TERMS,
  CHANNEL_LABEL,
  CUSTOMER_AUDIT_ACTIONS,
  ERROR_CODES,
  seriesPrefixFor,
  SERVICE_ACTOR_ROLE,
  UNASSIGNED_GROUP,
  UNASSIGNED_OWNER,
} from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { holdsPermission, PERMISSIONS } from '../../common/constants/permissions.constant';
import { countOf, plural } from '../../common/utils/plural.util';
import { changedColumns, changesOf, CREDIT_TERMS_FIELDS, CustomerFields, describeChanges, FieldChange, fieldsOf, gstinMatchesState, LevelName } from './customer-master.rules';
import { CreditCycle, cycleChange, cycleColumn, cycleOf, cycleWords, normaliseCycle, termsChanges } from './credit-terms.rules';

/** Customer e-mail is stored and compared lower-cased, as the demo; the DTOs do it too, this covers any other caller. */
const emailOf = <T extends string | null | undefined>(email: T): T => (typeof email === 'string' ? (email.trim().toLowerCase() as T) : email);
import { ageBills, agedOpen, BillFacts, CreditStandingService, MAX_BILLS_OF_ONE, MOST_OVERDUE_SHOWN, OpenBills, standingOf } from './credit-standing.service';
import { ageBucket, daysOverdue } from './ageing.util';
import { lockOwnerForAssignment } from './owners.service';
import { requestPrices } from './customer-price-work';
import { InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { CreditRules } from '../../infrastructure/readers/compliance-settings-reader.service';
import { formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { billText, invoiceText } from '../../common/utils/voucher-number.util';
import { BUSINESS_ZONE, businessToday, fromDbDate, toDbDate } from '../../common/utils/date.util';

type CustomerWithOwner = Customer & { owner?: CollectionOwner | null };

/** An open bill as the ledger's list shows it. */
type OpenBillRow = Pick<CustomerBill, 'id' | 'ref' | 'opening' | 'billDate' | 'dueDate' | 'amount' | 'pending' | 'orderId'>;
// Notes with credit still on one customer's account
const MAX_OPEN_CREDITS = 500;
type OpenCredit = { id: string; cnNo: string | null; issuedAt: Date | null; total: Prisma.Decimal; onAccount: Prisma.Decimal };

// --- Running ledger (GET /customers/:id/ledger) -------------------------------------------------------------------------

/** A row's place in the running ledger: when, its kind, and its id within the kind. Compared byte by byte (COLLATE "C"). */
interface LedgerMove {
  at: Date;
  kind: string;
  id: string;
}

const LEDGER_KINDS = ['CASH_REFUND', 'CREDIT_NOTE', 'INVOICE', 'OPENING_BILL', 'RECEIPT'];
const LEDGER_CURSOR_SORT = 'ledger';

const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareLedger = (a: LedgerMove, b: LedgerMove) => a.at.getTime() - b.at.getTime() || byteOrder(a.kind, b.kind) || byteOrder(a.id, b.id);

/**
 * The cursor carries the last row's at and "<kind>:<id>=<balance>": the balance the next page starts from (0.2.0 Q2), as office cash's
 * book carries it. A kind never holds a colon, so the first one splits them; an id never holds "=". A cursor without the balance (made
 * by hand) still works: its page sums what moved after it. It holds the order it was made for: an oldest-first cursor sent with
 * entriesOrder=desc is refused, and the other way round.
 */
function decodeLedgerCursor(cursor: string, order: 'asc' | 'desc'): { move: LedgerMove; balance?: Prisma.Decimal } {
  const position = decodeCursor(cursor, LEDGER_CURSOR_SORT, order);
  const carried = /^(.+)=(-?\d{1,12}\.\d{2})$/.exec(position.id);
  const text = carried ? carried[1] : position.id;
  const split = text.indexOf(':');
  const kind = split > 0 ? text.slice(0, split) : '';
  const id = text.slice(split + 1);
  const at = cursorInstant(position.value);
  if (!at || !LEDGER_KINDS.includes(kind) || !id || id.includes('=')) {
    throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
  }
  return { move: { at, kind, id }, ...(carried ? { balance: new Prisma.Decimal(carried[2]) } : {}) };
}

/**
 * One source of the customer-side rows of the ledger, with what each moves (debit positive): opening bills, receipts, and a credit
 * note's issue, refund and their reversals. Invoices come from order-sales-service (v_customer_invoices). Each has an index of its own
 * by customer and moment: a customer's bills of no order, its receipts, its notes, its refunds, its reversed notes.
 * An opening bill has a business date and no moment: it takes the start of that day in the business zone.
 * The customer's column where only an index that starts at it may give the order (boundOf).
 */
interface MoveSource {
  from: Prisma.Sql;
  customer?: Prisma.Sql;
  at: Prisma.Sql;
  kind: string;
  id: Prisma.Sql;
  amount: Prisma.Sql;
}

function ledgerSources(companyId: string, customerId: string): MoveSource[] {
  // A book's notes by issue time, and every issued and every reversed note in its sweep's order, would give a page its order too, and be
  // walked through the other customers' notes. Those conditions said with IS TRUE, they are no way to it
  const note = Prisma.sql`credit_notes n WHERE n."customerId" = ${customerId}::uuid AND (n."companyId" = ${companyId}) IS TRUE AND n.status IN ('ISSUED', 'REVERSED') AND (n."issuedAt" IS NOT NULL) IS TRUE`;
  const issued = { customer: Prisma.sql`n."customerId"`, at: Prisma.sql`n."issuedAt"` };
  const reversed = Prisma.sql`${note} AND (n."reversedAt" IS NOT NULL) IS TRUE`;
  const reversal = { customer: Prisma.sql`n."customerId"`, at: Prisma.sql`n."reversedAt"` };
  return [
  // Every id as text: the arms are one UNION, and a refund or reversal row adds a suffix to its note's id; text compared byte by byte (COLLATE "C") keeps the uuid order
    {
      // As its partial index says it (IS TRUE): the index on "orderId" cannot serve that, and read every book's opening bills for one customer's
      from: Prisma.sql`customer_bills b WHERE b."customerId" = ${customerId}::uuid AND (b."orderId" IS NULL) IS TRUE`,
      at: Prisma.sql`COALESCE(b."billedAt", b."billDate"::timestamp AT TIME ZONE ${BUSINESS_ZONE}::text)`,
      kind: 'OPENING_BILL',
      id: Prisma.sql`b.id::text`,
      amount: Prisma.sql`b.amount`,
    },
    { from: Prisma.sql`receipts r WHERE r."companyId" = ${companyId} AND r."customerId" = ${customerId}::uuid`, at: Prisma.sql`r."createdAt"`, kind: 'RECEIPT', id: Prisma.sql`r.id::text`, amount: Prisma.sql`-r.total` },
    // A reversed receipt (0.2.0 piece 13a) gives back what it took, at its reversal: its partial index by customer and reversal
    // (receipts_customerId_reversedAt_idx), the book and the condition said with IS TRUE so no other index is taken for it
    {
      from: Prisma.sql`receipts r WHERE r."customerId" = ${customerId}::uuid AND (r."companyId" = ${companyId}) IS TRUE AND (r."reversedAt" IS NOT NULL) IS TRUE`,
      customer: Prisma.sql`r."customerId"`,
      at: Prisma.sql`r."reversedAt"`,
      kind: 'RECEIPT',
      id: Prisma.sql`r.id::text || ':reversal'`,
      amount: Prisma.sql`r.total`,
    },
    { from: Prisma.sql`${note} AND n."refundCash"`, ...issued, kind: 'CASH_REFUND', id: Prisma.sql`n.id::text || ':refund'`, amount: Prisma.sql`n.total` },
    { from: note, ...issued, kind: 'CREDIT_NOTE', id: Prisma.sql`n.id::text`, amount: Prisma.sql`-n.total` },
    { from: reversed, ...reversal, kind: 'CREDIT_NOTE', id: Prisma.sql`n.id::text || ':reversal'`, amount: Prisma.sql`n.total` },
    { from: Prisma.sql`${reversed} AND n."refundCash"`, ...reversal, kind: 'CASH_REFUND', id: Prisma.sql`n.id::text || ':refund-reversal'`, amount: Prisma.sql`-n.total` },
  ];
}

/** Where a page or a sum of the ledger starts or ends: a moment (not a position) is before every row of that moment. */
type LedgerBound = { op: '>' | '>=' | '<' | '<='; at: Date; position?: LedgerMove };

/**
 * A bound on one source. The plain bound on its moment comes first, where its index scan starts: an OR of "past the moment" and "that
 * moment, past the kind and id" is only a filter to PostgreSQL, which would read the customer's history from its first row. With the
 * customer before it (one row comparison) only an index that starts at the customer can start there.
 */
function boundOf(source: MoveSource, customerId: string, bound: LedgerBound): Prisma.Sql {
  const moment = Prisma.sql`${bound.at.toISOString()}::timestamptz`;
  const edge = (op: LedgerBound['op']) =>
    source.customer ? Prisma.sql`(${source.customer}, ${source.at}) ${Prisma.raw(op)} (${customerId}::uuid, ${moment})` : Prisma.sql`${source.at} ${Prisma.raw(op)} ${moment}`;
  const forward = bound.op[0] === '>';
  if (!bound.position) return edge(bound.op);
  const { kind, id } = bound.position;
  const kinds = byteOrder(source.kind, kind);
  // Another kind's rows of the bound's own moment are all past it, or none are; of its own kind, those past the id
  if (kinds !== 0) return edge((kinds > 0) === forward ? (forward ? '>=' : '<=') : forward ? '>' : '<');
  const past = Prisma.sql`(${source.id}) COLLATE "C" ${Prisma.raw(bound.op)} ${id}`;
  return Prisma.sql`${edge(forward ? '>=' : '<=')} AND (${source.at} ${Prisma.raw(forward ? '>' : '<')} ${moment} OR ${past})`;
}

const within = (source: MoveSource, customerId: string, bounds: LedgerBound[]) =>
  bounds.length ? Prisma.sql` AND ${Prisma.join(bounds.map((b) => boundOf(source, customerId, b)), ' AND ')}` : Prisma.empty;

/** The moves within the bounds, in the ledger's order, `take` of them: each source is read in its own order and no further. */
function ledgerPage(companyId: string, customerId: string, bounds: LedgerBound[], newestFirst: boolean, take: number): Prisma.Sql {
  const way = newestFirst ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  const arms = ledgerSources(companyId, customerId).map(
    (s) => Prisma.sql`(SELECT ${s.at} AS at, ${s.kind}::text AS kind, ${s.id} AS id FROM ${s.from}${within(s, customerId, bounds)} ORDER BY ${s.at} ${way}, (${s.id}) COLLATE "C" ${way} LIMIT ${take})`,
  );
  return Prisma.sql`SELECT m.at, m.kind, m.id FROM (${Prisma.join(arms, ' UNION ALL ')}) m ORDER BY m.at ${way}, m.kind COLLATE "C" ${way}, m.id COLLATE "C" ${way} LIMIT ${take}`;
}

/** What the moves within the bound come to (all of them without one): their part of a balance. Reads every move it sums. */
function ledgerSum(companyId: string, customerId: string, bound: LedgerBound | null): Prisma.Sql {
  const arms = ledgerSources(companyId, customerId).map((s) => Prisma.sql`SELECT ${s.amount} AS amount FROM ${s.from}${within(s, customerId, bound ? [bound] : [])}`);
  return Prisma.sql`SELECT SUM(m.amount) AS total FROM (${Prisma.join(arms, ' UNION ALL ')}) m`;
}

/** A minimum shelf life in the audit line's words: "none", "1 day", "30 days". */
const shelfLifeWords = (days: number) => (days === 0 ? 'none' : countOf(days, 'day'));

const ownerLabel = (o: { name: string; title: string | null } | null | undefined) =>
  o ? (o.title ? `${o.name} · ${o.title}` : o.name) : 'Unassigned';

@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly creditStanding: CreditStandingService,
    private readonly orders: OrderReaderService,
    private readonly inventory: InventoryReaderService,
  ) {}

  async searchCustomers(companyId: string, query: SearchCustomersQueryDto) {
    const where: Prisma.CustomerWhereInput = { companyId };
    if (query.customerType) {
      where.customerType = query.customerType;
    }
    if (query.channel) {
      where.channel = query.channel;
    }
    if (query.ownerId === UNASSIGNED_OWNER) {
      where.ownerId = null;
      where.sisterCompany = null;
    } else if (query.ownerId) {
      where.ownerId = query.ownerId;
    }
    if (query.sisterCompany) {
      where.sisterCompany = query.sisterCompany;
    }
    // Deactivated customers (M3) only when asked for: served by [companyId, active, name, id]. Asked for by id (B2), every one of them is
    // (a name must show for an old record): the primary key finds them, 100 at most
    if (query.ids) where.id = { in: query.ids };
    else if (!query.includeInactive) where.active = true;
    // Every word of the search must appear in one of the fields
    const words = query.search?.split(/\s+/).filter(Boolean) ?? [];
    if (words.length > 0) where.AND = words.map((w) => ({ OR: searchAcross(w, ['name', 'code', 'phone', 'gstin', 'area']) }));

    const sortBy = query.sortBy ?? 'name';
    const sortOrder = query.sortOrder ?? (query.sortBy ? 'desc' : 'asc');
    // At most one customer is a sister company's ledger, so that filter goes with any order
    const named = { set: true, sorts: ['name'] };
    // By id, at most 100 rows are sorted, whatever the order
    if (!query.ids) assertSortServed(sortBy, {
      customerType: { ...named, set: !!query.customerType },
      channel: { ...named, set: !!query.channel },
      ownerId: { ...named, set: !!query.ownerId },
    });
    if (sortBy !== 'createdAt') assertCursorValue(query, sortBy, sortOrder, sortBy === 'currentOutstanding' ? 'number' : 'text');
    const { rows: customers, pagination, nextCursor } = await boundedList(
      query,
      { sortBy, sortOrder, date: sortBy === 'createdAt' },
      where,
      (args) => this.prisma.customer.findMany({ ...args, include: { owner: true } }),
      (args) => this.prisma.customer.count(args),
    );

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills(customers.map((c) => c.id)), this.creditStanding.displayRules(companyId)]);
    const items = customers.map((c) => this.toCustomerView(c, overdue, rules, true));

    return { items, pagination, nextCursor };
  }

  async getCustomer(companyId: string, id: string) {
    const customer = await this.findOrThrow(companyId, id);
    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id], this.prisma, MOST_OVERDUE_SHOWN), this.creditStanding.displayRules(companyId)]);
    return this.toCustomerView(customer, overdue, rules);
  }

  async createCustomer(user: RequestUser, companyId: string, dto: CreateCustomerDto) {
    const { code, creditCycle, channel, priceLevelId, ...rest } = dto;
    const fields: CustomerFields = {
      ...rest,
      ...(await this.levelOf(companyId, priceLevelId ?? null, null)),
      tallyName: dto.tallyName ?? null,
      gstin: dto.gstin ?? null,
      email: emailOf(dto.email) ?? null,
      // Left out: a cash customer (D-C2)
      creditLimit: dto.creditLimit ?? CASH_CUSTOMER_TERMS.creditLimit,
      creditDays: dto.creditDays ?? CASH_CUSTOMER_TERMS.creditDays,
    };
    const cycle = creditCycle ? normaliseCycle(creditCycle) : null;
    // Credit for a new customer needs customer:credit_terms_manage, like a change of terms; the cash terms sent as they are pass
    if (fields.priceLevelId !== null) this.assertMayPrice(user);
    const credit = termsChanges({ ...CASH_CUSTOMER_TERMS }, { creditLimit: fields.creditLimit, creditDays: fields.creditDays, creditCycle: cycle });
    if (credit.length && !holdsPermission(user, PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE)) throw this.termsNotAllowed(credit, true);
    if (!gstinMatchesState(fields.gstin, fields.stateCode)) throw this.gstinStateMismatch(fields.gstin!, fields.stateCode);
    try {
      const customer = await this.prisma.$transaction(async (tx) => {
        if (await tx.customer.findUnique({ where: { companyId_code: { companyId, code } }, select: { id: true } })) throw this.codeExists(code);
        return this.insertCustomer(tx, user, companyId, code, fields, 'added', cycle, channel);
      });
      return this.toCustomerView(customer, new Map(), await this.creditStanding.displayRules(companyId));
    } catch (err) {
      // Two people adding the same code at once: the unique key decides
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw this.codeExists(code);
      throw err;
    }
  }

  /**
   * Adds a customer with its audit line, in the caller's transaction (the page and the import both add here). The channel is the
   * form's choice, Institutional when it gives none (P6 D-M2), and the invoice series follows it; the name is never read. A CSV
   * names no channel, so it adds Institutional customers. Outstanding starts at zero. The caller has checked that anyone giving
   * the customer credit holds customer:credit_terms_manage.
   */
  async insertCustomer(
    tx: Prisma.TransactionClient,
    user: RequestUser,
    companyId: string,
    code: string,
    fields: CustomerFields,
    how: string,
    cycle: CreditCycle | null = null,
    chosen?: CustomerChannel | null,
    owner: CollectionOwner | null = null,
  ) {
    const channel = chosen ?? CustomerChannel.INSTITUTIONAL;
    const row = await tx.customer.create({
      data: {
        ...fields,
        code,
        companyId,
        channel,
        channelSource: chosen ? ChannelSource.MANUAL : ChannelSource.DEFAULT,
        seriesPrefix: seriesPrefixFor(companyId, channel),
        currentOutstanding: ZERO,
        creditCycle: cycleColumn(cycle),
        // From a file: Tally holds the ledger under this owner's group already
        ownerId: owner?.id ?? null,
        tallyGroup: owner?.tallyGroup ?? null,
      },
    });
    await tx.customerAuditLog.create({
      data: {
        companyId,
        customerId: row.id,
        actorId: user.id,
        actorRole: user.roleCode ?? 'UNKNOWN',
        action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_CREATED,
        detail: `${row.name} (${row.code}) ${how}: ${row.customerType}, ${row.channel} series ${row.seriesPrefix}, credit ${row.creditLimit.toFixed(2)} for ${row.creditDays} days${cycle ? `, cycle ${cycleWords(cycle)}` : ''}${row.gstin ? `, GSTIN ${row.gstin}` : ''}${owner ? `, collection owner ${ownerLabel(owner)}, Tally group ${owner.tallyGroup}` : ''}`,
      },
    });
    return row;
  }

  async updateCustomer(user: RequestUser, companyId: string, id: string, dto: UpdateCustomerDto) {
    // Only tallyName, gstin and email may be cleared; any other field sent as null is refused like a validation error
    const nulls = nullFieldsOf(dto);
    if (nulls.length) throw new BadRequestException({ error: 'Bad Request', message: nulls.map((field) => `${field} cannot be empty`) });
    const current = await this.findOrThrow(companyId, id);
    // Named fields, never the DTO: outstanding, series, channel, owner and sister company move only through their own rules
    const before = fieldsOf(current);
    const pick = <K extends keyof CustomerFields>(k: K, v: CustomerFields[K] | undefined): CustomerFields[K] => (v === undefined ? before[k] : v);
    const after: CustomerFields = {
      name: pick('name', dto.name),
      tallyName: pick('tallyName', dto.tallyName),
      customerType: pick('customerType', dto.customerType),
      gstin: pick('gstin', dto.gstin),
      address: pick('address', dto.address),
      area: pick('area', dto.area),
      pincode: pick('pincode', dto.pincode),
      stateCode: pick('stateCode', dto.stateCode),
      distanceKm: pick('distanceKm', dto.distanceKm),
      phone: pick('phone', dto.phone),
      email: pick('email', emailOf(dto.email)),
      creditLimit: pick('creditLimit', dto.creditLimit),
      creditDays: pick('creditDays', dto.creditDays),
      ...(dto.priceLevelId === undefined || dto.priceLevelId === before.priceLevelId
        ? { priceLevelId: before.priceLevelId, priceLevelCode: before.priceLevelCode }
        : await this.levelOf(companyId, dto.priceLevelId, before.priceLevelId)),
    };
    const cycleBefore = cycleOf(current.creditCycle);
    const cycleAfter: CreditCycle | null = dto.creditCycle === undefined ? cycleBefore : dto.creditCycle && normaliseCycle(dto.creditCycle);
    const changes = changesOf(before, after);
    const cycle = cycleChange(cycleBefore, cycleAfter);
    if (cycle) changes.push(cycle);
    this.assertMayChangeTerms(user, current, changes);
    if (changes.some((c) => c.field === 'priceLevelCode')) this.assertMayPrice(user);
    if (!gstinMatchesState(after.gstin, after.stateCode)) throw this.gstinStateMismatch(after.gstin!, after.stateCode);
    const customer = await this.prisma.$transaction(async (tx) => {
      const row = await tx.customer.update({ where: { id }, data: { ...changedColumns(before, after), ...(cycle ? { creditCycle: cycleColumn(cycleAfter) } : {}) }, include: { owner: true } });
      // Of the row as it is now: somebody else may have changed the one while this changed the other
      if (!gstinMatchesState(row.gstin, row.stateCode)) throw this.gstinStateMismatch(row.gstin!, row.stateCode);
      await this.auditChanges(tx, user, companyId, current, changes, null);
      if (before.priceLevelCode !== after.priceLevelCode) await requestPrices(tx, 'CUSTOMER', companyId, [id], 'PERCENT', 'the price level changed', user.id);
      return row;
    });

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id], this.prisma, MOST_OVERDUE_SHOWN), this.creditStanding.displayRules(companyId)]);
    return this.toCustomerView(customer, overdue, rules);
  }

  /** The book's price levels, for a customer CSV. */
  async priceLevels(companyId: string) {
    return [...(await this.inventory.priceLevels(companyId)).values()];
  }

  /** The level chosen for a customer (P6e): one of this book, active unless the customer has it already. Null: the channel's. */
  private async levelOf(companyId: string, levelId: string | null, kept: string | null): Promise<{ priceLevelId: string | null; priceLevelCode: string | null }> {
    if (levelId === null) return { priceLevelId: null, priceLevelCode: null };
    const level = (await this.priceLevels(companyId)).find((l) => l.levelId === levelId);
    if (!level) throw new NotFoundException({ error: ERROR_CODES.PRICE_LEVEL_NOT_FOUND, message: `Price level ${levelId} does not exist in this book` });
    if (!level.active && levelId !== kept) {
      throw new ConflictException({ error: ERROR_CODES.LEVEL_INACTIVE, message: `The price level ${level.name} is inactive: choose another, or reactivate it first.`, details: { id: levelId } });
    }
    return { priceLevelId: level.levelId, priceLevelCode: level.code };
  }

  /**
   * D-C2: credit days, cycle and limit change only with customer:credit_terms_manage, through the edit, the import or
   * PUT /:id/credit-terms. A value sent back as it is stored is no change, so a whole form posted unchanged passes. The sister
   * company's own ledger keeps its terms whoever asks.
   */
  private assertMayChangeTerms(user: RequestUser, customer: Pick<Customer, 'id' | 'name' | 'sisterCompany'>, changes: FieldChange[]) {
    const terms = changes.filter((c) => CREDIT_TERMS_FIELDS.includes(c.field));
    if (!terms.length) return;
    if (!holdsPermission(user, PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE)) throw this.termsNotAllowed(terms);
    if (customer.sisterCompany) throw this.sisterTerms(customer);
  }

  /** A customer's price level decides what it pays: customer:pricing_manage, as for its prices and rules. */
  private assertMayPrice(user: RequestUser) {
    if (holdsPermission(user, PERMISSIONS.CUSTOMER_PRICING_MANAGE)) return;
    throw new ForbiddenException({
      error: ERROR_CODES.PRICE_LEVEL_NOT_ALLOWED,
      message: 'Only someone allowed to manage customer prices (customer:pricing_manage) can set the price level. Send the other changes without it.',
    });
  }

  private termsNotAllowed(terms: FieldChange[], creating = false) {
    const fields = terms.map((t) => t.label.toLowerCase()).join(', ');
    return new ForbiddenException({
      error: ERROR_CODES.CREDIT_TERMS_NOT_ALLOWED,
      message: creating
        ? `Only someone allowed to manage credit terms (customer:credit_terms_manage) can give a new customer credit (${fields}). Leave them out to add a cash customer, or ask the supervisor.`
        : `Only someone allowed to manage credit terms (customer:credit_terms_manage) can change the ${fields}. Send the other changes without it, or ask the supervisor.`,
      details: { fields: terms.map((t) => t.field) },
    });
  }

  private sisterTerms(customer: Pick<Customer, 'id' | 'name'>) {
    return new BadRequestException({
      error: ERROR_CODES.SISTER_TERMS,
      message: `${customer.name} is the sister company's own ledger: it keeps its own credit terms.`,
      details: { customerId: customer.id },
    });
  }

  /**
   * PUT /customers/:id/credit-terms (release 0.1.0, S2): credit days, cycle (null goes back to Days) and limit, with a reason,
   * on one CREDIT_TERMS_CHANGED line. Bills already open keep their due dates: only bills put on account from now on follow the
   * new terms. Read and written under the customer's row lock, so the audit line's old values are the ones replaced.
   */
  async updateCreditTerms(user: RequestUser, companyId: string, id: string, dto: UpdateCreditTermsDto) {
    if (dto.creditDays === undefined && dto.creditCycle === undefined && dto.creditLimit === undefined) {
      throw new BadRequestException({ error: ERROR_CODES.NO_CHANGES, message: 'Send the new credit days, credit cycle or credit limit, with the reason.' });
    }
    const customer = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM customers WHERE id = ${id}::uuid AND "companyId" = ${companyId} FOR UPDATE`;
      const current = await this.findOrThrow(companyId, id, tx);
      if (current.sisterCompany) throw this.sisterTerms(current);
      const before = { creditDays: current.creditDays, creditCycle: cycleOf(current.creditCycle), creditLimit: Number(current.creditLimit) };
      const after = {
        creditDays: dto.creditDays ?? before.creditDays,
        creditCycle: dto.creditCycle === undefined ? before.creditCycle : dto.creditCycle && normaliseCycle(dto.creditCycle),
        creditLimit: dto.creditLimit ?? before.creditLimit,
      };
      const changes = termsChanges(before, after);
      // The same terms again: nothing to save or audit
      if (!changes.length) return current;
      const row = await tx.customer.update({
        where: { id },
        data: { creditDays: after.creditDays, creditLimit: after.creditLimit, creditCycle: cycleColumn(after.creditCycle) },
        include: { owner: true },
      });
      // The literal pending > 0 lets the partial index customer_bills_customerId_open_idx serve it
      const [{ open }] = await tx.$queryRaw<{ open: number }[]>`SELECT COUNT(*)::int AS open FROM customer_bills WHERE "customerId" = ${id}::uuid AND pending > 0`;
      const kept = Number(open) > 0 ? ` (${countOf(open, 'open bill')} ${plural(open, 'keeps its due date', 'keep their due dates')})` : '';
      await tx.customerAuditLog.create({
        data: {
          companyId,
          customerId: id,
          action: CUSTOMER_AUDIT_ACTIONS.CREDIT_TERMS_CHANGED,
          detail: `${current.name} (${current.code}): ${describeChanges(changes)}${kept}: ${dto.reason}`,
          reason: dto.reason,
          actorId: user.id,
          actorRole: user.roleCode ?? 'UNKNOWN',
        },
      });
      return row;
    });

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id], this.prisma, MOST_OVERDUE_SHOWN), this.creditStanding.displayRules(companyId)]);
    return this.toCustomerView(customer, overdue, rules);
  }

  /**
   * PUT /customers/:id/shelf-life (release 0.1.0 A7, D-B7): the fewest days of shelf life a batch must have left to be sold to
   * this customer, with a reason, on one CUSTOMER_SHELF_LIFE_CHANGED line. Orders already submitted keep the minimum they were
   * reserved with; the next submit or edit reads the new one. The sister company's own ledger keeps none, as it keeps its own
   * credit terms. Read and written under the customer's row lock, so the audit line's old value is the one replaced.
   */
  async updateShelfLife(user: RequestUser, companyId: string, id: string, dto: UpdateShelfLifeDto) {
    const customer = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM customers WHERE id = ${id}::uuid AND "companyId" = ${companyId} FOR UPDATE`;
      const current = await this.findOrThrow(companyId, id, tx);
      if (current.sisterCompany) {
        throw new BadRequestException({
          error: ERROR_CODES.SISTER_SHELF_LIFE,
          message: `${current.name} is the sister company's own ledger: it takes no minimum shelf life.`,
          details: { customerId: current.id },
        });
      }
      // The same minimum again: nothing to save or audit
      if (current.minShelfLifeDays === dto.minShelfLifeDays) return current;
      const row = await tx.customer.update({ where: { id }, data: { minShelfLifeDays: dto.minShelfLifeDays }, include: { owner: true } });
      await tx.customerAuditLog.create({
        data: {
          companyId,
          customerId: id,
          action: CUSTOMER_AUDIT_ACTIONS.SHELF_LIFE_CHANGED,
          detail: `${current.name} (${current.code}): minimum shelf life ${shelfLifeWords(current.minShelfLifeDays)} → ${shelfLifeWords(dto.minShelfLifeDays)}: ${dto.reason}`,
          reason: dto.reason,
          actorId: user.id,
          actorRole: user.roleCode ?? 'UNKNOWN',
        },
      });
      return row;
    });

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id], this.prisma, MOST_OVERDUE_SHOWN), this.creditStanding.displayRules(companyId)]);
    return this.toCustomerView(customer, overdue, rules);
  }

  /**
   * M3: POST /customers/:id/deactivate and /reactivate, with a reason. A deactivated customer is kept for history (reading it by
   * id, its ledger, collections against its bills) but left out of lists and pickers, and order-sales-service refuses it new
   * orders (v_customer_credit_snapshot.active). The update is conditional on the state it changes, so two clicks audit once.
   */
  async setActive(user: RequestUser, companyId: string, id: string, active: boolean, dto: CustomerStatusDto) {
    const current = await this.findOrThrow(companyId, id);
    let customer: CustomerWithOwner = current;
    if (current.active !== active) {
      const levels = active ? await this.priceLevels(companyId) : [];
      customer = await this.prisma.$transaction(async (tx) => {
        await this.changeActive(tx, user, companyId, current, active, dto.reason, levels);
        return this.findOrThrow(companyId, id, tx);
      });
    }

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id], this.prisma, MOST_OVERDUE_SHOWN), this.creditStanding.displayRules(companyId)]);
    return this.toCustomerView(customer, overdue, rules);
  }

  /**
   * The change of state and its audit line, in the caller's transaction (the page and the CSV both change it here): false when
   * somebody else made it already, so two clicks audit once. A customer is made active only under an active collection owner
   * (P6 M1: no active customer belongs to an inactive owner), whose row is held for share before the customer's, and with no price on
   * a level that was retired while it was away (`levels`: the book's, read before the transaction).
   */
  async changeActive(
    tx: Prisma.TransactionClient,
    user: RequestUser,
    companyId: string,
    current: Pick<Customer, 'id' | 'name' | 'code' | 'ownerId' | 'currentOutstanding'>,
    active: boolean,
    reason: string,
    levels: readonly LevelName[],
  ): Promise<boolean> {
    if (active && current.ownerId) await lockOwnerForAssignment(tx, companyId, current.ownerId);
    const { count } = await tx.customer.updateMany({ where: { id: current.id, companyId, active: !active }, data: { active } });
    if (count === 0) return false;
    if (active) await this.assertLevelsInUse(tx, companyId, current, levels);
    // What its wider rules give is kept only while it is active
    await requestPrices(tx, 'CUSTOMER', companyId, [current.id], 'RULE', active ? 'the customer was reactivated' : 'the customer was deactivated', 'system');
    if (active && current.ownerId) {
      // Moved to another owner between the read and the lock: that owner's state was not checked
      const now = await tx.customer.findFirst({ where: { id: current.id, companyId }, select: { ownerId: true } });
      if (now && now.ownerId !== current.ownerId) {
        throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: `${current.name} was given another collection owner meanwhile: look at it again.`, details: { customerId: current.id } });
      }
    }
    const owed = current.currentOutstanding.isZero() ? '' : `; ${formatInr(current.currentOutstanding)} still outstanding`;
    await tx.customerAuditLog.create({
      data: {
        companyId,
        customerId: current.id,
        action: active ? CUSTOMER_AUDIT_ACTIONS.CUSTOMER_REACTIVATED : CUSTOMER_AUDIT_ACTIONS.CUSTOMER_DEACTIVATED,
        detail: active
          ? `${current.name} (${current.code}) reactivated: back in lists and open to new orders: ${reason}`
          : `${current.name} (${current.code}) deactivated: left out of lists and new orders, history kept${owed}: ${reason}`,
        reason,
        actorId: user.id,
        actorRole: user.roleCode ?? 'UNKNOWN',
      },
    });
    return true;
  }

  private async assertLevelsInUse(tx: Prisma.TransactionClient, companyId: string, current: Pick<Customer, 'id' | 'name'>, levels: readonly LevelName[]) {
    const retired = levels.filter((l) => !l.active).map((l) => l.code);
    if (!retired.length) return;
    const [use] = await tx.$queryRaw<{ code: string }[]>`
      SELECT "priceLevelCode" AS code FROM customers WHERE id = ${current.id}::uuid AND "priceLevelCode" = ANY(${retired}::text[])
      UNION ALL (SELECT "baseLevelCode" FROM customer_price_rules WHERE "companyId" = ${companyId} AND "customerId" = ${current.id}::uuid AND active
                    AND ("effectiveTo" IS NULL OR "effectiveTo" >= ${businessToday()}::date) AND "baseLevelCode" = ANY(${retired}::text[]) LIMIT 1)
      UNION ALL (SELECT "baseLevelCode" FROM customer_prices WHERE "companyId" = ${companyId} AND "customerId" = ${current.id}::uuid AND kind = 'PERCENT'
                    AND ("effectiveTo" IS NULL OR "effectiveTo" >= ${businessToday()}::date) AND "baseLevelCode" = ANY(${retired}::text[]) LIMIT 1)
      LIMIT 1`;
    if (!use) return;
    const name = levels.find((l) => l.code === use.code)?.name ?? use.code;
    throw new ConflictException({
      error: ERROR_CODES.LEVEL_INACTIVE,
      message: `${current.name} is priced at ${name}, which was deactivated meanwhile: give it another level, or reactivate ${name} first.`,
      details: { customerId: current.id, level: use.code },
    });
  }

  /**
   * PUT /customers/:id/sister-company (P6 M3, admin:settings:manage): marks this customer as the ledger of a sister company, at
   * most one per sister company in a book (409 SISTER_CUSTOMER_TAKEN), or takes the mark off. The rules a sister ledger keeps
   * apply with the mark: it has no collection owner or Tally move waiting, bills on the institutional series and asks no minimum
   * shelf life; its credit terms stay as they are. A deactivated customer takes no mark; the mark may be taken off it. Read and
   * written under the customer's row lock; audited with the reason.
   */
  async setSisterCompany(user: RequestUser, companyId: string, id: string, dto: SisterCompanyDto) {
    const sister = dto.sisterCompany;
    if (sister === companyId) {
      throw new BadRequestException({ error: ERROR_CODES.SISTER_SELF, message: 'A company is not its own sister company.', details: { sisterCompany: sister } });
    }
    let customer: CustomerWithOwner;
    try {
      customer = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM customers WHERE id = ${id}::uuid AND "companyId" = ${companyId} FOR UPDATE`;
        const current = await this.findOrThrow(companyId, id, tx);
        // The same mark again: nothing to save or audit
        if (current.sisterCompany === sister) return current;
        const data: Prisma.CustomerUncheckedUpdateInput = { sisterCompany: sister };
        const notes: string[] = [];
        if (sister !== null) {
          if (!current.active) {
            throw new ConflictException({
              error: ERROR_CODES.CUSTOMER_INACTIVE,
              message: `${current.name} (${current.code}) is deactivated: reactivate it to mark it as the sister company's ledger.`,
              details: { customerId: id },
            });
          }
          const taken = await tx.customer.findFirst({ where: { companyId, sisterCompany: sister, id: { not: id } }, select: { id: true, name: true, code: true } });
          if (taken) throw this.sisterTaken(sister, taken);
          if (current.ownerId) {
            data.ownerId = null;
            notes.push(`collection owner ${ownerLabel(current.owner)} removed`);
          }
          if (current.tallyGroupPending) data.tallyGroupPending = null;
          if (current.channel !== CustomerChannel.INSTITUTIONAL) {
            data.channel = CustomerChannel.INSTITUTIONAL;
            data.channelSource = ChannelSource.MANUAL;
            data.seriesPrefix = seriesPrefixFor(companyId, CustomerChannel.INSTITUTIONAL);
            await requestPrices(tx, 'CUSTOMER', companyId, [id], 'PERCENT', 'the channel changed', user.id);
            notes.push(`channel ${CHANNEL_LABEL[current.channel]} → ${CHANNEL_LABEL.INSTITUTIONAL} (series ${data.seriesPrefix})`);
          }
          if (current.minShelfLifeDays !== 0) {
            data.minShelfLifeDays = 0;
            notes.push(`minimum shelf life ${shelfLifeWords(current.minShelfLifeDays)} → none`);
          }
        }
        await tx.customer.update({ where: { id }, data });
        await tx.customerAuditLog.create({
          data: {
            companyId,
            customerId: id,
            action: CUSTOMER_AUDIT_ACTIONS.SISTER_COMPANY_CHANGED,
            detail: `${current.name} (${current.code}): sister company ${current.sisterCompany ?? '—'} → ${sister ?? '—'}${notes.length ? ` (${notes.join('; ')})` : ''}: ${dto.reason}`,
            reason: dto.reason,
            actorId: user.id,
            actorRole: user.roleCode ?? 'UNKNOWN',
          },
        });
        return this.findOrThrow(companyId, id, tx);
      });
    } catch (err) {
      // Two customers marked for one sister company at once: the unique key decides
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw this.sisterTaken(sister, null);
      throw err;
    }
    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id], this.prisma, MOST_OVERDUE_SHOWN), this.creditStanding.displayRules(companyId)]);
    return this.toCustomerView(customer, overdue, rules);
  }

  private sisterTaken(sister: string | null, taken: { id: string; name: string; code: string } | null) {
    return new ConflictException({
      error: ERROR_CODES.SISTER_CUSTOMER_TAKEN,
      message: taken ? `${taken.name} (${taken.code}) is already ${sister}'s ledger in this book: take the mark off it first.` : `Another customer was marked as ${sister}'s ledger meanwhile.`,
      ...(taken ? { details: { customerId: taken.id } } : {}),
    });
  }

  /**
   * The audit lines for an edit: the e-mail and the credit terms keep their own actions (a higher limit approves orders,
   * reports read them), every other field goes on one CUSTOMER_EDITED line with old and new values.
   */
  async auditChanges(tx: Prisma.TransactionClient, user: RequestUser, companyId: string, current: Customer, changes: FieldChange[], via: string | null) {
    if (!changes.length) return;
    const audit = { companyId, customerId: current.id, actorId: user.id, actorRole: user.roleCode ?? 'UNKNOWN' };
    const who = `${current.name} (${current.code})`;
    const tail = via ? ` (${via})` : '';
    const email = changes.find((c) => c.field === 'email');
    const terms = changes.filter((c) => CREDIT_TERMS_FIELDS.includes(c.field));
    const level = changes.find((c) => c.field === 'priceLevelCode');
    const rest = changes.filter((c) => c !== email && c !== level && !terms.includes(c));
    if (level) {
      const word = (code: FieldChange['from']) => code ?? "the channel's";
      await tx.customerAuditLog.create({ data: { ...audit, action: CUSTOMER_AUDIT_ACTIONS.PRICE_LEVEL_CHANGED, detail: `${who}: price level ${word(level.from)} → ${word(level.to)}${tail}` } });
    }
    if (email) {
      await tx.customerAuditLog.create({ data: { ...audit, action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_EMAIL_CHANGED, detail: `${who}: ${email.from ?? '—'} → ${email.to ?? '—'}${tail}` } });
    }
    if (terms.length) {
      await tx.customerAuditLog.create({ data: { ...audit, action: CUSTOMER_AUDIT_ACTIONS.CREDIT_TERMS_CHANGED, detail: `${who}: ${describeChanges(terms)}${tail}` } });
    }
    if (rest.length) {
      await tx.customerAuditLog.create({ data: { ...audit, action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_EDITED, detail: `${who}: ${describeChanges(rest)}${tail}` } });
    }
  }

  codeExists(code: string) {
    return new ConflictException({ error: ERROR_CODES.CUSTOMER_CODE_EXISTS, message: `Customer code ${code} is already in use` });
  }

  gstinStateMismatch(gstin: string, stateCode: string) {
    return new BadRequestException({
      error: ERROR_CODES.GSTIN_STATE_MISMATCH,
      message: `GSTIN ${gstin} is from state ${gstin.slice(0, 2)}, but the state code is ${stateCode}. The first two digits of a GSTIN are its state.`,
    });
  }

  async updateEmail(user: RequestUser, companyId: string, id: string, input: UpdateCustomerEmailDto) {
    const dto = { email: emailOf(input.email) ?? null };
    const current = await this.findOrThrow(companyId, id);
    if (current.email === dto.email) {
      return { customerId: current.id, email: current.email, updatedAt: current.updatedAt.toISOString() };
    }
    const customer = await this.prisma.$transaction(async (tx) => {
      const row = await tx.customer.update({ where: { id }, data: { email: dto.email } });
      await tx.customerAuditLog.create({
        data: {
          companyId,
          action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_EMAIL_CHANGED,
          customerId: id,
          detail: `${current.name} (${current.code}): ${current.email ?? '—'} → ${dto.email ?? '— (cleared)'}`,
          actorId: user.id,
          actorRole: user.roleCode ?? 'UNKNOWN',
        },
      });
      return row;
    });

    return {
      customerId: customer.id,
      email: customer.email,
      updatedAt: customer.updatedAt.toISOString(),
    };
  }

  /**
   * Changes a customer's default channel and the series it bills on. New orders follow it;
   * invoices already issued keep their numbers. The sister company stays on the institutional series.
   */
  async updateChannel(user: RequestUser, companyId: string, id: string, dto: UpdateCustomerChannelDto) {
    const customer = await this.findOrThrow(companyId, id);
    if (customer.sisterCompany) {
      throw new BadRequestException({
        error: ERROR_CODES.SISTER_CHANNEL,
        message: 'The sister company is always billed on the institutional series.',
        details: { customerId: id },
      });
    }

    let updated = customer;
    if (customer.channel !== dto.channel) {
      const seriesPrefix = seriesPrefixFor(companyId, dto.channel);
      updated = await this.prisma.$transaction(async (tx) => {
        const row = await tx.customer.update({
          where: { id },
          data: { channel: dto.channel, channelSource: 'MANUAL', seriesPrefix },
          include: { owner: true },
        });
        await tx.customerAuditLog.create({
          data: {
            companyId,
            action: CUSTOMER_AUDIT_ACTIONS.CHANNEL_CHANGED,
            customerId: id,
            detail: `${customer.name}: channel ${CHANNEL_LABEL[customer.channel]} → ${CHANNEL_LABEL[dto.channel]} (series ${seriesPrefix}): ${dto.reason}`,
            reason: dto.reason,
            actorId: user.id,
            actorRole: user.roleCode ?? 'UNKNOWN',
          },
        });
        // Without a level of its own the customer is priced at its channel's
        if (!customer.priceLevelCode) await requestPrices(tx, 'CUSTOMER', companyId, [id], 'PERCENT', 'the channel changed', user.id);
        return row;
      });
    }

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id], this.prisma, MOST_OVERDUE_SHOWN), this.creditStanding.displayRules(companyId)]);
    return this.toCustomerView(updated, overdue, rules);
  }

  /**
   * Assigns one customer or many to a collection owner (null = Unassigned), all or nothing.
   * The Tally group change waits for the sync (`tallyGroupPending`); each changed customer is audited.
   */
  async assignOwner(user: RequestUser, companyId: string, dto: AssignCustomerOwnerDto) {
    const ids = [...new Set(dto.customerIds)];
    let owner: CollectionOwner | null = null;

    const changed = await this.prisma.$transaction(
      async (tx) => {
        // The owner first, held for share: not deactivated and its Tally group not changed until this commits (404, 409 OWNER_INACTIVE)
        owner = dto.ownerId ? await lockOwnerForAssignment(tx, companyId, dto.ownerId) : null;
        const target: CollectionOwner | null = owner;
        const targetGroup = target?.tallyGroup ?? UNASSIGNED_GROUP;
        // Row locks in a fixed order: concurrent assignments of the same customers queue up
        await tx.$queryRaw`SELECT id FROM customers WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
        // Bounded by MAX_BULK_OWNER_CUSTOMERS (DTO)
        const customers = await tx.customer.findMany({
          where: { id: { in: ids }, companyId },
          include: { owner: true },
        });

        const found = new Set(customers.map((c) => c.id));
        const missing = ids.filter((id) => !found.has(id));
        if (missing.length > 0) {
          throw new NotFoundException({
            error: ERROR_CODES.CUSTOMER_NOT_FOUND,
            message: `Customers not found in ${companyId}: ${missing.join(', ')}`,
            details: { customerIds: missing },
          });
        }
        const sister = customers.find((c) => c.sisterCompany);
        if (sister) {
          throw new BadRequestException({
            error: ERROR_CODES.SISTER_OWNER,
            message: `${sister.name} is the sister company's ledger (not a Sundry Debtor): it has no collection owner.`,
            details: { customerId: sister.id },
          });
        }

        const moving = customers.filter((c) => (c.ownerId ?? null) !== (target?.id ?? null));
        const pendingOf = (c: { tallyGroup: string | null }) =>
          (c.tallyGroup ?? UNASSIGNED_GROUP) === targetGroup ? null : targetGroup;

        // Two statements however large the selection: the pending group is either null or the target
        for (const pending of [null, targetGroup]) {
          const rows = moving.filter((c) => pendingOf(c) === pending).map((c) => c.id);
          if (rows.length > 0) {
            await tx.customer.updateMany({
              where: { id: { in: rows } },
              data: { ownerId: target?.id ?? null, tallyGroupPending: pending },
            });
          }
        }

        if (moving.length > 0) {
          await tx.customerAuditLog.createMany({
            data: moving.map((c) => {
              const pending = pendingOf(c);
              const tallyNow = c.tallyGroup ?? UNASSIGNED_GROUP;
              return {
                companyId,
                action: CUSTOMER_AUDIT_ACTIONS.OWNER_CHANGED,
                customerId: c.id,
                ownerId: target?.id ?? null,
                detail: `${c.name}: collection owner ${ownerLabel(c.owner)} → ${ownerLabel(target)}${dto.customerIds.length > 1 ? ` (bulk, ${dto.customerIds.length} customers)` : ''}; Tally group ${pending ? `${tallyNow} → ${pending} at the next sync (A5)` : `stays ${tallyNow}`}: ${dto.reason}`,
                reason: dto.reason,
                actorId: user.id,
                actorRole: user.roleCode ?? 'UNKNOWN',
              };
            }),
          });
        }
        return moving.length;
      },
      { timeout: 15_000 },
    );

    const assigned = owner as CollectionOwner | null;
    return {
      changed,
      unchanged: ids.length - changed,
      owner: assigned
        ? { id: assigned.id, name: assigned.name, title: assigned.title, tallyGroup: assigned.tallyGroup, staffUserId: assigned.staffUserId }
        : null,
    };
  }

  /**
   * tally-sync-service reports that a LEDGER_CUSTOMER alteration reached Tally (demo connector.ts markSynced). When the
   * pending group is the one reported, Tally now holds the ledger there: tallyGroup takes it and the pending group is
   * cleared, with one audit entry. Otherwise nothing changes and the answer says why: an owner change made after the
   * job was queued has a new pending group, which its own alteration will report. A service token only.
   */
  async markTallyGroupSynced(user: RequestUser, companyId: string, id: string, dto: TallyGroupSyncedDto) {
    // The ADMIN wildcard passes PermissionsGuard, but a person never reports what Tally holds
    if (!user.id.startsWith('svc:')) {
      throw new ForbiddenException({
        error: ERROR_CODES.SERVICE_TOKEN_REQUIRED,
        message: 'Only tally-sync-service reports a ledger group move in Tally.',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const current = await tx.customer.findFirst({ where: { id, companyId } });
      if (!current) {
        throw new NotFoundException({
          error: ERROR_CODES.CUSTOMER_NOT_FOUND,
          message: `Customer ${id} does not exist`,
        });
      }

      // Conditional on the pending group, so an owner change committed meanwhile is never cleared by an older report
      const { count } = await tx.customer.updateMany({
        where: { id, companyId, tallyGroupPending: dto.tallyGroup },
        data: { tallyGroup: dto.tallyGroup, tallyGroupPending: null },
      });
      if (count === 0) {
        const now = (await tx.customer.findFirst({ where: { id, companyId }, select: { tallyGroup: true, tallyGroupPending: true } })) ?? current;
        return {
          customerId: id,
          updated: false,
          reason: now.tallyGroupPending === null ? 'NOTHING_PENDING' : 'PENDING_GROUP_DIFFERS',
          tallyGroup: now.tallyGroup,
          tallyGroupPending: now.tallyGroupPending,
        };
      }

      await tx.customerAuditLog.create({
        data: {
          companyId,
          action: CUSTOMER_AUDIT_ACTIONS.TALLY_GROUP_SYNCED,
          customerId: id,
          ownerId: current.ownerId,
          detail: `${current.name} (${current.code}): ledger group moved in Tally, ${current.tallyGroup ?? UNASSIGNED_GROUP} → ${dto.tallyGroup}`,
          actorId: user.id,
          actorRole: SERVICE_ACTOR_ROLE,
        },
      });
      return { customerId: id, updated: true, reason: null, tallyGroup: dto.tallyGroup, tallyGroupPending: null };
    });
  }

  /**
   * The running ledger, a page of entries at a time (0.2.0 A3). The first page (no cursor) carries the summary: the customer with its
   * most overdue bills, the credit on account, the open bills by age and the invoices awaiting collection. A cursor page carries the
   * entries and balances only (summaryIncluded false): since step 2a-2 the summary's fields are left out, and its customer, as a list row's,
   * carries no bills. Every open bill is a page of GET /customers/:id/open-bills.
   */
  async getLedger(companyId: string, id: string, query: CustomerLedgerQueryDto) {
    const customer = await this.findOrThrow(companyId, id);
    const running = await this.runningLedger(companyId, customer, query);
    return {
      customerId: customer.id,
      customerName: customer.name,
      creditLimit: toNumber(customer.creditLimit),
      totalOutstanding: toNumber(customer.currentOutstanding),
      ...running,
    };
  }

  /** GET /customers/:id/open-bills (0.2.0 A3): one page of the customer's open bills, by a page number or the previous page's cursor. */
  async getOpenBills(companyId: string, id: string, query: CustomerOpenBillsQueryDto) {
    await this.findOrThrow(companyId, id);
    const { rows, pagination, nextCursor } = await this.openBillsPage(id, query);
    const items = rows.map((b) => {
      const days = daysOverdue(b.dueDate);
      return {
        id: b.id,
        ref: b.ref,
        opening: b.opening,
        billDate: fromDbDate(b.billDate),
        dueDate: fromDbDate(b.dueDate),
        amount: toNumber(b.amount),
        pending: toNumber(b.pending),
        daysOverdue: days,
        bucket: ageBucket(days),
        orderId: b.orderId,
      };
    });
    // Continues the open bills: send it as cursor, with the same sort and filters
    return { items, pagination, nextCursor };
  }

  /**
   * One page of the customer's open bills, by cursor or a shallow page. Raw, with pending > 0 written out: the partial indexes of
   * a customer's open bills by due date and by bill date. overdue, from and to, the order and the search are checked within them.
   * At most one customer's open bills are read (a plan made for the customers at large, who have few, sorts them).
   */
  private async openBillsPage(customerId: string, query: CustomerOpenBillsQueryDto) {
    const sortBy = query.sortBy ?? 'dueDate';
    const sortOrder = query.sortOrder ?? (query.sortBy ? 'desc' : 'asc');
    const today = businessToday();
    const billDate = dbDateRange(query.from, query.to);
    const parts = [
      Prisma.sql`b."customerId" = ${customerId}::uuid AND b.pending > 0`,
      // dueDate is a DATE: overdue means due before today's business date; a bill due today is not overdue
      ...(query.overdue === undefined ? [] : [query.overdue ? Prisma.sql`b."dueDate" < ${today}::date` : Prisma.sql`b."dueDate" >= ${today}::date`]),
      ...(billDate?.gte ? [Prisma.sql`b."billDate" >= ${fromDbDate(billDate.gte)}::date`] : []),
      ...(billDate?.lte ? [Prisma.sql`b."billDate" <= ${fromDbDate(billDate.lte)}::date`] : []),
      ...(query.orderId ? [Prisma.sql`b."orderId" = ${query.orderId}::uuid`] : []),
      ...(query.search ? [Prisma.sql`b.ref ILIKE ${`%${escapeLike(query.search)}%`}`] : []),
    ];
    return rawPage<OpenBillRow>(
      this.prisma,
      { page: query.page, limit: query.limit, skip: query.skip, cursor: query.cursor },
      {
        from: Prisma.sql`customer_bills b`,
        where: Prisma.join(parts, ' AND '),
        sortBy,
        column: sortBy === 'billDate' ? Prisma.sql`b."billDate"` : Prisma.sql`b."dueDate"`,
        type: 'date',
        id: Prisma.sql`b.id`,
        sortOrder,
      },
      (ids) => this.billsByIds(ids),
    );
  }

  /** The bills of one page by id, in the order of the ids. */
  private async billsByIds(ids: string[]): Promise<OpenBillRow[]> {
    if (ids.length === 0) return [];
    const found = new Map((await this.prisma.customerBill.findMany({ where: { id: { in: ids } }, take: ids.length })).map((b) => [b.id, b]));
    return ids.flatMap((id) => found.get(id) ?? []);
  }

  /**
   * Opening bills and invoices on the debit side, every receipt on the credit side. Cash-on-delivery invoices still with
   * the driver are listed apart: they are not on account, so the balance today always equals currentOutstanding.
   * A credit note is a credit; its refund is a debit of the same amount, so a refund leaves the balance as it was. A reversal
   * posts the opposite rows, and the note keeps its number.
   *
   * One page of entries at a time (AGENT.md §3.3), in the order (at, kind, id): the rows after the cursor, or from `from`,
   * and before the end of `to`, limit + 1 from each source, merged. entriesOrder=desc reads the same rows newest first: the rows
   * before the cursor (or before the end of `to`) and from `from`. Every row shows the balance after it, and openingBalance is the
   * balance before the page's oldest entry, in either order. closingBalance is currentOutstanding.
   *
   * No balance is a sum of the customer's history (0.2.0 Q2). The ledger's total is currentOutstanding, so a balance is currentOutstanding
   * less what moved after it, which reads the moves from that point to today only:
   * - a cursor page starts from the balance its cursor carries (as office cash's book does): oldest first the balance after the previous
   *   page's last row, newest first the balance before the previous page's oldest row;
   * - the first page oldest first starts from 0 (before the first move) or, with `from`, currentOutstanding less the moves from `from` on;
   * - the first page newest first starts from currentOutstanding or, with `to`, currentOutstanding less the moves after the end of `to`;
   * - a cursor without a balance (made by hand) starts from currentOutstanding less the moves after its position.
   */
  private async runningLedger(companyId: string, customer: CustomerWithOwner, query: CustomerLedgerQueryDto) {
    const limit = query.limit;
    const order = query.entriesOrder ?? 'asc';
    const newestFirst = order === 'desc';
    const firstPage = query.cursor === undefined;
    const range = dateRange(query.from, query.to);
    const cursor = query.cursor !== undefined ? decodeLedgerCursor(query.cursor, order) : undefined;
    const position = cursor?.move;
    const after = newestFirst ? undefined : position;
    const from = after ? undefined : range?.gte;
    // Newest first, the cursor is the upper bound and replaces the end of `to`, which the first page already applied
    const beforeAt = newestFirst ? position : undefined;
    const before = beforeAt ? undefined : range?.lt;
    const start: LedgerBound | null = after ? { op: '>', at: after.at, position: after } : from ? { op: '>=', at: from } : null;
    const end: LedgerBound | null = beforeAt ? { op: '<', at: beforeAt.at, position: beforeAt } : before ? { op: '<', at: before } : null;
    const bounds = [start, end].flatMap((b) => b ?? []);

    // What moved after the balance the page starts from (oldest first, the balance before its first row; newest first, the balance after
    // its newest row): nothing to read with a carried balance, from the very start, or newest first with no end
    const later: { bound: LedgerBound; invoices: { atOrAfter?: LedgerMove; after?: LedgerMove; from?: Date } } | null =
      cursor?.balance !== undefined
        ? null
        : newestFirst
          ? beforeAt
            ? { bound: { op: '>=', at: beforeAt.at, position: beforeAt }, invoices: { atOrAfter: beforeAt } }
            : before
              ? { bound: { op: '>=', at: before }, invoices: { from: before } }
              : null
          : after
            ? { bound: { op: '>', at: after.at, position: after }, invoices: { after } }
            : from
              ? { bound: { op: '>=', at: from }, invoices: { from } }
              : null;
    const noMoves: { total: Prisma.Decimal | null }[] = [{ total: null }];

    const [moves, invoices, movedLater, invoicedLater, openMap, rules, oldestBills, credits, unsettled] = await Promise.all([
      this.prisma.$queryRaw<LedgerMove[]>(ledgerPage(companyId, customer.id, bounds, newestFirst, limit + 1)),
      newestFirst
        ? this.orders.ledgerInvoicesNewestFirst(companyId, customer.id, { beforePosition: beforeAt, before, from }, limit + 1)
        : this.orders.ledgerInvoices(companyId, customer.id, { after, from, before }, limit + 1),
      later ? this.prisma.$queryRaw<{ total: Prisma.Decimal | null }[]>(ledgerSum(companyId, customer.id, later.bound)) : Promise.resolve(noMoves),
      later ? this.orders.ledgerInvoicesLater(companyId, customer.id, later.invoices) : Promise.resolve(new Prisma.Decimal(0)),
      // The first page's customer shows its most overdue bills (A4); a cursor page's, as a list row, the figures only
      this.creditStanding.loadOpenBills([customer.id], this.prisma, firstPage ? MOST_OVERDUE_SHOWN : 0),
      this.creditStanding.displayRules(companyId),
      // The summary, on the first page only
      firstPage ? this.creditStanding.oldestOpenBills(customer.id, MAX_BILLS_OF_ONE) : Promise.resolve([] as BillFacts[]),
      // Credit still on the account, note by note, oldest first: the partial index of those notes (its condition written out)
      firstPage
        ? this.prisma.$queryRaw<OpenCredit[]>`
        SELECT id, "cnNo", "issuedAt", total, "onAccount" FROM credit_notes
         WHERE "companyId" = ${companyId} AND "customerId" = ${customer.id}::uuid AND status = 'ISSUED' AND "onAccount" > 0
         ORDER BY "issuedAt", id LIMIT ${MAX_OPEN_CREDITS}`
        : Promise.resolve([] as OpenCredit[]),
      firstPage ? this.orders.unsettledInvoices(companyId, customer.id) : Promise.resolve([] as CustomerInvoice[]),
    ]);

    // Merge the two sources in the page's order and keep limit + 1, so cursorPage knows whether more follow
    const merged: LedgerMove[] = [
      ...moves.map((m) => ({ at: m.at, kind: m.kind, id: m.id })),
      ...invoices.map((o) => ({ at: o.invoicedAt, kind: 'INVOICE', id: o.orderId })),
    ]
      .sort(newestFirst ? (a, b) => compareLedger(b, a) : compareLedger)
      .slice(0, limit + 1);
    const page = cursorPage(
      merged.map((m) => ({ at: m.at, kind: m.kind, rowId: m.id, id: `${m.kind}:${m.id}` })),
      limit,
      LEDGER_CURSOR_SORT,
      order,
      (m) => m.at.toISOString(),
    );

    // Details of the page's rows only
    const idsOf = (...kinds: string[]) => page.items.filter((m) => kinds.includes(m.kind)).map((m) => m.rowId);
    const billIds = idsOf('OPENING_BILL');
    const receiptIds = [...new Set(idsOf('RECEIPT').map((id) => id.split(':')[0]))];
    const noteIds = [...new Set(idsOf('CREDIT_NOTE', 'CASH_REFUND').map((id) => id.split(':')[0]))];
    const [bills, receipts, notes] = await Promise.all([
      this.prisma.customerBill.findMany({ where: { id: { in: billIds } }, take: limit }),
      this.prisma.receipt.findMany({ where: { id: { in: receiptIds } }, include: { allocations: true }, take: limit }),
      this.prisma.creditNote.findMany({ where: { id: { in: noteIds } }, take: limit }),
    ]);
    const invoiceNos = await this.orders.invoiceNosOf(
      companyId,
      receipts.filter((r) => !r.allocations.length && r.orderId).map((r) => r.orderId as string),
    );
    const billOf = new Map(bills.map((b) => [b.id, b]));
    const receiptOf = new Map(receipts.map((r) => [r.id, r]));
    const noteOf = new Map(notes.map((n) => [n.id, n]));
    const invoiceOf = new Map(invoices.map((o) => [o.orderId, o]));
    const tolerance = new Prisma.Decimal('0.005');

    type Entry = { id: string; date: string; kind: string; ref: string | null; detail: string; debit: number; credit: number; orderId: string | null; receiptId: string | null; creditNoteId: string | null };
    const rows: Entry[] = [];
    for (const m of page.items) {
      if (m.kind === 'OPENING_BILL') {
        const b = billOf.get(m.rowId);
        if (b) rows.push({ id: b.id, date: fromDbDate(b.billDate), kind: 'OPENING_BILL', ref: b.ref, detail: 'Opening balance bill (carried from Tally)', debit: toNumber(b.amount), credit: 0, orderId: null, receiptId: null, creditNoteId: null });
      } else if (m.kind === 'INVOICE') {
        const o = invoiceOf.get(m.rowId);
        if (!o) continue;
        const how = o.creditAmount.gte(o.grandTotal.minus(tolerance))
          ? 'on account'
          : o.creditAmount.gt(0)
            ? `part on account (${formatInr(o.creditAmount)})`
            : o.deliveryRequired
              ? 'paid on delivery'
              : 'paid at counter';
        rows.push({ id: o.orderId, date: o.invoicedAt.toISOString(), kind: 'INVOICE', ref: o.invoiceNo, detail: `Sales invoice · ${how}`, debit: toNumber(o.grandTotal), credit: 0, orderId: o.orderId, receiptId: null, creditNoteId: null });
      } else if (m.kind === 'RECEIPT') {
        const r = receiptOf.get(m.rowId.split(':')[0]);
        if (!r) continue;
        if (m.rowId.endsWith(':reversal')) {
          rows.push({ id: m.rowId, date: m.at.toISOString(), kind: 'RECEIPT', ref: r.receiptNo, detail: `Reversal of the receipt: ${r.reverseReason ?? ''}`, debit: toNumber(r.total), credit: 0, orderId: r.orderId, receiptId: r.id, creditNoteId: null });
          continue;
        }
        const against = r.allocations.length ? r.allocations.map((a) => billText(a.ref)).join(', ') : r.orderId && invoiceNos.has(r.orderId) ? invoiceText(invoiceNos.get(r.orderId)) : '';
        const where = r.context === 'COLLECTION' ? 'Collection' : r.context === 'DELIVERY' ? 'Collected on delivery' : 'Paid at counter';
        rows.push({ id: r.id, date: r.createdAt.toISOString(), kind: 'RECEIPT', ref: r.receiptNo, detail: `${where} · against ${against}`, debit: 0, credit: toNumber(r.total), orderId: r.orderId, receiptId: r.id, creditNoteId: null });
      } else {
        const [noteId, part] = m.rowId.split(':');
        const n = noteOf.get(noteId);
        if (!n) continue;
        const against = n.invoiceNo || n.orderId ? ` against ${invoiceText(n.invoiceNo)}` : ' on account';
        const row = { ref: n.cnNo, orderId: n.orderId, receiptId: null, creditNoteId: n.id, date: m.at.toISOString() };
        const total = toNumber(n.total);
        if (part === undefined) rows.push({ ...row, id: n.id, kind: 'CREDIT_NOTE', detail: `Credit note${against}`, debit: 0, credit: total });
        else if (part === 'refund') rows.push({ ...row, id: m.rowId, kind: 'CASH_REFUND', detail: `Cash paid back${against}`, debit: total, credit: 0 });
        else if (part === 'reversal') rows.push({ ...row, id: m.rowId, kind: 'CREDIT_NOTE', detail: `Reversal of the credit note: ${n.reversalReason ?? ''}`, debit: total, credit: 0 });
        else if (part === 'refund-reversal') rows.push({ ...row, id: m.rowId, kind: 'CASH_REFUND', detail: 'Reversal of the refund: cash back in the office', debit: 0, credit: total });
      }
    }

    // The balance the page starts from: oldest first, the balance before its first row; newest first, the balance after its newest row
    const outstanding = customer.currentOutstanding;
    const laterTotal = new Prisma.Decimal(movedLater[0]?.total ?? 0).plus(invoicedLater);
    const startingSum = cursor?.balance ?? (!newestFirst && !after && !from ? new Prisma.Decimal(0) : outstanding.minus(laterTotal));
    let balance = startingSum;
    const entries = rows.map((r) => {
      if (newestFirst) {
        // startingSum is the balance after the newest row; walking back, the balance before a row is the next row's after
        const afterRow = balance;
        balance = balance.minus(r.debit).plus(r.credit);
        return { ...r, balance: toNumber(afterRow) };
      }
      balance = balance.plus(r.debit).minus(r.credit);
      return { ...r, balance: toNumber(balance) };
    });
    // The balance before the page's oldest entry: the starting balance oldest first, what is left after walking back newest first
    const openingBalance = newestFirst ? balance : startingSum;
    // The next page starts where this one ends: oldest first from the balance after its last row, newest first from the balance before
    // its oldest row. Both are where the walk stopped
    const last = page.items[page.items.length - 1];
    const nextCursor = page.nextCursor && last ? encodeCursor({ value: last.at.toISOString(), id: `${last.id}=${balance.toFixed(2)}` }, LEDGER_CURSOR_SORT, order) : null;

    const { totals } = agedOpen(openMap.get(customer.id));
    const openBills = ageBills(oldestBills).map((b) => ({ ...b, bucket: ageBucket(b.overdueDays) }));
    return {
      // A cursor page's customer is a list row's: the figures, no bills
      customer: this.toCustomerView(customer, openMap, rules, !firstPage),
      // The balance before the oldest entry of this page (the first oldest first, the last newest first)
      openingBalance: toNumber(openingBalance),
      entries,
      // The balance today, whatever page or window was asked for
      closingBalance: toNumber(outstanding),
      // Continues entries: send it as cursor, with the same entriesOrder, for the next page of the running ledger
      nextCursor,
      // True on the first page, which alone carries what follows; a cursor page leaves them out (0.2.0 step 2a-2: the web reads them
      // from the first page only)
      summaryIncluded: firstPage,
      ...(firstPage && {
        credits: credits.map((n) => ({ id: n.id, cnNo: n.cnNo, issuedAt: n.issuedAt?.toISOString() ?? null, total: toNumber(n.total), onAccount: toNumber(n.onAccount) })),
        creditOnAccount: toNumber(credits.reduce((acc, n) => acc.plus(n.onAccount), new Prisma.Decimal(0))),
        // The oldest 1,000 by bill date at most (MAX_BILLS_OF_ONE), how many there are in all, and what they all come to by age. Every one
        // of them is a page of GET /customers/:id/open-bills
        openBills,
        openBillsTotal: totals.count,
        buckets: totals.buckets,
        awaitingCollection: unsettled.map((o) => ({ orderId: o.orderId, invoiceNo: o.invoiceNo, amount: toNumber(o.grandTotal.minus(o.amountReceived).minus(o.creditAmount)), status: o.status })),
      }),
    };
  }

  // Another company's customer does not exist here: the same 404 as an unknown id. A deactivated one is still found (history)
  private async findOrThrow(companyId: string, id: string, db: Prisma.TransactionClient = this.prisma): Promise<CustomerWithOwner> {
    const customer = await db.customer.findFirst({ where: { id, companyId }, include: { owner: true } });
    if (!customer) {
      throw new NotFoundException({
        error: ERROR_CODES.CUSTOMER_NOT_FOUND,
        message: `Customer ${id} does not exist`,
      });
    }
    return customer;
  }

  /** One customer as the screens read it; `listRow` (GET /customers, GET /receivables) leaves the standing's bills out (A1, step 2a-2). */
  toCustomerView(c: CustomerWithOwner, bills: Map<string, BillFacts[] | OpenBills>, rules: CreditRules, listRow = false) {
    const standing = standingOf(c, bills.get(c.id) ?? [], rules);
    const available = c.creditLimit.minus(c.currentOutstanding);

    const owner = c.owner ?? null;

    return {
      id: c.id,
      companyId: c.companyId,
      code: c.code,
      name: c.name,
      customerType: c.customerType,
      channel: c.channel,
      channelSource: c.channelSource,
      seriesPrefix: c.seriesPrefix,
      sisterCompany: c.sisterCompany,
      // False once deactivated (M3)
      active: c.active,
      ownerId: c.ownerId,
      owner: owner
        ? // active: false shows "(inactive)" beside a customer that is itself inactive (P6 M1)
          { id: owner.id, name: owner.name, title: owner.title, tallyGroup: owner.tallyGroup, staffUserId: owner.staffUserId, active: owner.active }
        : null,
      tallyName: c.tallyName,
      tallyGroup: c.tallyGroup,
      tallyGroupPending: c.tallyGroupPending,
      gstin: c.gstin,
      address: c.address,
      area: c.area,
      pincode: c.pincode,
      distanceKm: toNumber(c.distanceKm),
      phone: c.phone,
      stateCode: c.stateCode,
      creditLimit: toNumber(c.creditLimit),
      currentOutstanding: toNumber(c.currentOutstanding),
      availableCredit: toNumber(available),
      isOverdue: standing.overdueAmount > 0 || (c.creditLimit.gt(0) && available.lt(0)),
      creditDays: c.creditDays,
      // Null for Days (creditDays per bill), else the cycle the bills fall due on
      creditCycle: cycleOf(c.creditCycle),
      // The fewest days a batch must have left to be sold to this customer; 0: no minimum (A7)
      minShelfLifeDays: c.minShelfLifeDays,
      // The customer's own level; both null: the channel's
      priceLevelId: c.priceLevelId,
      priceLevelCode: c.priceLevelCode,
      email: c.email,
      // D2-40: CHOICE_ERP made in the app, TALLY typed in Tally and brought in. No path makes a customer from Tally today: CHOICE_ERP
      origin: c.origin,
      // A list row's standing has the figures only: its bills (none read for it) are GET /customers/:id/open-bills
      standing: listRow ? withoutBills(standing) : standing,
      updatedAt: c.updatedAt.toISOString(),
    };
  }
}

/** A standing without its bills: a list row's (A1, 0.2.0 step 2a-2; billsTotal still says how many are open). */
function withoutBills<T extends { bills: unknown }>(standing: T): Omit<T, 'bills'> {
  const rest: Partial<T> = { ...standing };
  delete rest.bills;
  return rest as Omit<T, 'bills'>;
}
