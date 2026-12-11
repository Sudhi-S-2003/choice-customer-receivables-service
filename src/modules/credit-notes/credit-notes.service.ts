import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { CreditAllocationSource, CreditNote, CreditNoteKind, CreditNoteLine, CreditNoteReason, CreditNoteStatus, Customer, OfficeCashKind, Prisma, RecordOrigin, TenderMode } from '@prisma/client';
import { CUSTOMER_AUDIT_ACTIONS, DOC_NO_MAX_LENGTH, DOCUMENT_SERIES, ERROR_CODES, KAFKA_EVENTS, KAFKA_TOPICS, TALLY_BRING_IN, TALLY_KINDS, TALLY_REQUEST, TALLY_SALES_KIND } from '../../common/constants/business.constants';
import { WithdrawTallyRequestDto } from '../../common/dto/tally-request.dto';
import {
  appliesAtOnce,
  assertWithdrawable,
  cancelFinal,
  isAltered,
  isCancelled,
  isRefused,
  noRequest,
  notYetApplied,
  refusalText,
  requestData,
  requestOpen,
  TALLY_ACTOR,
  TallyOutcomeEvent,
  tallyRequestView,
  tallyStateOf,
} from '../../common/utils/tally-request.util';
import { TallyStateReaderService } from '../../infrastructure/readers/tally-state-reader.service';
import { NumberedBy, TallyNumberingReaderService } from '../../infrastructure/readers/tally-numbering-reader.service';
import { TallyNumberReaderService } from '../../infrastructure/readers/tally-number-reader.service';
import { holdsPermission, PERMISSIONS } from '../../common/constants/permissions.constant';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { dateRange, escapeLike, searchAcross } from '../../common/dto/list-query';
import { Branches, boundedList, boundedMeta, COUNT_CAP, CountArgs, ListSpec } from '../../common/dto/bounded-list';
import { assertCursorValue, assertSortServed, RawList, rawPage, rawSum } from '../../common/dto/list-plan';
import { creditNoteNoText, documentNumberYear, nextCreditNoteNo, onCreditNoteSeries } from '../../common/utils/document-sequence.util';
import { priceNumber } from '../../common/utils/customer-price.util';
import { customerSnapshot, frozenCustomer } from '../../common/utils/customer-snapshot';
import { fromDbDate } from '../../common/utils/date.util';
import { financialYearOf } from '../../common/utils/financial-year.util';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { billText, creditNoteText, invoiceText, seriesNumberedBy } from '../../common/utils/voucher-number.util';
import { assertSameBringIn, bringInRefused, BringInResult, originColumns, runBringIn, tallyVoucherText, voucherInstant } from '../../common/utils/tally-bring-in.util';
import { InventoryClient } from '../../infrastructure/clients/inventory.client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { ComplianceSettingsReaderService, CreditNoteDocument } from '../../infrastructure/readers/compliance-settings-reader.service';
import { InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { CreditableInvoice, OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { BOOK_TX_OPTIONS, OfficeCashBookService } from '../office-cash/office-cash-book.service';
import {
  assertReasonNote,
  buildNote,
  BuiltNote,
  CREDIT_NOTE_KIND_LABEL,
  CREDIT_NOTE_REASON_LABEL,
  EarlierCredit,
  isWithReference,
  NOTHING_TAKEN,
  refundableCash,
  sameRaiseRequest,
  WITHOUT_REFERENCE_TEXT,
} from './credit-note.rules';
import {
  ApproveCreditNoteDto,
  CreditableInvoicesQueryDto,
  CreditNoteFlag,
  CreditNotePreviewDto,
  ListCreditNotesQueryDto,
  RaiseCreditNoteDto,
  RejectCreditNoteDto,
  ReverseCreditNoteDto,
  SetOffCreditDto,
  TallyCreditNoteDto,
} from './dto/credit-note.dto';

type Tx = Prisma.TransactionClient;
type NoteWithLines = CreditNote & { lines: CreditNoteLine[] };

/** Waiting and issued notes hold their quantity and value; rejected and reversed ones free it. */
const LIVE: CreditNoteStatus[] = [CreditNoteStatus.AWAITING_APPROVAL, CreditNoteStatus.ISSUED];
const MAX_ROWS = 1000;
const EPS = new Prisma.Decimal('0.004');

/** A note a route may still change (0.2.0 piece 13a): no request waiting for Tally, and its cancel neither confirmed nor sent (F-c). */
const OPEN_FOR_CHANGE = { tallyRequest: null, tallyCancelFinal: { not: true } } satisfies Prisma.CreditNoteWhereInput;

/**
 * A list row's note (0.2.0 A8): no lines and no allocations, their counts beside it (countsOf). One note's are on GET
 * /receivables/credit-notes/:id: step 2a-2 took them off the rows once the web read them there.
 */
const listInclude = {
  customer: { select: { id: true, code: true, name: true, gstin: true, address: true, area: true, pincode: true, stateCode: true, sisterCompany: true } },
} satisfies Prisma.CreditNoteInclude;
/** One note's answer: a list row's, with its lines, its allocations and the set-off waiting for Tally. */
const noteInclude = {
  ...listInclude,
  lines: { orderBy: { lineNo: 'asc' } },
  allocations: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  // A set-off waiting for Tally (0.2.0 piece 13a): one row a bill, at most a page of them
  requestedAllocations: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: MAX_ROWS },
} satisfies Prisma.CreditNoteInclude;
type ListNoteRow = Prisma.CreditNoteGetPayload<{ include: typeof listInclude }>;
type NoteRow = Prisma.CreditNoteGetPayload<{ include: typeof noteInclude }>;
/** What a list row counts of its note, by the note's indexes (0.2.0 A8). */
interface NoteCounts {
  lineCount: number;
  allocationCount: number;
  requestedAllocationCount: number;
}

export interface ReturnInspectedEvent {
  inspectionId: string;
  creditNoteId: string;
  notReceivedQty: number;
  inspectedAt: string;
  lines: { creditNoteLineId: string; goodQty: number; damagedQty: number; notReceivedQty: number }[];
}

export interface ReturnFlagAcknowledgedEvent {
  creditNoteId: string;
  acknowledgedAt: string;
}

const firstName = (names: Map<string, string>, id: string | null) => (id ? names.get(id)?.split(' (')[0] ?? id : '');
const isUniqueOn = (err: unknown, field: string) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && String(err.meta?.target).includes(field);

/** The stage of the goods, for the list: none, not yet with the godown, with it, signed off, short, or reversed. */
function goodsStage(n: Pick<CreditNote, 'hasGoods' | 'status' | 'inspectedAt' | 'notReceivedQty'>) {
  if (!n.hasGoods) return 'NONE';
  if (n.status === CreditNoteStatus.REVERSED) return 'REVERSED';
  if (n.status !== CreditNoteStatus.ISSUED) return 'NOT_YET';
  if (!n.inspectedAt) return 'WITH_GODOWN';
  return n.notReceivedQty.gt(0) ? 'NOT_RECEIVED' : 'BACK';
}

/**
 * The list's return-flag filter, in the database (CREDIT_NOTE_FLAGS). OPEN is goodsStage NOT_RECEIVED with no acknowledgement:
 * issued, signed off by the godown, some quantity not received, flagAckAt null.
 */
export function flagWhere(flag: CreditNoteFlag): Prisma.CreditNoteWhereInput {
  const notReceived: Prisma.CreditNoteWhereInput = { hasGoods: true, inspectedAt: { not: null }, notReceivedQty: { gt: 0 } };
  return flag === 'OPEN' ? { ...notReceived, status: CreditNoteStatus.ISSUED, flagAckAt: null } : { ...notReceived, flagAckAt: { not: null } };
}

/**
 * Credit notes: the raise, the supervisor's decision, the issue, the set-off and the reversal. Billing issues a note alone up to
 * the limit; above it, or for any refund, the supervisor approves. The number is minted only at issue, inside one transaction
 * with the bills, the balance, the refund and the event, so a failure anywhere leaves no gap and the note still waiting.
 * Tally: Dr GST SALES and taxes, Cr the party (Agst Ref, New Ref), ROUNDED OFF. A refund is a Payment against the party.
 * The acting user always comes from the token, and every lookup is scoped by company. No cost anywhere in this module.
 */
@Injectable()
export class CreditNotesService {
  private readonly logger = new Logger(CreditNotesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly book: OfficeCashBookService,
    private readonly outbox: OutboxService,
    private readonly settings: ComplianceSettingsReaderService,
    private readonly orders: OrderReaderService,
    private readonly inventory: InventoryReaderService,
    private readonly staff: StaffReaderService,
    private readonly inventoryClient: InventoryClient,
    // tally-sync's state of a note (0.2.0 piece 13a). A test that builds the service by hand may leave it out: every note is then
    // treated as never sent, as before this piece
    private readonly tally?: TallyStateReaderService,
    // Who numbers the CN series (0.2.0 step 4-3): only where it is the ERP's is a number minted at issue; elsewhere the note is
    // issued unnumbered and takes Tally's (TallyNumbersService). A test that builds the service by hand without it issues unnumbered
    private readonly numbering?: TallyNumberingReaderService,
    // Tally's number of the sale a note is raised against, while order-sales has not stored it yet (0.2.0 step 5-3). A test that builds
    // the service by hand may leave it out: the note's invoiceNo then waits for voucher.numbered SALES and the catch-up
    private readonly tallyNumbers?: TallyNumberReaderService,
  ) {}

  /** Who numbers this company's CN series: read once per request, before the transaction (another database). */
  private cnNumbering(companyId: string): Promise<NumberedBy> {
    return seriesNumberedBy(this.numbering, companyId, DOCUMENT_SERIES.CREDIT_NOTE);
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /** POST /receivables/credit-notes/preview: what a note would come to and whether it needs the supervisor. No writes. */
  async preview(companyId: string, dto: CreditNotePreviewDto) {
    const built = await this.build(this.prisma, companyId, dto, await this.prepare(companyId, dto));
    return {
      subtotal: toNumber(built.totals.subtotal),
      cgstAmount: toNumber(built.totals.cgstAmount),
      sgstAmount: toNumber(built.totals.sgstAmount),
      igstAmount: toNumber(built.totals.igstAmount),
      discountAmount: toNumber(built.totals.discountAmount),
      roundOff: toNumber(built.totals.roundOff),
      grandTotal: toNumber(built.totals.grandTotal),
      lines: built.lines.map((l) => this.lineFigures(l)),
      approvalReasons: built.approvalReasons,
      isInterState: built.isInterState,
      invoiceNo: built.order?.invoiceNo ?? null,
      invoiceDate: fromDbDate(built.invoiceDate),
      withReference: isWithReference(built.kind),
      gstNote: isWithReference(built.kind) ? null : WITHOUT_REFERENCE_TEXT,
    };
  }

  /**
   * GET /receivables/credit-notes. summary: how many notes match the filters and what they come to, with the first page and up to
   * COUNT_CAP of them: past it, capped is true and count and total are of the first COUNT_CAP in the list's order (the newest, by
   * default). Null on a later page and on the cursor path, which count nothing (AGENT.md §3.3).
   */
  async list(companyId: string, query: ListCreditNotesQueryDto) {
    const issued = !!(query.issuedFrom || query.issuedTo);
    const sortBy = query.sortBy ?? (issued && !query.flag ? 'issuedAt' : 'createdAt');
    const sortOrder = query.sortOrder ?? 'desc';
    const statuses = [...new Set(query.status ?? [])];
    const kinds = [...new Set(query.kind ?? [])];
    // Every filter goes with createdAt, and an order's notes are few. issuedAt and total go with no other filter than a search, but
    // inside issue dates issuedAt goes with all of them, checked on each note of those days
    const inDates = { set: true, sorts: issued ? ['createdAt', 'issuedAt'] : ['createdAt'] };
    const dated = !!(query.from || query.to);
    assertSortServed(sortBy, {
      status: { ...inDates, set: statuses.length > 0 },
      kind: { ...inDates, set: kinds.length > 0 },
      customerId: { ...inDates, set: !!query.customerId },
      tally: { ...inDates, set: !!query.tally },
      flag: { set: !!query.flag, sorts: ['createdAt'] },
      'from and to': { ...inDates, set: dated },
      'issuedFrom and issuedTo': { set: issued, sorts: dated && !query.flag ? ['issuedAt', 'createdAt'] : ['issuedAt'] },
    });
    if (sortBy === 'total') assertCursorValue(query, sortBy, sortOrder, 'number');
    // page or cursor on (sortBy, id); issuedAt is null until issued, so those rows come last (AGENT.md §3.3)
    const spec: ListSpec = { sortBy, sortOrder, nullable: sortBy === 'issuedAt' && !issued, date: sortBy !== 'total' };
    const { rows, pagination, nextCursor, summary } =
      query.flag ? await this.flagsPage(companyId, query, query.flag, sortOrder, statuses, kinds) : await this.notesPage(companyId, query, spec, statuses, kinds);
    return { items: await this.rowViews(companyId, rows), pagination, nextCursor, summary };
  }

  private async notesPage(companyId: string, query: ListCreditNotesQueryDto, spec: ListSpec, statuses: CreditNoteStatus[], kinds: CreditNoteKind[]) {
    const createdAt = dateRange(query.from, query.to);
    const issuedAt = dateRange(query.issuedFrom, query.issuedTo);
    const or = searchAcross(query.search, ['cnNo', 'invoiceNo']);
    // Several statuses or kinds are read one at a time, each on its own index range. The notes of one customer or one order, a
    // search's matches and the notes issued in some days are read once, and those columns checked on each
    const branched = (statuses.length > 1 || kinds.length > 1) && spec.sortBy === 'createdAt' && !query.customerId && !query.orderId && !or;
    const where: Prisma.CreditNoteWhereInput = {
      companyId,
      ...(statuses.length === 1 ? { status: statuses[0] } : statuses.length && !branched ? { status: { in: statuses } } : {}),
      ...(kinds.length === 1 ? { kind: kinds[0] } : kinds.length && !branched ? { kind: { in: kinds } } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.orderId ? { orderId: query.orderId } : {}),
      ...(query.tally ? (query.tally === 'IN_TALLY' ? { cnNo: { not: null }, tallyGone: null } : { tallyGone: query.tally }) : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(issuedAt ? { issuedAt } : {}),
      ...(or ? { OR: or } : {}),
    };
    const several = <K extends string, V>(name: K, values: V[]) => (values.length > 1 ? values.map((v) => ({ [name]: v })) : [{}]);
    const each = branched ? several('status', statuses).flatMap((s) => several('kind', kinds).map((k) => ({ ...s, ...k }) as Prisma.CreditNoteWhereInput)) : null;
    const branches: Branches<Prisma.CreditNoteWhereInput> | undefined = each
      ? { each, keys: (args) => this.prisma.creditNote.findMany({ ...args, select: { id: true, createdAt: true } }) }
      : undefined;
    const counted: { where: Prisma.CreditNoteWhereInput; orderBy: Record<string, unknown>[]; count: number; total: Prisma.Decimal }[] = [];
    const page = await boundedList(
      query,
      spec,
      where,
      (args) => this.prisma.creditNote.findMany({ ...args, include: listInclude }),
      async ({ where: w, orderBy, take }: CountArgs<Prisma.CreditNoteWhereInput>) => {
        const sums = await this.prisma.creditNote.aggregate({ where: w, orderBy, take, _count: { _all: true }, _sum: { total: true } });
        counted.push({ where: w, orderBy, count: sums._count._all, total: dec(sums._sum.total) });
        return sums._count._all;
      },
      branches,
    );
    const summary = await this.summaryOf(query, page.rows, counted, async () => {
      if (counted.length === 1) {
        const [{ where: w, orderBy }] = counted;
        const sums = await this.prisma.creditNote.aggregate({ where: w, orderBy, take: COUNT_CAP, _sum: { total: true } });
        return dec(sums._sum.total);
      }
      // Each branch's first COUNT_CAP ids, on its own index; the database orders, cuts and sums those (owner, 1 Dec 2026)
      const ids = (
        await Promise.all(counted.map(({ where: w, orderBy }) => this.prisma.creditNote.findMany({ where: w, orderBy, take: COUNT_CAP, select: { id: true } })))
      ).flatMap((rows) => rows.map((n) => n.id));
      if (ids.length === 0) return ZERO;
      const sums = await this.prisma.creditNote.aggregate({ where: { id: { in: ids } }, orderBy: counted[0].orderBy, take: COUNT_CAP, _sum: { total: true } });
      return dec(sums._sum.total);
    });
    return { ...page, summary };
  }

  /**
   * The return-flag filter: raw, on the partial index of the open flags alone, or of the acknowledged ones alone, whose condition is
   * written out, as a value the client sends cannot prove it. The same notes as flagWhere. What is so of every flag is in one COALESCE:
   * taken one by one, the planner multiplies how rare each is among all notes, and reads and sorts every flag for the few it expects.
   */
  private async flagsPage(companyId: string, query: ListCreditNotesQueryDto, flag: CreditNoteFlag, sortOrder: 'asc' | 'desc', statuses: CreditNoteStatus[], kinds: CreditNoteKind[]) {
    const range = dateRange(query.from, query.to);
    const parts = [
      Prisma.sql`n."companyId" = ${companyId}`,
      flag === 'OPEN'
        ? Prisma.sql`n.status = 'ISSUED' AND n."flagAckAt" IS NULL AND n."notReceivedQty" > 0 AND COALESCE(n."hasGoods" AND n."inspectedAt" IS NOT NULL, FALSE)`
        : Prisma.sql`n."flagAckAt" IS NOT NULL AND COALESCE(n."notReceivedQty" > 0 AND n."hasGoods" AND n."inspectedAt" IS NOT NULL, FALSE)`,
      ...(statuses.length ? [Prisma.sql`n.status::text = ANY(${statuses}::text[])`] : []),
      ...(kinds.length ? [Prisma.sql`n.kind::text = ANY(${kinds}::text[])`] : []),
      ...(query.customerId ? [Prisma.sql`n."customerId" = ${query.customerId}::uuid`] : []),
      ...(query.orderId ? [Prisma.sql`n."orderId" = ${query.orderId}::uuid`] : []),
      ...(query.tally ? [query.tally === 'IN_TALLY' ? Prisma.sql`n."cnNo" IS NOT NULL AND n."tallyGone" IS NULL` : Prisma.sql`n."tallyGone" = ${query.tally}`] : []),
      ...(range?.gte ? [Prisma.sql`n."createdAt" >= ${range.gte.toISOString()}::timestamptz`] : []),
      ...(range?.lt ? [Prisma.sql`n."createdAt" < ${range.lt.toISOString()}::timestamptz`] : []),
    ];
    if (query.search) {
      const pattern = `%${escapeLike(query.search)}%`;
      parts.push(Prisma.sql`(n."cnNo" ILIKE ${pattern} OR n."invoiceNo" ILIKE ${pattern})`);
    }
    const list: RawList = { from: Prisma.sql`credit_notes n`, where: Prisma.join(parts, ' AND '), sortBy: 'createdAt', column: Prisma.sql`n."createdAt"`, type: 'instant', id: Prisma.sql`n.id`, sortOrder };
    const total = Prisma.sql`n.total`;
    const counted: { count: number; total: Prisma.Decimal }[] = [];
    const page = await rawPage<ListNoteRow>(
      this.prisma,
      query,
      list,
      (ids) => this.notesByIds(ids),
      async (take) => {
        const sums = await rawSum(this.prisma, list, take, total);
        counted.push({ count: sums.count, total: dec(sums.total) });
        return sums.count;
      },
    );
    const summary = await this.summaryOf(query, page.rows, counted, async () => dec((await rawSum(this.prisma, list, COUNT_CAP, total)).total));
    return { ...page, summary };
  }

  /** The notes of one page by id, in the order of the ids. */
  private async notesByIds(ids: string[]): Promise<ListNoteRow[]> {
    if (ids.length === 0) return [];
    const found = new Map((await this.prisma.creditNote.findMany({ where: { id: { in: ids } }, include: listInclude, take: ids.length })).map((n) => [n.id, n]));
    return ids.flatMap((id) => found.get(id) ?? []);
  }

  /** The first page's summary: the page itself when it shows every match, what its count summed, or the first COUNT_CAP's sum past the cap. */
  private async summaryOf(query: ListCreditNotesQueryDto, rows: ListNoteRow[], counted: { count: number; total: Prisma.Decimal }[], firstSum: () => Promise<Prisma.Decimal>) {
    if (query.cursor !== undefined || query.skip > 0) return null;
    if (counted.length === 0) return { count: rows.length, total: toNumber(rows.reduce((acc, n) => acc.plus(n.total), ZERO)), capped: false };
    const count = counted.reduce((sum, c) => sum + c.count, 0);
    if (count > COUNT_CAP) return { count: COUNT_CAP, total: toNumber(await firstSum()), capped: true };
    return { count, total: toNumber(counted.reduce((acc, c) => acc.plus(c.total), ZERO)), capped: false };
  }

  /** GET /receivables/credit-notes/:id */
  async get(companyId: string, id: string) {
    return (await this.views(companyId, [await this.findRow(this.prisma, companyId, id)]))[0];
  }

  /**
   * GET /receivables/credit-notes/invoices: invoices that can take a note, latest first, with the room left on each. Each row says
   * how many lines it has (lineCount, 0.2.0 A8); its lines are on GET .../invoices/:orderId (off the rows since step 2a-2).
   */
  async invoices(companyId: string, query: CreditableInvoicesQueryDto) {
    const pattern = query.search ? `%${escapeLike(query.search)}%` : null;
    const invoicedAt = dateRange(query.from, query.to);
    const { total, capped, invoices, nextCursor } = await this.orders.creditableInvoices(companyId, pattern, query, { customerId: query.customerId, ...invoicedAt });
    const items = await this.invoiceRows(companyId, invoices, false);
    // The cursor path counts nothing (AGENT.md §3.3)
    const pagination = total === null ? { limit: query.limit, totalItems: null } : boundedMeta(query, { total, capped: capped ?? false });
    return { items, pagination, nextCursor };
  }

  /**
   * GET /receivables/credit-notes/invoices/:orderId (0.2.0 A8): one invoice that can take a note, with what is left on each of its lines,
   * as a row of the list. 404 ORDER_NOT_FOUND for an unknown order or another book's; 409 as a note on it would be (not invoiced, not
   * delivered).
   */
  async invoice(companyId: string, orderId: string) {
    const [row] = await this.invoiceRows(companyId, [await this.creditable(companyId, orderId)]);
    return row;
  }

  /**
   * The rows of some invoices: what earlier notes, cash receipts and the bill leave on each, read for those invoices only. `withLines`:
   * each line with what is left on it (one invoice's answer); a list row has lineCount alone (0.2.0 A8).
   */
  private async invoiceRows(companyId: string, invoices: CreditableInvoice[], withLines = true) {
    if (invoices.length === 0) return [];
    const orderIds = invoices.map((i) => i.orderId);
    const [notes, receipts, bills, customers] = await Promise.all([
      this.prisma.creditNote.findMany({
        where: { companyId, orderId: { in: orderIds }, status: { in: LIVE } },
        select: { orderId: true, total: true, refundCash: true, lines: { select: { orderItemId: true, qty: true, taxableAmount: true } } },
        take: MAX_ROWS,
      }),
      this.prisma.receipt.findMany({
        where: { companyId, orderId: { in: orderIds } },
        select: { orderId: true, components: { where: { mode: TenderMode.CASH }, select: { amount: true } } },
        take: MAX_ROWS,
      }),
      this.prisma.customerBill.groupBy({ by: ['orderId'], where: { companyId, orderId: { in: orderIds } }, _sum: { pending: true } }),
      this.prisma.customer.findMany({
        where: { companyId, id: { in: [...new Set(invoices.map((i) => i.customerId))] } },
        select: { id: true, name: true, gstin: true, sisterCompany: true },
        take: MAX_ROWS,
      }),
    ]);
    const customerOf = new Map(customers.map((c) => [c.id, c]));
    return invoices.map((o) => {
      const earlier = this.earlierFrom(notes.filter((n) => n.orderId === o.orderId));
      const cash = receipts.filter((r) => r.orderId === o.orderId).reduce((acc, r) => r.components.reduce((a, c) => a.plus(c.amount), acc), ZERO);
      return {
        id: o.orderId,
        invoiceNo: o.invoiceNo,
        orderNo: o.orderNo,
        invoicedAt: o.invoicedAt?.toISOString() ?? null,
        grandTotal: toNumber(o.grandTotal),
        roomLeft: toNumber(o.grandTotal.minus(earlier.total)),
        customer: customerOf.get(o.customerId) ?? { id: o.customerId, name: o.customerName, gstin: null, sisterCompany: null },
        isCashSale: o.creditAmount.lte(0) && cash.gt(0),
        refundable: toNumber(refundableCash(o, cash, earlier.refunds)),
        openOnBill: toNumber(bills.find((b) => b.orderId === o.orderId)?._sum.pending),
        discountAmount: toNumber(o.discountAmount),
        // How many lines the invoice has (0.2.0 A8): the picker shows it; the lines are on GET .../invoices/:orderId
        lineCount: o.lines.length,
        ...(withLines && {
          lines: o.lines.map((l) => {
            const before = earlier.byLine.get(l.lineId) ?? NOTHING_TAKEN;
            return {
              id: l.lineId,
              itemId: l.itemId,
              name: l.itemName,
              uom: l.uom,
              qty: Number(l.qty),
              rate: priceNumber(l.unitPrice),
              gstRate: toNumber(l.gstRate),
              taxable: toNumber(l.taxableAmount),
              qtyLeft: Number(l.qty.minus(before.qty)),
              valueLeft: toNumber(l.taxableAmount.minus(before.value)),
            };
          }),
        }),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  /** POST /receivables/credit-notes: issued at once up to the limit, otherwise waiting for the supervisor with no number. */
  async raise(user: RequestUser, companyId: string, dto: RaiseCreditNoteDto) {
    // Billing's own act, as the demo's role check: the supervisor's wildcard does not stand in for it, or one person could
    // raise and auto-issue a note up to the limit with no second person. The supervisor approves; nobody approves their own.
    if (!(user.permissions ?? []).includes(PERMISSIONS.CREDIT_NOTE_RAISE)) {
      throw new ForbiddenException({ error: ERROR_CODES.BILLING_ONLY, message: 'Only billing raises credit notes.' });
    }
    const find = async (client: Tx = this.prisma) => {
      const row = await client.creditNote.findUnique({
        where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } },
        include: { lines: { orderBy: { lineNo: 'asc' } } },
      });
      if (!row) return null;
      // The same key returns the note only for the same request: same raiser, and the same kind, invoice, reason and lines
      if (row.createdBy !== user.id || !sameRaiseRequest(dto, row)) {
        throw new ConflictException({ error: ERROR_CODES.REQUEST_KEY_REUSED, message: 'This sourceRequestId was already used for a different request.' });
      }
      return row;
    };
    const repeat = await find();
    if (repeat) return this.get(companyId, repeat.id);

    assertReasonNote(dto);
    // Reads before the transaction: they reach other databases
    const prepared = await this.prepare(companyId, dto);
    const numberedBy = await this.cnNumbering(companyId);
    try {
      const id = await this.prisma.$transaction(async (tx) => {
        if (prepared.order) await this.lockOrder(tx, prepared.order.orderId);
        const raced = await find(tx);
        if (raced) return raced.id;
        const built = await this.build(tx, companyId, dto, prepared);
        const created = await tx.creditNote.create({
          data: {
            companyId,
            kind: built.kind,
            status: CreditNoteStatus.AWAITING_APPROVAL,
            customerId: built.customerId,
            customerSnapshot: await customerSnapshot(tx, built.customerId),
            settingsVersion: prepared.settings.settingsVersion,
            orderId: built.order?.orderId ?? null,
            orderNo: built.order?.orderNo ?? null,
            invoiceNo: built.order?.invoiceNo ?? null,
            invoiceDate: built.invoiceDate,
            reason: dto.reason,
            note: dto.note?.trim() || null,
            isInterState: built.isInterState,
            placeOfSupply: built.placeOfSupply,
            subtotal: built.totals.subtotal,
            cgstAmount: built.totals.cgstAmount,
            sgstAmount: built.totals.sgstAmount,
            igstAmount: built.totals.igstAmount,
            discountAmount: built.totals.discountAmount,
            roundOff: built.totals.roundOff,
            total: built.totals.grandTotal,
            refundCash: built.refundCash,
            approvalReasons: built.approvalReasons,
            hasGoods: built.hasGoods,
            sourceRequestId: dto.sourceRequestId,
            createdBy: user.id,
            // Its financial year (0.2.0 step 5-2) until it is issued, when issue() moves it to the issue's: it has no number before
            fy: financialYearOf(new Date()),
            lines: { create: built.lines.map((l) => this.lineRow(l)) },
          },
          include: { lines: { orderBy: { lineNo: 'asc' } } },
        });
        if (built.approvalReasons.length > 0) {
          await this.audit(
            tx,
            created,
            user,
            CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_RAISED,
            `${formatInr(created.total)} credit note for ${prepared.customer.name}${created.orderId || created.invoiceNo ? ` against ${invoiceText(created.invoiceNo)}` : ''} waits for the supervisor: ${built.approvalReasons.join('; ')}`,
          );
          await this.announceRaised(tx, created, prepared.customer);
        } else {
          await this.issue(tx, created, prepared.customer, user, undefined, numberedBy);
        }
        return created.id;
      }, BOOK_TX_OPTIONS);
      return await this.get(companyId, id);
    } catch (err) {
      if (isUniqueOn(err, 'sourceRequestId')) {
        const winner = await find();
        if (winner) return this.get(companyId, winner.id);
      }
      throw err;
    }
  }

  /**
   * POST /receivables/credit-notes/:id/approve: issues it. Office cash short is 409 OFFICE_CASH_SHORT, the transaction rolls back
   * with the number, and the note keeps waiting. A person cannot approve their own note.
   */
  async approve(user: RequestUser, companyId: string, id: string, dto: ApproveCreditNoteDto) {
    const note = await this.findNote(this.prisma, companyId, id);
    if (note.decisionRequestId === dto.sourceRequestId && note.status !== CreditNoteStatus.REJECTED) return this.get(companyId, id);
    this.assertWaiting(note);
    this.assertNotOwn(note, user, 'approve');
    const customer = await this.customerOf(this.prisma, note);
    const decisionNote = dto.note || null;
    const numberedBy = await this.cnNumbering(companyId);
    await this.prisma.$transaction(async (tx) => {
      if (note.orderId) await this.lockOrder(tx, note.orderId);
      const claimed = await tx.creditNote.updateMany({
        where: { id, companyId, status: CreditNoteStatus.AWAITING_APPROVAL },
        data: { decidedBy: user.id, decidedAt: new Date(), decisionNote, decisionRequestId: dto.sourceRequestId },
      });
      if (claimed.count !== 1) throw this.notWaiting();
      const fresh = await tx.creditNote.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { lineNo: 'asc' } } } });
      const issued = await this.issue(tx, fresh, customer, user, undefined, numberedBy);
      const reasons = Array.isArray(fresh.approvalReasons) ? fresh.approvalReasons.join('; ') : '';
      await this.audit(tx, fresh, user, CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_APPROVED, `${creditNoteText(issued.cnNo)} approved by ${user.name?.split(' (')[0] || user.id} (${reasons})${decisionNote ? `: ${decisionNote}` : ''}`, { cnNo: issued.cnNo });
    }, BOOK_TX_OPTIONS);
    return this.get(companyId, id);
  }

  /** POST /receivables/credit-notes/:id/reject: needs a note. No number, no credit, no stock, and its quantity is free again. */
  async reject(user: RequestUser, companyId: string, id: string, dto: RejectCreditNoteDto) {
    const note = await this.findNote(this.prisma, companyId, id);
    if (note.status === CreditNoteStatus.REJECTED && note.decisionRequestId === dto.sourceRequestId) return this.get(companyId, id);
    this.assertWaiting(note);
    this.assertNotOwn(note, user, 'reject');
    const customer = await this.customerOf(this.prisma, note);
    await this.prisma.$transaction(async (tx) => {
      const decided = await tx.creditNote.updateMany({
        where: { id, companyId, status: CreditNoteStatus.AWAITING_APPROVAL },
        data: { status: CreditNoteStatus.REJECTED, decidedBy: user.id, decidedAt: new Date(), decisionNote: dto.note, decisionRequestId: dto.sourceRequestId },
      });
      if (decided.count !== 1) throw this.notWaiting();
      await this.audit(tx, note, user, CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_REJECTED, `${formatInr(note.total)} credit note for ${customer.name} rejected: ${dto.note}`);
    });
    return this.get(companyId, id);
  }

  /**
   * POST /receivables/credit-notes/:id/set-off: credit on account against open bills. The outstanding does not change a second time.
   *
   * 0.2.0 piece 13a (D2-49 amended): a note that may be in Tally (waiting, in Tally, or not readable) is not changed here: the set-off
   * is recorded as an ALTER request, its bills and amounts held in credit_note_requested_allocations (the bills untouched), which
   * v_tally_credit_note_allocations and the view's key show to tally-sync. Tally's confirmed Alter applies them (applyTallyOutcome).
   */
  async setOff(user: RequestUser, companyId: string, id: string, dto: SetOffCreditDto) {
    const first = await this.findNote(this.prisma, companyId, id);
    const what = first.cnNo ?? 'This credit note';
    if (await this.isRepeatSetOff(this.prisma, id, dto.sourceRequestId)) return this.get(companyId, id);
    this.assertChangeable(first);
    const state = await tallyStateOf(this.tally, companyId, TALLY_KINDS.CREDIT_NOTE, id, first.origin === RecordOrigin.TALLY);
    const atOnce = appliesAtOnce(state);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM credit_notes WHERE id = ${id}::uuid FOR UPDATE`;
      const note = await this.findNote(tx, companyId, id);
      if (await this.isRepeatSetOff(tx, id, dto.sourceRequestId)) return;
      this.assertChangeable(note);
      if (note.status !== CreditNoteStatus.ISSUED || note.onAccount.lte(0)) {
        throw new ConflictException({ error: ERROR_CODES.NO_CREDIT, message: 'This credit note has no credit left on account.' });
      }
      const amount = dto.amount !== undefined ? dec(dto.amount) : note.onAccount;
      if (amount.lte(0) || amount.gt(note.onAccount.plus(EPS))) {
        throw new BadRequestException({ error: ERROR_CODES.OVER_SET_OFF, message: `Set off up to the ${formatInr(note.onAccount)} left on ${creditNoteText(note.cnNo)}.` });
      }
      const only = dto.billIds?.length ? Prisma.sql`AND id = ANY(${dto.billIds}::uuid[])` : Prisma.empty;
      // Waiting for Tally: the bills are chosen as the set-off would take them, and left as they are
      const taken = await this.reduceBills(tx, note, only, Prisma.Decimal.min(amount, note.onAccount), !atOnce);
      if (taken.length === 0) {
        throw new ConflictException({ error: ERROR_CODES.NO_OPEN_BILLS, message: dto.billIds?.length ? 'The selected bills are not open any more.' : 'This customer has no open bills.' });
      }
      const used = taken.reduce((acc, a) => acc.plus(a.amount), ZERO);
      const against = taken.map((a) => `${billText(a.ref)} ${formatInr(a.amount)}`).join(', ');
      if (!atOnce) {
        const marked = await tx.creditNote.updateMany({
          where: { id, companyId, status: CreditNoteStatus.ISSUED, ...OPEN_FOR_CHANGE },
          data: requestData(TALLY_REQUEST.ALTER, user.id, `Set off ${formatInr(used)} against ${against}`),
        });
        if (marked.count !== 1) throw requestOpen(what, TALLY_REQUEST.ALTER);
        await tx.creditNoteRequestedAllocation.createMany({
          data: taken.map((a) => ({ creditNoteId: id, billId: a.billId, ref: a.ref, amount: a.amount, requestId: dto.sourceRequestId, createdBy: user.id })),
        });
        await this.audit(
          tx,
          note,
          user,
          CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_ALTER_REQUESTED,
          `${creditNoteText(note.cnNo)}: set-off of ${formatInr(used)} against ${against} requested; it waits for Tally to alter the note (no bill changes until then)`,
          { cnNo: note.cnNo },
        );
        return;
      }
      await tx.creditNoteAllocation.createMany({
        data: taken.map((a) => ({ creditNoteId: id, billId: a.billId, ref: a.ref, amount: a.amount, source: CreditAllocationSource.SET_OFF, requestId: dto.sourceRequestId, createdBy: user.id })),
      });
      const left = note.onAccount.minus(used);
      await tx.creditNote.update({ where: { id }, data: { onAccount: left } });
      await this.audit(tx, note, user, CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_SET_OFF, `${creditNoteText(note.cnNo)}: ${formatInr(used)} of credit set against ${against}; ${formatInr(left)} left on account`, { cnNo: note.cnNo });
    });
    return this.get(companyId, id);
  }

  /** The same set-off sent again: applied (its SET_OFF rows), or still waiting for Tally (its requested rows). */
  private async isRepeatSetOff(client: Tx, id: string, requestId: string) {
    const [applied, requested] = await Promise.all([
      client.creditNoteAllocation.findFirst({ where: { creditNoteId: id, requestId }, select: { id: true } }),
      client.creditNoteRequestedAllocation.findFirst({ where: { creditNoteId: id, requestId }, select: { id: true } }),
    ]);
    return !!(applied || requested);
  }

  /** F-c: a reversed note, or one whose cancel was confirmed or sent, is never changed again; one request at a time. */
  private assertChangeable(note: CreditNote) {
    const what = note.cnNo ?? 'This credit note';
    if (note.status === CreditNoteStatus.REVERSED || note.tallyCancelFinal) throw cancelFinal(what);
    if (note.tallyRequest) throw requestOpen(what, note.tallyRequest);
  }

  /**
   * POST /receivables/credit-notes/:id/reverse (added to the demo): an opposite entry for each thing the note did. The number stays
   * and nothing is deleted. Goods first, over sync HTTP, because stock that cannot come back must refuse with 409 before any money
   * moves. That call is idempotent on the note, so if the transaction below fails the supervisor sends the same request again.
   * A note's IRN is compliance's to cancel, on the event.
   *
   * 0.2.0 piece 13a: refused (409) while anything is set against the note (F-d: a set-off or a cash refund, SET_AGAINST), while its
   * e-Invoice is live or still being registered (IRN_ACTIVE: cancel the IRN first, within 24 hours of its acknowledgement), and once
   * reversed or its cancel confirmed or sent (CANCEL_FINAL). A note that may be in Tally is not reversed here: the Cancel is recorded
   * as requested and Tally's confirmed outcome reverses it (applyTallyOutcome), the goods then through inventory on the event.
   */
  async reverse(user: RequestUser, token: string, companyId: string, id: string, dto: ReverseCreditNoteDto) {
    const note = await this.findNote(this.prisma, companyId, id);
    if (note.reversalRequestId === dto.sourceRequestId) return this.get(companyId, id);
    this.assertChangeable(note);
    if (note.status !== CreditNoteStatus.ISSUED) {
      throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: 'Only an issued credit note can be reversed.' });
    }
    const customer = await this.customerOf(this.prisma, note);
    await this.assertNothingSetAgainst(this.prisma, note);
    await this.assertIrnNotLive(note, customer);
    await this.assertRestorable(this.prisma, note);

    const state = await tallyStateOf(this.tally, companyId, TALLY_KINDS.CREDIT_NOTE, id, note.origin === RecordOrigin.TALLY);
    if (!appliesAtOnce(state)) {
      await this.prisma.$transaction(async (tx) => {
        const marked = await tx.creditNote.updateMany({
          where: { id, companyId, status: CreditNoteStatus.ISSUED, ...OPEN_FOR_CHANGE },
          data: { ...requestData(TALLY_REQUEST.CANCEL, user.id, dto.reason), reversalRequestId: dto.sourceRequestId },
        });
        if (marked.count !== 1) {
          const now = await this.findNote(tx, companyId, id);
          if (now.reversalRequestId === dto.sourceRequestId) return;
          this.assertChangeable(now);
          throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: 'Only an issued credit note can be reversed.' });
        }
        await this.audit(
          tx,
          note,
          user,
          CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_CANCEL_REQUESTED,
          `${creditNoteText(note.cnNo)}: reversal requested, it waits for Tally to cancel the note (nothing changes until then): ${dto.reason}`,
          { cnNo: note.cnNo },
        );
      });
      return this.get(companyId, id);
    }

    if (note.hasGoods) {
      await this.inventoryClient.reverseReturn(token, companyId, id, { cnNo: note.cnNo, customerId: note.customerId, customerName: customer.name, reason: dto.reason });
    }

    await this.prisma.$transaction(async (tx) => {
      const applied = await this.applyReverse(tx, note, customer, { actorId: user.id, reason: dto.reason, requestKey: dto.sourceRequestId, guard: OPEN_FOR_CHANGE, extra: {}, stockPending: false });
      if (!applied) throw cancelFinal(note.cnNo ?? 'This credit note');
      await this.audit(tx, note, user, CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_REVERSED, `${creditNoteText(note.cnNo)} reversed: ${dto.reason}; ${applied}`, { cnNo: note.cnNo });
    }, BOOK_TX_OPTIONS);
    return this.get(companyId, id);
  }

  /**
   * The reversal itself, in the caller's transaction: the note marked REVERSED (guarded, so of two only one goes on), the bills it
   * took from given back, the refund back in office cash or the outstanding up again, and credit_note_reversed for compliance (the
   * IRN) and inventory (the goods, when `stockPending`: Tally confirmed it, so no sync call was made). The words of what moved, or
   * null when the guard found the note already changed.
   */
  private async applyReverse(
    tx: Tx,
    note: CreditNote,
    customer: Customer,
    o: { actorId: string; reason: string; requestKey: string; guard: Prisma.CreditNoteWhereInput; extra: Prisma.CreditNoteUpdateManyMutationInput; stockPending: boolean },
  ): Promise<string | null> {
    const { id, companyId } = note;
    if (note.orderId) await this.lockOrder(tx, note.orderId);
    const at = new Date();
    const claimed = await tx.creditNote.updateMany({
      where: { id, companyId, status: CreditNoteStatus.ISSUED, ...o.guard },
      data: { status: CreditNoteStatus.REVERSED, onAccount: 0, reversedBy: o.actorId, reversedAt: at, reversalReason: o.reason, reversalRequestId: o.requestKey, ...o.extra },
    });
    if (claimed.count !== 1) return null;

    await this.restoreBills(tx, note, o.actorId);
    let settled: string;
    if (note.refundCash) {
      const paid = await tx.officeCashEntry.findFirst({ where: { companyId, creditNoteId: id, kind: OfficeCashKind.CREDIT_NOTE_REFUND, reversesEntryId: null }, orderBy: { seq: 'asc' }, select: { id: true } });
      const { balance } = await this.book.receive(tx, {
        companyId,
        kind: OfficeCashKind.CREDIT_NOTE_REFUND,
        ref: note.cnNo,
        amount: note.cashRefunded,
        narration: `Reversal of the refund to ${customer.name}: ${o.reason}`,
        actorId: o.actorId,
        creditNoteId: id,
        reversesEntryId: paid?.id,
      });
      settled = `${formatInr(note.cashRefunded)} back in office cash (now ${formatInr(balance)}); outstanding unchanged`;
    } else {
      const after = await tx.customer.update({ where: { id: note.customerId }, data: { currentOutstanding: { increment: note.total } } });
      settled = `outstanding now ${formatInr(after.currentOutstanding)}`;
    }
    await this.outbox.add(tx, {
      topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
      key: id,
      headers: { eventType: KAFKA_EVENTS.CREDIT_NOTE_REVERSED },
      value: {
        eventType: KAFKA_EVENTS.CREDIT_NOTE_REVERSED,
        creditNoteId: id,
        cnNo: note.cnNo,
        companyId,
        customerId: note.customerId,
        orderId: note.orderId,
        total: toNumber(note.total),
        reason: o.reason,
        actorId: o.actorId,
        reversedAt: at.toISOString(),
        timestamp: at.toISOString(),
        // 0.2.0 piece 13a: true when the goods of the note were not taken back yet (a reversal Tally confirmed): inventory reverses the
        // return on this event. False when the route did it over sync HTTP first, or the note has no goods
        stockPending: o.stockPending && note.hasGoods,
        customerName: customer.name,
      },
    });
    return settled;
  }

  /** F-d: a set-off or a cash refund against the note refuses its reverse (409 SET_AGAINST). */
  private async assertNothingSetAgainst(client: Tx, note: CreditNote) {
    const setOff = await client.creditNoteAllocation.findFirst({ where: { creditNoteId: note.id, source: CreditAllocationSource.SET_OFF }, select: { ref: true } });
    const refunded = note.refundCash && note.cashRefunded.gt(0);
    if (!setOff && !refunded) return;
    throw new ConflictException({
      error: ERROR_CODES.SET_AGAINST,
      message: `${creditNoteText(note.cnNo)} cannot be reversed: ${setOff ? `its credit was set against bill ${setOff.ref ?? 'without a number'}` : `${formatInr(note.cashRefunded)} of it was refunded in cash`}.`,
      details: { setOff: !!setOff, cashRefunded: toNumber(note.cashRefunded) },
    });
  }

  /**
   * A note is reversed only once its e-Invoice is not live (0.2.0 piece 13a): its IRN cancelled first (compliance's e-Invoice cancel,
   * within 24 hours of the acknowledgement), or never registered for good (DEAD_LETTER), or none due. A generated IRN, one still being
   * registered, or a document compliance has not made yet for a note that is due one, refuses with 409 IRN_ACTIVE. A note brought in
   * from Tally has no IRN here. Compliance not readable: 503 (never a guess).
   */
  private async assertIrnNotLive(note: CreditNote, customer: Customer) {
    if (note.origin === RecordOrigin.TALLY || !isWithReference(note.kind)) return;
    const document = await this.settings.creditNoteDocument(note.id);
    const status = document?.status ?? (customer.gstin ? 'PENDING' : 'NOT_APPLICABLE');
    if (status !== 'GENERATED' && status !== 'PENDING' && status !== 'PENDING_RETRY') return;
    throw new ConflictException({
      error: ERROR_CODES.IRN_ACTIVE,
      message:
        status === 'GENERATED'
          ? `${creditNoteText(note.cnNo)} has a live e-Invoice (IRN). Cancel the e-Invoice first, within 24 hours of its acknowledgement; after that the note stands at the IRP and cannot be reversed here.`
          : `${creditNoteText(note.cnNo)}'s e-Invoice is still being registered. Wait until it is generated (then cancel it) or refused for good, then reverse the note.`,
      details: { einvoiceStatus: status, documentId: document?.documentId ?? null },
    });
  }

  /**
   * POST /receivables/credit-notes/:id/tally-request/withdraw (0.2.0 piece 13a): takes back a reversal or set-off that waits for
   * Tally, while its cancel was not handed to Tally (409 TALLY_REQUEST_SENT; 503 when tally-sync cannot be read). A set-off's held
   * bills are dropped: the view goes back, so tally-sync drops what it had not sent.
   */
  async withdrawRequest(user: RequestUser, companyId: string, id: string, dto: WithdrawTallyRequestDto) {
    const note = await this.findNote(this.prisma, companyId, id);
    const what = note.cnNo ?? 'This credit note';
    if (!note.tallyRequest || note.status === CreditNoteStatus.REVERSED) throw noRequest(what);
    const needed = note.tallyRequest === TALLY_REQUEST.ALTER ? PERMISSIONS.CREDIT_NOTE_SET_OFF : PERMISSIONS.CREDIT_NOTE_REVERSE;
    if (!holdsPermission(user, needed)) {
      throw new ForbiddenException({ error: 'AUTH_INSUFFICIENT_PERMISSIONS', message: `Withdrawing this request needs ${needed}, the permission that asked for it.` });
    }
    await assertWithdrawable(this.tally, companyId, TALLY_KINDS.CREDIT_NOTE, id, what);
    await this.prisma.$transaction(async (tx) => {
      const cleared = await tx.creditNote.updateMany({
        where: { id, companyId, status: { not: CreditNoteStatus.REVERSED }, tallyRequest: note.tallyRequest },
        data: { tallyRequest: null, ...(note.tallyRequest === TALLY_REQUEST.CANCEL ? { reversalRequestId: null } : {}) },
      });
      if (cleared.count !== 1) throw noRequest(what);
      await tx.creditNoteRequestedAllocation.deleteMany({ where: { creditNoteId: id } });
      await this.audit(
        tx,
        note,
        user,
        CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_TALLY_REQUEST_WITHDRAWN,
        `${what}: the ${note.tallyRequest === TALLY_REQUEST.ALTER ? 'set-off' : 'reversal'} waiting for Tally was withdrawn; the note stands as it was${dto.note ? `: ${dto.note}` : ''}`,
        { cnNo: note.cnNo },
      );
    });
    return this.get(companyId, id);
  }

  /**
   * tally-sync's outcome for a note (tally-sync-events, contract 1b), in one transaction and once per event:
   *  - cancelled: reversed as the route would have, the goods through inventory on credit_note_reversed (stockPending), the request
   *    closed and tallyCancelFinal set. Applied even with no open request: the ERP follows Tally.
   *  - altered, with a set-off waiting: the held bills taken off for real (each must still hold its amount), as SET_OFF rows, and the
   *    credit on account reduced. No set-off waiting: ignored.
   *  - refused: the request closed with the reason, a set-off's held bills dropped; the note stands. cancelSent sets
   *    tallyCancelFinal (F-c). No open request: ignored.
   * A failure (a bill that no longer holds what Tally set against it) throws: the consumer parks the event with an alert.
   */
  async applyTallyOutcome(event: TallyOutcomeEvent) {
    const first = await this.prisma.creditNote.findFirst({ where: { id: event.docId, companyId: event.companyId } });
    if (!first || first.tallyOutcomeEventId === event.eventId) return;
    const what = first.cnNo ?? 'Credit note';
    const refs = { cnNo: first.cnNo, jobId: event.jobId ?? null };

    if (isRefused(event)) {
      if (!first.tallyRequest || first.status === CreditNoteStatus.REVERSED) return;
      await this.prisma.$transaction(async (tx) => {
        const reason = refusalText(event);
        const closed = await tx.creditNote.updateMany({
          where: { id: first.id, tallyRequest: first.tallyRequest, status: { not: CreditNoteStatus.REVERSED }, ...notYetApplied(event.eventId) },
          data: {
            tallyRequest: null,
            tallyRefusal: reason,
            tallyRefusedAt: new Date(),
            tallyOutcomeEventId: event.eventId,
            ...(first.tallyRequest === TALLY_REQUEST.CANCEL ? { reversalRequestId: null } : {}),
            ...(event.cancelSent ? { tallyCancelFinal: true } : {}),
          },
        });
        if (closed.count !== 1) return;
        await tx.creditNoteRequestedAllocation.deleteMany({ where: { creditNoteId: first.id } });
        await this.audit(
          tx,
          first,
          TALLY_ACTOR,
          CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_TALLY_REFUSED,
          `${what}: Tally did not ${first.tallyRequest === TALLY_REQUEST.ALTER ? 'take the set-off, so no bill changed' : 'cancel it, so the note stands'}: ${reason}${event.cancelSent ? '. The cancel had reached Tally: it cannot be asked again here' : ''}`,
          refs,
        );
      });
      return;
    }

    if (isAltered(event)) {
      if (first.tallyRequest !== TALLY_REQUEST.ALTER) return;
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM credit_notes WHERE id = ${first.id}::uuid FOR UPDATE`;
        const note = await this.findNote(tx, event.companyId, first.id);
        if (note.tallyRequest !== TALLY_REQUEST.ALTER || note.tallyOutcomeEventId === event.eventId) return;
        const held = await tx.creditNoteRequestedAllocation.findMany({ where: { creditNoteId: note.id }, orderBy: { billId: 'asc' }, take: MAX_ROWS });
        const used = held.reduce((acc, a) => acc.plus(a.amount), ZERO);
        if (held.length > 0) {
          await tx.$queryRaw`SELECT id FROM customer_bills WHERE id = ANY(${held.map((a) => a.billId)}::uuid[]) ORDER BY id FOR UPDATE`;
          for (const a of held) {
            const taken = await tx.customerBill.updateMany({ where: { id: a.billId, pending: { gte: a.amount } }, data: { pending: { decrement: a.amount } } });
            if (taken.count !== 1) {
              throw new Error(`${what}: Tally confirmed the set-off of ${formatInr(a.amount)} against bill ${a.ref ?? a.billId}, which no longer holds it. Settle the bill, then replay this event.`);
            }
          }
          await tx.creditNoteAllocation.createMany({
            data: held.map((a) => ({ creditNoteId: note.id, billId: a.billId, ref: a.ref, amount: a.amount, source: CreditAllocationSource.SET_OFF, requestId: a.requestId, createdBy: a.createdBy })),
          });
          await tx.creditNoteRequestedAllocation.deleteMany({ where: { creditNoteId: note.id } });
        }
        if (used.gt(note.onAccount.plus(EPS))) throw new Error(`${what}: Tally confirmed a set-off of ${formatInr(used)}, more than the ${formatInr(note.onAccount)} left on account.`);
        const left = note.onAccount.minus(used);
        await tx.creditNote.update({ where: { id: note.id }, data: { onAccount: left, tallyRequest: null, tallyOutcomeEventId: event.eventId } });
        await this.audit(
          tx,
          note,
          TALLY_ACTOR,
          CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_ALTER_CONFIRMED,
          `${what}: Tally confirmed the set-off: ${formatInr(used)} of credit set against ${held.map((a) => `${billText(a.ref)} ${formatInr(a.amount)}`).join(', ')}; ${formatInr(left)} left on account`,
          refs,
        );
      });
      return;
    }

    if (!isCancelled(event)) return;
    const customer = await this.customerOf(this.prisma, first);
    await this.prisma.$transaction(async (tx) => {
      const closeOnly = { tallyRequest: null, tallyCancelFinal: true, tallyOutcomeEventId: event.eventId };
      if (first.status !== CreditNoteStatus.ISSUED) {
        // Reversed here already, or never issued: only the request is closed
        await tx.creditNote.updateMany({ where: { id: first.id, ...notYetApplied(event.eventId) }, data: closeOnly });
        return;
      }
      // A set-off still held when Tally cancelled the note goes with it
      await tx.creditNoteRequestedAllocation.deleteMany({ where: { creditNoteId: first.id } });
      const requested = first.tallyRequest === TALLY_REQUEST.CANCEL;
      const actorId = requested ? (first.tallyRequestedBy ?? TALLY_ACTOR.id) : TALLY_ACTOR.id;
      const reason = requested ? (first.tallyRequestReason ?? 'Reversal requested') : `Cancelled in Tally${event.reason ? `: ${event.reason}` : ''}`;
      const settled = await this.applyReverse(tx, first, customer, {
        actorId,
        reason,
        requestKey: first.reversalRequestId ?? `tally:${event.eventId}`.slice(0, 64),
        guard: notYetApplied(event.eventId),
        extra: closeOnly,
        stockPending: true,
      });
      if (settled === null) return;
      await this.audit(
        tx,
        first,
        TALLY_ACTOR,
        CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_CANCEL_CONFIRMED,
        `${what} reversed: ${event.withdrawn ? 'it never reached Tally and its entry was withdrawn' : 'Tally confirmed the cancel'}: ${reason}; ${settled}${first.hasGoods ? '; the goods go back through the godown' : ''}`,
        refs,
      );
    }, BOOK_TX_OPTIONS);
  }

  // ---------------------------------------------------------------------------
  // Stage 3: bring-in from Tally (tally-bring-in-contract.md; demo tally/bringIn.ts bringInCreditNote, creditNotes.ts
  // issueCreditNoteFromTally)
  // ---------------------------------------------------------------------------

  /**
   * POST /receivables/credit-notes/tally-bring-in: a credit note entered only in Tally. Issued at once with Tally's number (refused
   * if the number is used), no approval and no IRN (credit_note_issued carries fromTally: true). Against an invoice it is a goods
   * return of the invoice's lines matched by item; with no invoice it is on account. The same caps and checks as a normal note,
   * then the ERP's total must equal Tally's. Goods wait for the godown's inspection as usual. The CN series continues after it.
   */
  async bringInFromTally(user: RequestUser, companyId: string, dto: TallyCreditNoteDto): Promise<BringInResult> {
    const at = voucherInstant(dto.tallyOrigin.voucherDate);
    // On this company's CN series the note holds the series' own spelling (ctl/cn-0281/26-27 is CTL/CN-281/26-27), so one exact,
    // indexed check finds the number however Tally spelt it; Tally's text stays in tallyVoucherNo. Another format is kept as given
    const given = dto.cnNo.trim();
    const series = onCreditNoteSeries(companyId, given);
    const cnNo = series ? creditNoteNoText(companyId, series.value, series.fy ?? documentNumberYear(at)) : given;
    const find = async () => {
      const row = await this.prisma.creditNote.findUnique({
        where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } },
        select: { id: true, cnNo: true, customerId: true, tallyMasterId: true },
      });
      return row && assertSameBringIn(row.customerId === dto.customerId && row.cnNo === cnNo && row.tallyMasterId === dto.tallyOrigin.masterId, row);
    };

    return runBringIn(
      dto.dryRun,
      find,
      async (endIfDry) => {
        const numberUsed = () =>
          bringInRefused(ERROR_CODES.CREDIT_NOTE_NUMBER_USED, `The app already has credit note ${cnNo}. Two documents cannot share a number: settle it in Tally, or resolve this with a note.`, { cnNo });
        // Used in the note's own financial year (issued on Tally's date, so its fy is that date's): the same number in another year is
        // another note (0.2.0 step 5-2), on the unique key (companyId, cnNo, fy), exact
        if (await this.prisma.creditNote.findFirst({ where: { companyId, cnNo, fy: financialYearOf(at), tallyGone: null }, select: { id: true } })) throw numberUsed();
        // A tax document: the return and the IRP refuse a number over 16 characters (Rule 46(b)), so the app never holds one
        if (cnNo.length > DOC_NO_MAX_LENGTH) {
          throw bringInRefused(
            ERROR_CODES.DOC_NO_TOO_LONG,
            `Tally's credit note number ${cnNo} is longer than the ${DOC_NO_MAX_LENGTH} characters a tax document number may have. Correct it in Tally first.`,
            { cnNo, max: DOC_NO_MAX_LENGTH },
          );
        }
        const customer = await this.prisma.customer.findFirst({ where: { id: dto.customerId, companyId } });
        if (!customer) {
          throw bringInRefused(ERROR_CODES.CUSTOMER_NOT_FOUND, `Customer ${dto.customerId} is not in the app. Add the customer first, or resolve this with a note: nothing was created.`);
        }
        const body = await this.tallyNoteBody(companyId, customer, dto);
        // Reads before the transaction: they reach other databases
        const prepared = await this.prepare(companyId, body);
        try {
          return await this.prisma.$transaction(async (tx) => {
            if (prepared.order) await this.lockOrder(tx, prepared.order.orderId);
            const built = await this.build(tx, companyId, body, prepared);
            if (built.totals.grandTotal.minus(dto.tallyTotal).abs().gt(EPS)) {
              throw bringInRefused(
                ERROR_CODES.TALLY_TOTAL_DIFFERS,
                `The app's arithmetic gives ${formatInr(built.totals.grandTotal)} for this note, Tally says ${formatInr(dto.tallyTotal)}. Correct it in Tally first.`,
                { appTotal: toNumber(built.totals.grandTotal), tallyTotal: dto.tallyTotal },
              );
            }
            const created = await tx.creditNote.create({
              data: {
                companyId,
                kind: built.kind,
                status: CreditNoteStatus.AWAITING_APPROVAL,
                customerId: built.customerId,
                customerSnapshot: await customerSnapshot(tx, built.customerId),
                settingsVersion: prepared.settings.settingsVersion,
                orderId: built.order?.orderId ?? null,
                orderNo: built.order?.orderNo ?? null,
                invoiceNo: built.order?.invoiceNo ?? null,
                invoiceDate: built.invoiceDate,
                reason: body.reason,
                note: body.note ?? null,
                isInterState: built.isInterState,
                placeOfSupply: built.placeOfSupply,
                subtotal: built.totals.subtotal,
                cgstAmount: built.totals.cgstAmount,
                sgstAmount: built.totals.sgstAmount,
                igstAmount: built.totals.igstAmount,
                discountAmount: built.totals.discountAmount,
                roundOff: built.totals.roundOff,
                total: built.totals.grandTotal,
                refundCash: false,
                // No approval: Tally already issued it
                approvalReasons: [],
                hasGoods: built.hasGoods,
                sourceRequestId: dto.sourceRequestId,
                createdBy: user.id,
                createdAt: at,
                fy: financialYearOf(at), // Issued at once on Tally's date (issue() sets the same)
                ...originColumns(dto, user),
                lines: { create: built.lines.map((l) => this.lineRow(l)) },
              },
              include: { lines: { orderBy: { lineNo: 'asc' } } },
            });
            const issued = await this.issue(tx, created, customer, user, { cnNo, at, voucher: tallyVoucherText(dto) });
            endIfDry();
            return { id: issued.id, cnNo: issued.cnNo, customerId: issued.customerId, tallyMasterId: issued.tallyMasterId };
          }, BOOK_TX_OPTIONS);
        } catch (err) {
          // Two bring-ins of the same number at once: the second finds it taken
          if (isUniqueOn(err, 'cnNo')) throw numberUsed();
          throw err;
        }
      },
      (row) => ({ docId: row.id, docNo: row.cnNo as string }),
    );
  }

  /**
   * What the normal rules take, as the demo builds it: against an invoice, a goods return of the invoice line holding each item
   * (the first, as the demo). With no invoice (0.2.0 D2-52): a financial note in Tally, with no item lines, is a note without
   * reference for Tally's total, no GST; item lines with no invoice are refused (goods and GST must name their invoice). Reason
   * OTHER, "Entered directly in Tally".
   */
  private async tallyNoteBody(companyId: string, customer: Customer, dto: TallyCreditNoteDto): Promise<CreditNotePreviewDto> {
    const common = { reason: CreditNoteReason.OTHER, note: TALLY_BRING_IN.CREDIT_NOTE_NOTE, refundCash: false };
    const invoiceNo = dto.invoiceNo?.trim() || null;
    if (!invoiceNo) {
      if (dto.lines.length > 0) {
        throw bringInRefused(
          ERROR_CODES.GOODS_NEED_INVOICE,
          'This credit note in Tally has item lines but is set against no invoice. The app takes goods and GST back only against their invoice, and a note without reference carries no GST: set it against the invoice in Tally, or make it a financial note, or resolve this with a note.',
        );
      }
      return { ...common, kind: CreditNoteKind.ON_ACCOUNT, customerId: customer.id, amount: dto.tallyTotal };
    }
    if (dto.lines.length === 0) {
      throw bringInRefused(ERROR_CODES.LINE_REQUIRED, `This credit note in Tally is set against ${invoiceNo} but has no item lines. Add the lines in Tally, or resolve this with a note.`, { invoiceNo });
    }
    // The latest invoice of that number on or before the note's own date: the same number may stand in two financial years (5-3b)
    const order = await this.orders.creditableInvoiceByNo(companyId, customer.id, invoiceNo, dto.tallyOrigin.voucherDate);
    if (!order) {
      throw bringInRefused(
        ERROR_CODES.ORDER_NOT_FOUND,
        `Tally sets this note against ${invoiceNo}, but the app has no such invoice for ${customer.name}. The opening bills cannot take a note here: resolve this with a note.`,
        { invoiceNo },
      );
    }
    const missing = dto.lines.filter((l) => !order.lines.some((x) => x.itemId === l.itemId));
    if (missing.length > 0) {
      const facts = await this.inventory.creditItemFacts([missing[0].itemId]);
      const name = facts.get(missing[0].itemId)?.name ?? missing[0].itemId;
      throw bringInRefused(ERROR_CODES.LINE_REQUIRED, `${name} is not on ${order.invoiceNo}.`, { itemId: missing[0].itemId });
    }
    return {
      ...common,
      kind: CreditNoteKind.GOODS_RETURN,
      orderId: order.orderId,
      lines: dto.lines.map((l) => ({ orderItemId: order.lines.find((x) => x.itemId === l.itemId)!.lineId, qty: l.qty })),
    };
  }

  /**
   * Keeps Tally's number and moves the CN series past it (demo followSeries): the next number minted follows it, and the numbering
   * screen can never set the series at or below it. Takes the series row's lock, as minting does, before the bills and the book.
   */
  private async followSeries(tx: Tx, companyId: string, cnNo: string, at: Date): Promise<string> {
    // Only a number on this company's own CN series moves it: Tally's own prefix (D-N7) is kept as issued and never blocks the
    // series (before S1-17 any "-<digits>" moved it, so TCN-90000 sent the app's next note to 90001)
    const series = onCreditNoteSeries(companyId, cnNo);
    if (!series) return cnNo;
    const n = series.value;
    const fy = series.fy ?? documentNumberYear(at);
    const key = `${DOCUMENT_SERIES.CREDIT_NOTE}:${companyId}:${fy}`;
    await tx.$executeRaw`
      INSERT INTO document_sequences (key, "lastValue", "highestIssued", "updatedAt")
      VALUES (${key}, ${n}, ${n}, now())
      ON CONFLICT (key) DO UPDATE
        SET "lastValue" = GREATEST(document_sequences."lastValue", EXCLUDED."lastValue"),
            "highestIssued" = GREATEST(document_sequences."highestIssued", EXCLUDED."highestIssued"),
            "updatedAt" = now()`;
    return cnNo;
  }

  // ---------------------------------------------------------------------------
  // Events from inventory: the godown's sign-off. The credit never changes here.
  // ---------------------------------------------------------------------------

  /** choice.inventory.return_inspected: copies what came back onto the note. Same event twice changes nothing. */
  async handleReturnInspected(event: ReturnInspectedEvent) {
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.creditNote.updateMany({
        where: { id: event.creditNoteId, inspectedAt: null },
        data: { inspectionId: event.inspectionId, inspectedAt: new Date(event.inspectedAt), notReceivedQty: dec(event.notReceivedQty) },
      });
      if (claimed.count !== 1) return;
      for (const line of event.lines) {
        await tx.creditNoteLine.updateMany({
          where: { id: line.creditNoteLineId, creditNoteId: event.creditNoteId },
          data: { goodQty: dec(line.goodQty), damagedQty: dec(line.damagedQty), notReceivedQty: dec(line.notReceivedQty) },
        });
      }
    });
  }

  /** choice.inventory.return_flag_acknowledged: the flag lives in inventory, and the note shows it was dealt with. */
  async handleReturnFlagAcknowledged(event: ReturnFlagAcknowledgedEvent) {
    await this.prisma.creditNote.updateMany({ where: { id: event.creditNoteId, flagAckAt: null }, data: { flagAckAt: new Date(event.acknowledgedAt) } });
  }

  // ---------------------------------------------------------------------------
  // The issue
  // ---------------------------------------------------------------------------

  /**
   * Number, bills, balance, refund, audit and event, all in the caller's transaction. Lock order: order's advisory lock, number,
   * bills, customer, office cash. Credit goes to the invoice's bills oldest first, and the rest on account.
   */
  private async issue(tx: Tx, note: NoteWithLines, customer: Customer, user: RequestUser, tally?: { cnNo: string; at: Date; voucher: string }, numberedBy?: NumberedBy) {
    // A note names its invoice only with that invoice's date (Rule 53(1A), 0.2.0 D2-48): never issued with the number alone
    if ((note.invoiceNo || note.orderId) && !note.invoiceDate) {
      throw new ConflictException({
        error: ERROR_CODES.ORIGINAL_INVOICE_DATE_MISSING,
        message: `This credit note is against ${invoiceText(note.invoiceNo)}, whose date is not held on the note, so it cannot be issued (Rule 53(1A) needs the invoice's date). Reject it and raise it again.`,
        details: { invoiceNo: note.invoiceNo },
      });
    }
    const at = tally?.at ?? new Date();
    // Brought in from Tally: Tally's number is kept and the series continues after it. Otherwise the next number is minted only where
    // the CN series is the ERP's (0.2.0 step 4-3); where Tally numbers it (or it cannot be told) the note is issued unnumbered, its
    // issuedAt and ISSUED set, and takes Tally's number from voucher.numbered (TallyNumbersService)
    const cnNo = tally ? await this.followSeries(tx, note.companyId, tally.cnNo, at) : numberedBy === 'ERP' ? await nextCreditNoteNo(tx, note.companyId, at) : null;
    let onAccount = ZERO;
    let cashRefunded = ZERO;
    let settled: string;

    if (note.refundCash) {
      const { balance } = await this.book.draw(
        tx,
        {
          companyId: note.companyId,
          kind: OfficeCashKind.CREDIT_NOTE_REFUND,
          ref: cnNo,
          amount: note.total,
          narration: `Refund to ${customer.name}${note.orderId ? ` against ${invoiceText(note.invoiceNo)}` : ''}`,
          actorId: user.id,
          creditNoteId: note.id,
        },
        `the refund on ${creditNoteText(cnNo)}`,
      );
      cashRefunded = note.total;
      settled = `${formatInr(note.total)} paid back in cash from office cash (now ${formatInr(balance)}); outstanding unchanged`;
    } else {
      const taken = note.orderId ? await this.reduceBills(tx, note, Prisma.sql`AND "orderId" = ${note.orderId}::uuid`, note.total) : [];
      if (taken.length > 0) {
        await tx.creditNoteAllocation.createMany({
          data: taken.map((a) => ({ creditNoteId: note.id, billId: a.billId, ref: a.ref, amount: a.amount, source: CreditAllocationSource.ISSUE, createdBy: user.id })),
        });
      }
      const used = taken.reduce((acc, a) => acc.plus(a.amount), ZERO);
      onAccount = note.total.minus(used);
      const after = await tx.customer.update({ where: { id: note.customerId }, data: { currentOutstanding: { decrement: note.total } } });
      const parts = [used.gt(0) ? `${formatInr(used)} against ${taken.map((a) => billText(a.ref)).join(', ')}` : '', onAccount.gt(0) ? `${formatInr(onAccount)} on account` : ''].filter(Boolean).join(', ');
      settled = `${parts}; outstanding now ${formatInr(after.currentOutstanding)}`;
    }

    const issued = await tx.creditNote.update({
      where: { id: note.id },
      // Its financial year moves to the issue's (0.2.0 step 5-2): Tally files the note under issuedAt, and its number (ours now, or
      // Tally's later) is unique per book and year. Set once here, with the number; never again
      data: { cnNo, status: CreditNoteStatus.ISSUED, issuedAt: at, fy: financialYearOf(at), onAccount, cashRefunded },
    });
    await this.audit(
      tx,
      note,
      user,
      CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_ISSUED,
      `${creditNoteText(cnNo)} (${CREDIT_NOTE_KIND_LABEL[note.kind].toLowerCase()}): ${formatInr(note.total)} to ${customer.name}${note.orderId || note.invoiceNo ? ` against ${invoiceText(note.invoiceNo)}` : ''}; ${settled}${note.hasGoods ? '; stock moves when the godown signs off the return' : ''}${tally ? `; brought in from ${tally.voucher}: issued with Tally's number, no approval, no IRN` : ''}`,
      tally ? { cnNo, fromTally: 'true', tallyMasterId: String(note.tallyMasterId) } : { cnNo },
    );
    await this.announceIssued(tx, { ...note, cnNo, issuedAt: at, onAccount, cashRefunded }, customer);
    return issued;
  }

  /**
   * Takes up to `amount` off the customer's open bills (`only` those), oldest first, MAX_ROWS of them at most (`dryRun`: only says which
   * and how much, the bills untouched: a set-off waiting for Tally, 0.2.0 piece 13a). The bills are locked,
   * so a collection racing this waits. The condition pending > 0 is written out: the partial index of a customer's open bills.
   */
  private async reduceBills(tx: Tx, note: Pick<CreditNote, 'companyId' | 'customerId'>, only: Prisma.Sql, amount: Prisma.Decimal, dryRun = false) {
    const found = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM customer_bills
       WHERE "customerId" = ${note.customerId}::uuid AND "companyId" = ${note.companyId} AND pending > 0 ${only}
       ORDER BY "billDate", ref, id LIMIT ${MAX_ROWS}`;
    if (found.length === 0) return [];
    const ids = found.map((b) => b.id).sort();
    await tx.$queryRaw`SELECT id FROM customer_bills WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    const bills = await tx.customerBill.findMany({
      where: { id: { in: ids }, pending: { gt: 0 } },
      orderBy: [{ billDate: 'asc' }, { ref: 'asc' }, { id: 'asc' }],
      take: MAX_ROWS,
    });
    const taken: { billId: string; ref: string | null; amount: Prisma.Decimal }[] = [];
    let left = amount;
    for (const bill of bills) {
      if (left.lte(0)) break;
      const take = Prisma.Decimal.min(bill.pending, left);
      if (!dryRun) await tx.customerBill.update({ where: { id: bill.id }, data: { pending: { decrement: take } } });
      taken.push({ billId: bill.id, ref: bill.ref, amount: take });
      left = left.minus(take);
    }
    return taken;
  }

  private async netAllocations(client: Tx, creditNoteId: string) {
    const rows = await client.creditNoteAllocation.findMany({ where: { creditNoteId }, take: MAX_ROWS });
    const net = new Map<string, { ref: string | null; amount: Prisma.Decimal }>();
    for (const r of rows) net.set(r.billId, { ref: r.ref, amount: (net.get(r.billId)?.amount ?? ZERO).plus(r.amount) });
    return net;
  }

  /** A bill that can no longer take back what this note took from it (an opening re-import changed it) refuses the reversal. */
  private async assertRestorable(client: Tx, note: CreditNote) {
    const net = await this.netAllocations(client, note.id);
    const ids = [...net.keys()];
    if (ids.length === 0) return;
    const bills = await client.customerBill.findMany({ where: { id: { in: ids } }, take: MAX_ROWS });
    for (const id of ids) {
      const bill = bills.find((b) => b.id === id);
      const back = net.get(id)!;
      if (!bill || bill.pending.plus(back.amount).gt(bill.amount)) {
        throw new ConflictException({
          error: ERROR_CODES.BALANCE_NOT_RESTORABLE,
          message: `${creditNoteText(note.cnNo)} cannot be reversed: ${billText(back.ref)} can no longer take back ${formatInr(back.amount)}.`,
          details: { billId: id },
        });
      }
    }
  }

  private async restoreBills(tx: Tx, note: CreditNote, actorId: string) {
    const net = await this.netAllocations(tx, note.id);
    const ids = [...net.keys()].sort();
    if (ids.length === 0) return;
    await tx.$queryRaw`SELECT id FROM customer_bills WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    await this.assertRestorable(tx, note);
    for (const id of ids) {
      const { ref, amount } = net.get(id)!;
      if (amount.isZero()) continue;
      await tx.customerBill.update({ where: { id }, data: { pending: { increment: amount } } });
      await tx.creditNoteAllocation.create({ data: { creditNoteId: note.id, billId: id, ref, amount: amount.negated(), source: CreditAllocationSource.REVERSAL, createdBy: actorId } });
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** One note at a time per invoice: the cap checks and the writes behind them can never interleave. Released at commit. */
  private lockOrder(tx: Tx, orderId: string) {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`credit-note:${orderId}`}, 0))`;
  }

  private async prepare(companyId: string, dto: CreditNotePreviewDto) {
    const settings = await this.settings.getSettings(companyId);
    let order: CreditableInvoice | null = null;
    let customerId: string;
    if (!isWithReference(dto.kind)) {
      // Without reference: the customer and a value, no items to read (0.2.0 D2-52)
      if (!dto.customerId) throw new BadRequestException({ error: ERROR_CODES.CUSTOMER_REQUIRED, message: 'Choose the customer.' });
      customerId = dto.customerId;
    } else {
      if (!dto.orderId) throw new BadRequestException({ error: ERROR_CODES.INVOICE_REQUIRED, message: 'Choose the invoice.' });
      order = await this.creditable(companyId, dto.orderId);
      customerId = order.customerId;
    }
    const customer = await this.prisma.customer.findFirst({ where: { id: customerId, companyId } });
    if (!customer) throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_NOT_FOUND, message: `Customer ${customerId} does not exist` });
    return { settings, order, customer };
  }

  /** The invoice, if the customer has it: another book's order answers as an unknown one. */
  private async creditable(companyId: string, orderId: string): Promise<CreditableInvoice> {
    const notFound = () => new NotFoundException({ error: ERROR_CODES.ORDER_NOT_FOUND, message: `Invoice ${orderId} does not exist` });
    const invoice = await this.orders.creditableInvoice(orderId);
    if (!invoice) {
      const ref = (await this.orders.ordersOf([orderId])).get(orderId);
      if (!ref || ref.companyId !== companyId) throw notFound();
      throw new ConflictException({ error: ERROR_CODES.NOT_INVOICED, message: `${ref.orderNo} has no invoice yet.` });
    }
    if (invoice.companyId !== companyId) throw notFound();
    if (!invoice.creditable) {
      throw new ConflictException({
        error: ERROR_CODES.NOT_DELIVERED,
        message: `${invoice.invoiceNo || `The invoice of ${invoice.orderNo}`} has not reached the customer yet: only a delivered invoice or a counter sale can take a credit note.`,
      });
    }
    // 0.2.0 step 5-3: Tally numbered the sale, order-sales has not stored it yet: the number from tally-sync's view (read before any
    // transaction), so the note and its event carry it; else none, and voucher.numbered SALES or the catch-up fills the note
    if (!invoice.invoiceNo && this.tallyNumbers) {
      const number = await this.tallyNumbers.numberOf(companyId, TALLY_SALES_KIND, orderId);
      if (number) return { ...invoice, invoiceNo: number };
    }
    return invoice;
  }

  private async build(client: Tx, companyId: string, dto: CreditNotePreviewDto, prepared: Awaited<ReturnType<CreditNotesService['prepare']>>): Promise<BuiltNote> {
    const { settings, order, customer } = prepared;
    const [earlier, cashReceived] = order
      ? await Promise.all([this.earlierCredit(client, companyId, order.orderId), this.cashReceived(client, companyId, order.orderId)])
      : [this.earlierFrom([]), ZERO];
    return buildNote(dto, {
      creditNoteLimit: settings.creditNoteLimit,
      companyStateCode: settings.companyStateCode,
      customerStateCode: customer.stateCode,
      customerId: customer.id,
      order,
      earlier,
      cashReceived,
    });
  }

  private async earlierCredit(client: Tx, companyId: string, orderId: string): Promise<EarlierCredit> {
    const notes = await client.creditNote.findMany({
      where: { companyId, orderId, status: { in: LIVE } },
      select: { total: true, refundCash: true, lines: { select: { orderItemId: true, qty: true, taxableAmount: true } } },
      take: MAX_ROWS,
    });
    return this.earlierFrom(notes);
  }

  private earlierFrom(notes: { total: Prisma.Decimal; refundCash: boolean; lines: { orderItemId: string | null; qty: Prisma.Decimal | null; taxableAmount: Prisma.Decimal }[] }[]): EarlierCredit {
    const byLine: EarlierCredit['byLine'] = new Map();
    let total = ZERO;
    let refunds = ZERO;
    for (const n of notes) {
      total = total.plus(n.total);
      if (n.refundCash) refunds = refunds.plus(n.total);
      for (const l of n.lines) {
        if (!l.orderItemId) continue;
        const row = byLine.get(l.orderItemId) ?? NOTHING_TAKEN;
        byLine.set(l.orderItemId, {
          qty: row.qty.plus(l.qty ?? ZERO),
          returned: row.returned.plus(l.qty === null ? ZERO : l.taxableAmount),
          value: row.value.plus(l.taxableAmount),
        });
      }
    }
    return { byLine, total, refunds };
  }

  private async cashReceived(client: Tx, companyId: string, orderId: string) {
    const sum = await client.paymentComponent.aggregate({ where: { mode: TenderMode.CASH, receipt: { companyId, orderId } }, _sum: { amount: true } });
    return dec(sum._sum.amount);
  }

  private async findNote(client: Tx, companyId: string, id: string) {
    const note = await client.creditNote.findFirst({ where: { id, companyId } });
    if (!note) throw new NotFoundException({ error: ERROR_CODES.CREDIT_NOTE_NOT_FOUND, message: `Credit note ${id} does not exist` });
    return note;
  }

  private async findRow(client: Tx, companyId: string, id: string): Promise<NoteRow> {
    const note = await client.creditNote.findFirst({ where: { id, companyId }, include: noteInclude });
    if (!note) throw new NotFoundException({ error: ERROR_CODES.CREDIT_NOTE_NOT_FOUND, message: `Credit note ${id} does not exist` });
    return note;
  }

  private customerOf(client: Tx, note: Pick<CreditNote, 'customerId' | 'companyId'>) {
    return client.customer.findFirstOrThrow({ where: { id: note.customerId, companyId: note.companyId } });
  }

  private notWaiting() {
    return new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: 'This credit note is not waiting for approval.' });
  }

  private assertWaiting(note: CreditNote) {
    if (note.status !== CreditNoteStatus.AWAITING_APPROVAL) throw this.notWaiting();
  }

  private assertNotOwn(note: CreditNote, user: RequestUser, verb: string) {
    if (note.createdBy === user.id) {
      throw new ForbiddenException({ error: ERROR_CODES.SELF_APPROVAL, message: `You cannot ${verb} a credit note you raised.` });
    }
  }

  private audit(tx: Tx, note: Pick<CreditNote, 'id' | 'companyId' | 'customerId' | 'orderId' | 'invoiceNo'>, user: Pick<RequestUser, 'id'> & { roleCode?: string }, action: string, detail: string, refs: Record<string, string | null> = {}) {
    return tx.customerAuditLog.create({
      data: {
        companyId: note.companyId,
        action,
        customerId: note.customerId,
        detail,
        actorId: user.id,
        actorRole: user.roleCode ?? 'UNKNOWN',
        refs: { creditNoteId: note.id, orderId: note.orderId, invoiceNo: note.invoiceNo, ...refs },
      },
    });
  }

  private lineRow(l: BuiltNote['lines'][number]) {
    return {
      lineNo: l.lineNo,
      itemId: l.itemId,
      sku: l.sku,
      itemName: l.itemName,
      uom: l.uom,
      hsnCode: l.hsnCode,
      orderItemId: l.orderItemId,
      qty: l.qty,
      rate: l.rate,
      gstRate: l.gstRate,
      taxableAmount: l.taxableAmount,
      cgstAmount: l.cgstAmount,
      sgstAmount: l.sgstAmount,
      igstAmount: l.igstAmount,
      lineTotal: l.lineTotal,
      godownId: l.godownId,
      batchId: l.batchId,
    };
  }

  private lineFigures(l: { qty: Prisma.Decimal | null; rate: Prisma.Decimal | null; gstRate: Prisma.Decimal; taxableAmount: Prisma.Decimal; cgstAmount: Prisma.Decimal; sgstAmount: Prisma.Decimal; igstAmount: Prisma.Decimal; lineTotal: Prisma.Decimal; lineNo: number; itemId: string; sku: string; itemName: string; uom: string; hsnCode: string | null; orderItemId: string | null; godownId: string | null; batchId: string | null }) {
    return {
      lineNo: l.lineNo,
      itemId: l.itemId,
      sku: l.sku,
      itemName: l.itemName,
      uom: l.uom,
      hsnCode: l.hsnCode,
      orderItemId: l.orderItemId,
      qty: l.qty === null ? null : Number(l.qty),
      rate: l.rate === null ? null : priceNumber(l.rate),
      gstRate: toNumber(l.gstRate),
      taxableAmount: toNumber(l.taxableAmount),
      cgstAmount: toNumber(l.cgstAmount),
      sgstAmount: toNumber(l.sgstAmount),
      igstAmount: toNumber(l.igstAmount),
      lineTotal: toNumber(l.lineTotal),
      godownId: l.godownId,
      batchId: l.batchId,
    };
  }

  // Waiting notes are announced so the supervisor can be told. Nothing here changes a figure elsewhere.
  private announceRaised(tx: Tx, note: CreditNote, customer: Customer) {
    return this.outbox.add(tx, {
      topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
      key: note.id,
      headers: { eventType: KAFKA_EVENTS.CREDIT_NOTE_RAISED },
      value: {
        eventType: KAFKA_EVENTS.CREDIT_NOTE_RAISED,
        creditNoteId: note.id,
        companyId: note.companyId,
        customerId: note.customerId,
        customerName: customer.name,
        orderId: note.orderId,
        invoiceNo: note.invoiceNo,
        invoiceDate: fromDbDate(note.invoiceDate),
        total: toNumber(note.total),
        approvalReasons: note.approvalReasons,
        actorId: note.createdBy,
        timestamp: note.createdAt.toISOString(),
      },
    });
  }

  /**
   * choice.customer.credit_note_issued, for compliance (the note's IRN) and inventory (the godown's inspection). Everything each
   * needs travels here, so neither reads back. Only the customer's name reaches the godown, never a balance, and no cost at all.
   */
  private announceIssued(tx: Tx, note: NoteWithLines, customer: Customer) {
    return this.outbox.add(tx, {
      topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
      key: note.id,
      headers: { eventType: KAFKA_EVENTS.CREDIT_NOTE_ISSUED },
      value: {
        eventType: KAFKA_EVENTS.CREDIT_NOTE_ISSUED,
        creditNoteId: note.id,
        cnNo: note.cnNo,
        companyId: note.companyId,
        kind: note.kind,
        // 0.2.0 D2-52: false for a note without reference. It is not a GST document: compliance asks no IRN, keeps it out of every
        // GST return and prints it with no tax; inventory has no goods to inspect (hasGoods is false)
        withReference: isWithReference(note.kind),
        gstDocument: isWithReference(note.kind),
        reason: note.reason,
        reasonLabel: CREDIT_NOTE_REASON_LABEL[note.reason],
        note: note.note,
        customerId: note.customerId,
        customerName: customer.name,
        channel: customer.channel,
        orderId: note.orderId,
        orderNo: note.orderNo,
        invoiceNo: note.invoiceNo,
        invoiceDate: fromDbDate(note.invoiceDate),
        isInterState: note.isInterState,
        // The settings version the note was raised under (0.2.0 D2-47): compliance keeps it on the document
        settingsVersion: note.settingsVersion,
        placeOfSupply: note.placeOfSupply,
        subtotal: toNumber(note.subtotal),
        cgstAmount: toNumber(note.cgstAmount),
        sgstAmount: toNumber(note.sgstAmount),
        igstAmount: toNumber(note.igstAmount),
        discountAmount: toNumber(note.discountAmount),
        roundOff: toNumber(note.roundOff),
        total: toNumber(note.total),
        onAccount: toNumber(note.onAccount),
        cashRefunded: toNumber(note.cashRefunded),
        hasGoods: note.hasGoods,
        // Entered only in Tally and brought in: compliance must not queue an IRN (any IRN is Tally's business), and nothing is posted back
        fromTally: note.origin === RecordOrigin.TALLY,
        tallyMasterId: note.tallyMasterId,
        tallyVoucherNo: note.tallyVoucherNo,
        lines: note.lines.map((l) => this.lineFigures(l)).map(({ orderItemId: _unused, ...l }, i) => ({ ...l, creditNoteLineId: note.lines[i].id })),
        actorId: note.decidedBy ?? note.createdBy,
        issuedAt: (note.issuedAt as Date).toISOString(),
        timestamp: (note.issuedAt as Date).toISOString(),
      },
    });
  }

  /** Each note's answer with its lines, allocations and requested allocations. */
  private async views(companyId: string, rows: NoteRow[]) {
    const { names, documents, withOpen } = await this.namesOfNotes(companyId, rows, false);
    return rows.map((r) => this.toView(r, names, documents.get(r.id) ?? null, withOpen.has(r.customerId)));
  }

  /** A list's rows: each note's own fields and how many lines, allocations and requested allocations it has (0.2.0 A8). */
  private async rowViews(companyId: string, rows: ListNoteRow[]) {
    const { names, documents, withOpen, counts } = await this.namesOfNotes(companyId, rows, true);
    return rows.map((r) => ({ ...this.rowView(r, names, documents.get(r.id) ?? null, withOpen.has(r.customerId)), ...counts.get(r.id) }));
  }

  /** What the notes' answers name: the people, the e-invoice documents, the customers with open bills, and a list's counts. */
  private async namesOfNotes(companyId: string, rows: ListNoteRow[], counted: boolean) {
    if (rows.length === 0) return { names: new Map<string, string>(), documents: new Map<string, CreditNoteDocument>(), withOpen: new Set<string>(), counts: new Map<string, NoteCounts>() };
    const customerIds = [...new Set(rows.map((r) => r.customerId))];
    const [names, documents, open, counts] = await Promise.all([
      this.staff.namesOf(rows.flatMap((r) => [r.createdBy, r.decidedBy ?? '', r.reversedBy ?? ''])),
      this.settings.creditNoteDocuments(rows.filter((r) => r.cnNo).map((r) => r.id)),
      // One probe a customer of the partial index of open bills
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT c.id FROM unnest(${customerIds}::uuid[]) AS c(id)
         WHERE EXISTS (SELECT 1 FROM customer_bills b WHERE b."customerId" = c.id AND b."companyId" = ${companyId} AND b.pending > 0)`,
      counted ? this.countsOf(rows.map((r) => r.id)) : Promise.resolve(new Map<string, NoteCounts>()),
    ]);
    return { names, documents, withOpen: new Set(open.map((o) => o.id)), counts };
  }

  /**
   * One page's notes' counts (0.2.0 A8), one statement: each count on the index of its table by note (credit_note_lines_creditNoteId_idx,
   * credit_note_allocations_creditNoteId_idx, the key of the requested allocations that starts with the note).
   */
  private async countsOf(ids: string[]): Promise<Map<string, NoteCounts>> {
    const rows = await this.prisma.$queryRaw<{ id: string; lines: number; allocations: number; requested: number }[]>`
      SELECT n.id,
             (SELECT COUNT(*)::int FROM credit_note_lines l WHERE l."creditNoteId" = n.id) AS lines,
             (SELECT COUNT(*)::int FROM credit_note_allocations a WHERE a."creditNoteId" = n.id) AS allocations,
             (SELECT COUNT(*)::int FROM credit_note_requested_allocations q WHERE q."creditNoteId" = n.id) AS requested
        FROM unnest(${ids}::uuid[]) AS n(id)`;
    return new Map(rows.map((r) => [r.id, { lineCount: Number(r.lines), allocationCount: Number(r.allocations), requestedAllocationCount: Number(r.requested) }]));
  }

  /** A note's own fields: a list row's answer (with its counts beside it, countsOf), and the start of one note's (toView). */
  private rowView(n: ListNoteRow, names: Map<string, string>, document: CreditNoteDocument | null, customerHasOpenBills: boolean) {
    return {
      id: n.id,
      cnNo: n.cnNo,
      kind: n.kind,
      kindLabel: CREDIT_NOTE_KIND_LABEL[n.kind],
      // 0.2.0 D2-52: a note without reference reduces the balance only, with no GST and no IRN; it says so in words
      withReference: isWithReference(n.kind),
      gstNote: isWithReference(n.kind) ? null : WITHOUT_REFERENCE_TEXT,
      status: n.status,
      customerId: n.customerId,
      // The customer as the note was made for them (0.2.0 C2)
      customer: frozenCustomer(n.customer, n.customerSnapshot),
      orderId: n.orderId,
      orderNo: n.orderNo,
      invoiceNo: n.invoiceNo,
      invoiceDate: fromDbDate(n.invoiceDate),
      reason: n.reason,
      reasonLabel: CREDIT_NOTE_REASON_LABEL[n.reason],
      note: n.note,
      isInterState: n.isInterState,
      placeOfSupply: n.placeOfSupply,
      subtotal: toNumber(n.subtotal),
      cgstAmount: toNumber(n.cgstAmount),
      sgstAmount: toNumber(n.sgstAmount),
      igstAmount: toNumber(n.igstAmount),
      discountAmount: toNumber(n.discountAmount),
      roundOff: toNumber(n.roundOff),
      total: toNumber(n.total),
      onAccount: toNumber(n.onAccount),
      refundCash: n.refundCash,
      cashRefunded: toNumber(n.cashRefunded),
      approvalReasons: n.approvalReasons,
      hasGoods: n.hasGoods,
      goodsStage: goodsStage(n),
      inspectionId: n.inspectionId,
      inspectedAt: n.inspectedAt?.toISOString() ?? null,
      notReceivedQty: Number(n.notReceivedQty),
      flagAckAt: n.flagAckAt?.toISOString() ?? null,
      // Whether credit on account has any bill to go against
      customerHasOpenBills,
      einvoice: document?.irn
        ? { documentId: document.documentId, irn: document.irn, ackNo: document.ackNo, ackDate: document.ackDate, signedQr: document.signedQr, isSandbox: document.isSandbox }
        : null,
      // PENDING: compliance has not answered yet. DEAD_LETTER: the IRP refused for good, the note stands, the supervisor is flagged
      // A note brought in from Tally never has an IRN here: any IRN is Tally's business
      // A note without reference is never a GST document: NOT_APPLICABLE whoever the buyer is
      einvoiceStatus: !n.cnNo ? null : document?.status ?? (n.customer.gstin && n.origin === RecordOrigin.CHOICE_ERP && isWithReference(n.kind) ? 'PENDING' : 'NOT_APPLICABLE'),
      irnFlagged: document?.status === 'DEAD_LETTER',
      gstReversalFlag: document?.reversalFlag ?? null,
      documentId: document?.documentId ?? null,
      createdBy: n.createdBy,
      createdByName: firstName(names, n.createdBy),
      createdAt: n.createdAt.toISOString(),
      decidedBy: n.decidedBy,
      decidedByName: firstName(names, n.decidedBy),
      decidedAt: n.decidedAt?.toISOString() ?? null,
      decisionNote: n.decisionNote,
      issuedAt: n.issuedAt?.toISOString() ?? null,
      reversedBy: n.reversedBy,
      reversedByName: firstName(names, n.reversedBy),
      reversedAt: n.reversedAt?.toISOString() ?? null,
      reversalReason: n.reversalReason,
      // D2-40: CHOICE_ERP made in the app, TALLY typed in Tally and brought in (fromTally kept for the web and notification)
      origin: n.origin,
      fromTally: n.origin === RecordOrigin.TALLY,
      tallyMasterId: n.tallyMasterId,
      tallyVoucherNo: n.tallyVoucherNo,
      tallyBroughtInAt: n.tallyBroughtInAt?.toISOString() ?? null,
      // 0.2.0 piece 13a: the request waiting for Tally (CANCEL: its reversal; ALTER: a set-off, its bills below) and the last refusal
      ...tallyRequestView(n),
    };
  }

  /** One note's answer: a list row's fields with its lines, its allocations and the set-off waiting for Tally (a list row counts them, 0.2.0 A8). */
  private toView(n: NoteRow, names: Map<string, string>, document: CreditNoteDocument | null, customerHasOpenBills: boolean) {
    return {
      ...this.rowView(n, names, document, customerHasOpenBills),
      lines: n.lines.map((l) => ({
        id: l.id,
        ...this.lineFigures(l),
        goodQty: l.goodQty === null ? null : Number(l.goodQty),
        damagedQty: l.damagedQty === null ? null : Number(l.damagedQty),
        notReceivedQty: l.notReceivedQty === null ? null : Number(l.notReceivedQty),
      })),
      allocations: n.allocations.map((a) => ({ billId: a.billId, ref: a.ref, amount: toNumber(a.amount), source: a.source, at: a.createdAt.toISOString() })),
      requestedAllocations: n.requestedAllocations.map((a) => ({ billId: a.billId, ref: a.ref, amount: toNumber(a.amount), at: a.createdAt.toISOString() })),
    };
  }
}
