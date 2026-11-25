import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { CreditAllocationSource, CreditNote, CreditNoteKind, CreditNoteLine, CreditNoteReason, CreditNoteStatus, Customer, OfficeCashKind, Prisma, TenderMode } from '@prisma/client';
import { CUSTOMER_AUDIT_ACTIONS, DOC_NO_MAX_LENGTH, DOCUMENT_SERIES, ERROR_CODES, KAFKA_EVENTS, KAFKA_TOPICS, TALLY_BRING_IN } from '../../common/constants/business.constants';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { dateRange, escapeLike, searchAcross } from '../../common/dto/list-query';
import { Branches, boundedList, boundedMeta, COUNT_CAP, CountArgs, ListSpec } from '../../common/dto/bounded-list';
import { assertCursorValue, assertSortServed, RawList, rawPage, rawSum } from '../../common/dto/list-plan';
import { creditNoteNoText, documentNumberYear, nextCreditNoteNo, onCreditNoteSeries } from '../../common/utils/document-sequence.util';
import { priceNumber } from '../../common/utils/customer-price.util';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { assertSameBringIn, bringInRefused, BringInResult, originColumns, runBringIn, tallyVoucherText, voucherInstant } from '../../common/utils/tally-bring-in.util';
import { InventoryClient } from '../../infrastructure/clients/inventory.client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { ComplianceSettingsReaderService, CreditNoteDocument } from '../../infrastructure/readers/compliance-settings-reader.service';
import { CreditItemFacts, InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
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
  NOTHING_TAKEN,
  refundableCash,
  sameRaiseRequest,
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

const noteInclude = {
  lines: { orderBy: { lineNo: 'asc' } },
  allocations: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  customer: { select: { id: true, code: true, name: true, gstin: true, address: true, area: true, pincode: true, stateCode: true, sisterCompany: true } },
} satisfies Prisma.CreditNoteInclude;
type NoteRow = Prisma.CreditNoteGetPayload<{ include: typeof noteInclude }>;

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
  ) {}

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
      flag: { set: !!query.flag, sorts: ['createdAt'] },
      'from and to': { ...inDates, set: dated },
      'issuedFrom and issuedTo': { set: issued, sorts: dated && !query.flag ? ['issuedAt', 'createdAt'] : ['issuedAt'] },
    });
    if (sortBy === 'total') assertCursorValue(query, sortBy, sortOrder, 'number');
    // page or cursor on (sortBy, id); issuedAt is null until issued, so those rows come last (AGENT.md §3.3)
    const spec: ListSpec = { sortBy, sortOrder, nullable: sortBy === 'issuedAt' && !issued, date: sortBy !== 'total' };
    const { rows, pagination, nextCursor, summary } =
      query.flag ? await this.flagsPage(companyId, query, query.flag, sortOrder, statuses, kinds) : await this.notesPage(companyId, query, spec, statuses, kinds);
    return { items: await this.views(companyId, rows), pagination, nextCursor, summary };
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
      (args) => this.prisma.creditNote.findMany({ ...args, include: noteInclude }),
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
      const first = (
        await Promise.all(counted.map(({ where: w, orderBy }) => this.prisma.creditNote.findMany({ where: w, orderBy, take: COUNT_CAP, select: { id: true, createdAt: true, total: true } })))
      ).flat();
      const way = spec.sortOrder === 'desc' ? -1 : 1;
      first.sort((a, b) => way * (a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1)));
      return first.slice(0, COUNT_CAP).reduce((acc, n) => acc.plus(n.total), ZERO);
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
      ...(query.customerId ? [Prisma.sql`n."customerId" = ${query.customerId}`] : []),
      ...(query.orderId ? [Prisma.sql`n."orderId" = ${query.orderId}`] : []),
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
    const page = await rawPage<NoteRow>(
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
  private async notesByIds(ids: string[]): Promise<NoteRow[]> {
    if (ids.length === 0) return [];
    const found = new Map((await this.prisma.creditNote.findMany({ where: { id: { in: ids } }, include: noteInclude, take: ids.length })).map((n) => [n.id, n]));
    return ids.flatMap((id) => found.get(id) ?? []);
  }

  /** The first page's summary: the page itself when it shows every match, what its count summed, or the first COUNT_CAP's sum past the cap. */
  private async summaryOf(query: ListCreditNotesQueryDto, rows: NoteRow[], counted: { count: number; total: Prisma.Decimal }[], firstSum: () => Promise<Prisma.Decimal>) {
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

  /** GET /receivables/credit-notes/invoices: invoices that can take a note, latest first, with what is left on each line. */
  async invoices(companyId: string, query: CreditableInvoicesQueryDto) {
    const pattern = query.search ? `%${escapeLike(query.search)}%` : null;
    const invoicedAt = dateRange(query.from, query.to);
    const { total, capped, invoices, nextCursor } = await this.orders.creditableInvoices(companyId, pattern, query, { customerId: query.customerId, ...invoicedAt });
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
    const items = invoices.map((o) => {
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
      };
    });
    // The cursor path counts nothing (AGENT.md §3.3)
    const pagination = total === null ? { limit: query.limit, totalItems: null } : boundedMeta(query, { total, capped: capped ?? false });
    return { items, pagination, nextCursor };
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
            orderId: built.order?.orderId ?? null,
            orderNo: built.order?.orderNo ?? null,
            invoiceNo: built.order?.invoiceNo ?? null,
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
            `${formatInr(created.total)} credit note for ${prepared.customer.name}${created.invoiceNo ? ` against ${created.invoiceNo}` : ''} waits for the supervisor: ${built.approvalReasons.join('; ')}`,
          );
          await this.announceRaised(tx, created, prepared.customer);
        } else {
          await this.issue(tx, created, prepared.customer, user);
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
    await this.prisma.$transaction(async (tx) => {
      if (note.orderId) await this.lockOrder(tx, note.orderId);
      const claimed = await tx.creditNote.updateMany({
        where: { id, companyId, status: CreditNoteStatus.AWAITING_APPROVAL },
        data: { decidedBy: user.id, decidedAt: new Date(), decisionNote, decisionRequestId: dto.sourceRequestId },
      });
      if (claimed.count !== 1) throw this.notWaiting();
      const fresh = await tx.creditNote.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { lineNo: 'asc' } } } });
      const issued = await this.issue(tx, fresh, customer, user);
      const reasons = Array.isArray(fresh.approvalReasons) ? fresh.approvalReasons.join('; ') : '';
      await this.audit(tx, fresh, user, CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_APPROVED, `${issued.cnNo} approved by ${user.name?.split(' (')[0] || user.id} (${reasons})${decisionNote ? `: ${decisionNote}` : ''}`, { cnNo: issued.cnNo });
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

  /** POST /receivables/credit-notes/:id/set-off: credit on account against open bills. The outstanding does not change a second time. */
  async setOff(user: RequestUser, companyId: string, id: string, dto: SetOffCreditDto) {
    await this.findNote(this.prisma, companyId, id);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM credit_notes WHERE id = ${id} FOR UPDATE`;
      const note = await this.findNote(tx, companyId, id);
      const repeat = await tx.creditNoteAllocation.findFirst({ where: { creditNoteId: id, requestId: dto.sourceRequestId }, select: { id: true } });
      if (repeat) return;
      if (note.status !== CreditNoteStatus.ISSUED || note.onAccount.lte(0)) {
        throw new ConflictException({ error: ERROR_CODES.NO_CREDIT, message: 'This credit note has no credit left on account.' });
      }
      const amount = dto.amount !== undefined ? dec(dto.amount) : note.onAccount;
      if (amount.lte(0) || amount.gt(note.onAccount.plus(EPS))) {
        throw new BadRequestException({ error: ERROR_CODES.OVER_SET_OFF, message: `Set off up to the ${formatInr(note.onAccount)} left on ${note.cnNo}.` });
      }
      const only = dto.billIds?.length ? Prisma.sql`AND id = ANY(${dto.billIds}::text[])` : Prisma.empty;
      const taken = await this.reduceBills(tx, note, only, Prisma.Decimal.min(amount, note.onAccount));
      if (taken.length === 0) {
        throw new ConflictException({ error: ERROR_CODES.NO_OPEN_BILLS, message: dto.billIds?.length ? 'The selected bills are not open any more.' : 'This customer has no open bills.' });
      }
      await tx.creditNoteAllocation.createMany({
        data: taken.map((a) => ({ creditNoteId: id, billId: a.billId, ref: a.ref, amount: a.amount, source: CreditAllocationSource.SET_OFF, requestId: dto.sourceRequestId, createdBy: user.id })),
      });
      const used = taken.reduce((acc, a) => acc.plus(a.amount), ZERO);
      const left = note.onAccount.minus(used);
      await tx.creditNote.update({ where: { id }, data: { onAccount: left } });
      await this.audit(
        tx,
        note,
        user,
        CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_SET_OFF,
        `${note.cnNo}: ${formatInr(used)} of credit set against ${taken.map((a) => `${a.ref} ${formatInr(a.amount)}`).join(', ')}; ${formatInr(left)} left on account`,
        { cnNo: note.cnNo },
      );
    });
    return this.get(companyId, id);
  }

  /**
   * POST /receivables/credit-notes/:id/reverse (added to the demo): an opposite entry for each thing the note did. The number stays
   * and nothing is deleted. Goods first, over sync HTTP, because stock that cannot come back must refuse with 409 before any money
   * moves. That call is idempotent on the note, so if the transaction below fails the supervisor sends the same request again.
   * A note's IRN is compliance's to cancel, on the event.
   */
  async reverse(user: RequestUser, token: string, companyId: string, id: string, dto: ReverseCreditNoteDto) {
    const note = await this.findNote(this.prisma, companyId, id);
    if (note.status === CreditNoteStatus.REVERSED) {
      if (note.reversalRequestId === dto.sourceRequestId) return this.get(companyId, id);
      throw new ConflictException({ error: ERROR_CODES.ALREADY_REVERSED, message: `${note.cnNo} was already reversed.` });
    }
    if (note.status !== CreditNoteStatus.ISSUED) {
      throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: 'Only an issued credit note can be reversed.' });
    }
    const customer = await this.customerOf(this.prisma, note);
    await this.assertRestorable(this.prisma, note);

    if (note.hasGoods) {
      await this.inventoryClient.reverseReturn(token, companyId, id, { cnNo: note.cnNo as string, customerId: note.customerId, customerName: customer.name, reason: dto.reason });
    }

    await this.prisma.$transaction(async (tx) => {
      if (note.orderId) await this.lockOrder(tx, note.orderId);
      const at = new Date();
      const claimed = await tx.creditNote.updateMany({
        where: { id, companyId, status: CreditNoteStatus.ISSUED },
        data: { status: CreditNoteStatus.REVERSED, onAccount: 0, reversedBy: user.id, reversedAt: at, reversalReason: dto.reason, reversalRequestId: dto.sourceRequestId },
      });
      if (claimed.count !== 1) throw new ConflictException({ error: ERROR_CODES.ALREADY_REVERSED, message: `${note.cnNo} was already reversed.` });

      await this.restoreBills(tx, note, user);
      let settled: string;
      if (note.refundCash) {
        const paid = await tx.officeCashEntry.findFirst({ where: { companyId, creditNoteId: id, kind: OfficeCashKind.CREDIT_NOTE_REFUND, reversesEntryId: null }, orderBy: { seq: 'asc' }, select: { id: true } });
        const { balance } = await this.book.receive(tx, {
          companyId,
          kind: OfficeCashKind.CREDIT_NOTE_REFUND,
          ref: note.cnNo as string,
          amount: note.cashRefunded,
          narration: `Reversal of the refund to ${customer.name}: ${dto.reason}`,
          actorId: user.id,
          creditNoteId: id,
          reversesEntryId: paid?.id,
        });
        settled = `${formatInr(note.cashRefunded)} back in office cash (now ${formatInr(balance)}); outstanding unchanged`;
      } else {
        const after = await tx.customer.update({ where: { id: note.customerId }, data: { currentOutstanding: { increment: note.total } } });
        settled = `outstanding now ${formatInr(after.currentOutstanding)}`;
      }
      await this.audit(tx, note, user, CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_REVERSED, `${note.cnNo} reversed: ${dto.reason}; ${settled}`, { cnNo: note.cnNo });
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
          reason: dto.reason,
          actorId: user.id,
          reversedAt: at.toISOString(),
          timestamp: at.toISOString(),
        },
      });
    }, BOOK_TX_OPTIONS);
    return this.get(companyId, id);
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
        if (await this.prisma.creditNote.findUnique({ where: { companyId_cnNo: { companyId, cnNo } }, select: { id: true } })) throw numberUsed();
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
                orderId: built.order?.orderId ?? null,
                orderNo: built.order?.orderNo ?? null,
                invoiceNo: built.order?.invoiceNo ?? null,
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
   * (the first, as the demo); on account, `{ itemId, qty, rate }` or `{ itemId, value }`. Reason OTHER, "Entered directly in Tally".
   */
  private async tallyNoteBody(companyId: string, customer: Customer, dto: TallyCreditNoteDto): Promise<CreditNotePreviewDto> {
    const common = { reason: CreditNoteReason.OTHER, note: TALLY_BRING_IN.CREDIT_NOTE_NOTE, refundCash: false };
    const invoiceNo = dto.invoiceNo?.trim() || null;
    if (!invoiceNo) {
      return {
        ...common,
        kind: CreditNoteKind.ON_ACCOUNT,
        customerId: customer.id,
        lines: dto.lines.map((l) => (l.qty ? { itemId: l.itemId, qty: l.qty, rate: l.rate } : { itemId: l.itemId, value: l.value })),
      };
    }
    const order = await this.orders.creditableInvoiceByNo(companyId, customer.id, invoiceNo);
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
  private async issue(tx: Tx, note: NoteWithLines, customer: Customer, user: RequestUser, tally?: { cnNo: string; at: Date; voucher: string }) {
    const at = tally?.at ?? new Date();
    // Brought in from Tally: Tally's number is kept and the series continues after it; otherwise the next number is minted
    const cnNo = tally ? await this.followSeries(tx, note.companyId, tally.cnNo, at) : await nextCreditNoteNo(tx, note.companyId, at);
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
          narration: `Refund to ${customer.name} against ${note.invoiceNo}`,
          actorId: user.id,
          creditNoteId: note.id,
        },
        `the refund on ${cnNo}`,
      );
      cashRefunded = note.total;
      settled = `${formatInr(note.total)} paid back in cash from office cash (now ${formatInr(balance)}); outstanding unchanged`;
    } else {
      const taken = note.orderId ? await this.reduceBills(tx, note, Prisma.sql`AND "orderId" = ${note.orderId}`, note.total) : [];
      if (taken.length > 0) {
        await tx.creditNoteAllocation.createMany({
          data: taken.map((a) => ({ creditNoteId: note.id, billId: a.billId, ref: a.ref, amount: a.amount, source: CreditAllocationSource.ISSUE, createdBy: user.id })),
        });
      }
      const used = taken.reduce((acc, a) => acc.plus(a.amount), ZERO);
      onAccount = note.total.minus(used);
      const after = await tx.customer.update({ where: { id: note.customerId }, data: { currentOutstanding: { decrement: note.total } } });
      const parts = [used.gt(0) ? `${formatInr(used)} against ${taken.map((a) => a.ref).join(', ')}` : '', onAccount.gt(0) ? `${formatInr(onAccount)} on account` : ''].filter(Boolean).join(', ');
      settled = `${parts}; outstanding now ${formatInr(after.currentOutstanding)}`;
    }

    const issued = await tx.creditNote.update({
      where: { id: note.id },
      data: { cnNo, status: CreditNoteStatus.ISSUED, issuedAt: at, onAccount, cashRefunded },
    });
    await this.audit(
      tx,
      note,
      user,
      CUSTOMER_AUDIT_ACTIONS.CREDIT_NOTE_ISSUED,
      `${cnNo} (${CREDIT_NOTE_KIND_LABEL[note.kind].toLowerCase()}): ${formatInr(note.total)} to ${customer.name}${note.invoiceNo ? ` against ${note.invoiceNo}` : ''}; ${settled}${note.hasGoods ? '; stock moves when the godown signs off the return' : ''}${tally ? `; brought in from ${tally.voucher}: issued with Tally's number, no approval, no IRN` : ''}`,
      tally ? { cnNo, fromTally: 'true', tallyMasterId: String(note.tallyMasterId) } : { cnNo },
    );
    await this.announceIssued(tx, { ...note, cnNo, issuedAt: at, onAccount, cashRefunded }, customer);
    return issued;
  }

  /**
   * Takes up to `amount` off the customer's open bills (`only` those), oldest first, MAX_ROWS of them at most. The bills are locked,
   * so a collection racing this waits. The condition pending > 0 is written out: the partial index of a customer's open bills.
   */
  private async reduceBills(tx: Tx, note: Pick<CreditNote, 'companyId' | 'customerId'>, only: Prisma.Sql, amount: Prisma.Decimal) {
    const found = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM customer_bills
       WHERE "customerId" = ${note.customerId} AND "companyId" = ${note.companyId} AND pending > 0 ${only}
       ORDER BY "billDate", ref, id LIMIT ${MAX_ROWS}`;
    if (found.length === 0) return [];
    const ids = found.map((b) => b.id).sort();
    await tx.$queryRaw`SELECT id FROM customer_bills WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    const bills = await tx.customerBill.findMany({
      where: { id: { in: ids }, pending: { gt: 0 } },
      orderBy: [{ billDate: 'asc' }, { ref: 'asc' }, { id: 'asc' }],
      take: MAX_ROWS,
    });
    const taken: { billId: string; ref: string; amount: Prisma.Decimal }[] = [];
    let left = amount;
    for (const bill of bills) {
      if (left.lte(0)) break;
      const take = Prisma.Decimal.min(bill.pending, left);
      await tx.customerBill.update({ where: { id: bill.id }, data: { pending: { decrement: take } } });
      taken.push({ billId: bill.id, ref: bill.ref, amount: take });
      left = left.minus(take);
    }
    return taken;
  }

  private async netAllocations(client: Tx, creditNoteId: string) {
    const rows = await client.creditNoteAllocation.findMany({ where: { creditNoteId }, take: MAX_ROWS });
    const net = new Map<string, { ref: string; amount: Prisma.Decimal }>();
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
          message: `${note.cnNo} cannot be reversed: bill ${back.ref} can no longer take back ${formatInr(back.amount)}.`,
          details: { billId: id },
        });
      }
    }
  }

  private async restoreBills(tx: Tx, note: CreditNote, user: RequestUser) {
    const net = await this.netAllocations(tx, note.id);
    const ids = [...net.keys()].sort();
    if (ids.length === 0) return;
    await tx.$queryRaw`SELECT id FROM customer_bills WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    await this.assertRestorable(tx, note);
    for (const id of ids) {
      const { ref, amount } = net.get(id)!;
      if (amount.isZero()) continue;
      await tx.customerBill.update({ where: { id }, data: { pending: { increment: amount } } });
      await tx.creditNoteAllocation.create({ data: { creditNoteId: note.id, billId: id, ref, amount: amount.negated(), source: CreditAllocationSource.REVERSAL, createdBy: user.id } });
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
    let items = new Map<string, CreditItemFacts>();
    if (dto.kind === CreditNoteKind.ON_ACCOUNT) {
      if (!dto.customerId) throw new BadRequestException({ error: ERROR_CODES.CUSTOMER_REQUIRED, message: 'Choose the customer.' });
      customerId = dto.customerId;
      items = await this.inventory.creditItemFacts([...new Set(dto.lines.flatMap((l) => (l.itemId ? [l.itemId] : [])))]);
    } else {
      if (!dto.orderId) throw new BadRequestException({ error: ERROR_CODES.INVOICE_REQUIRED, message: 'Choose the invoice.' });
      order = await this.creditable(companyId, dto.orderId);
      customerId = order.customerId;
    }
    const customer = await this.prisma.customer.findFirst({ where: { id: customerId, companyId } });
    if (!customer) throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_NOT_FOUND, message: `Customer ${customerId} does not exist` });
    return { settings, order, customer, items };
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
        message: `${invoice.invoiceNo} has not reached the customer yet: only a delivered invoice or a counter sale can take a credit note.`,
      });
    }
    return invoice;
  }

  private async build(client: Tx, companyId: string, dto: CreditNotePreviewDto, prepared: Awaited<ReturnType<CreditNotesService['prepare']>>): Promise<BuiltNote> {
    const { settings, order, customer, items } = prepared;
    const [earlier, cashReceived] = order
      ? await Promise.all([this.earlierCredit(client, companyId, order.orderId), this.cashReceived(client, companyId, order.orderId)])
      : [this.earlierFrom([]), ZERO];
    return buildNote(dto, {
      creditNoteLimit: settings.creditNoteLimit,
      companyStateCode: settings.companyStateCode,
      customerStateCode: customer.stateCode,
      customerId: customer.id,
      order,
      items,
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

  private audit(tx: Tx, note: Pick<CreditNote, 'id' | 'companyId' | 'customerId' | 'orderId' | 'invoiceNo'>, user: RequestUser, action: string, detail: string, refs: Record<string, string | null> = {}) {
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
        reason: note.reason,
        reasonLabel: CREDIT_NOTE_REASON_LABEL[note.reason],
        note: note.note,
        customerId: note.customerId,
        customerName: customer.name,
        channel: customer.channel,
        orderId: note.orderId,
        orderNo: note.orderNo,
        invoiceNo: note.invoiceNo,
        isInterState: note.isInterState,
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
        fromTally: note.tallyMasterId !== null,
        tallyMasterId: note.tallyMasterId,
        tallyVoucherNo: note.tallyVoucherNo,
        lines: note.lines.map((l) => this.lineFigures(l)).map(({ orderItemId: _unused, ...l }, i) => ({ ...l, creditNoteLineId: note.lines[i].id })),
        actorId: note.decidedBy ?? note.createdBy,
        issuedAt: (note.issuedAt as Date).toISOString(),
        timestamp: (note.issuedAt as Date).toISOString(),
      },
    });
  }

  private async views(companyId: string, rows: NoteRow[]) {
    if (rows.length === 0) return [];
    const customerIds = [...new Set(rows.map((r) => r.customerId))];
    const [names, documents, open] = await Promise.all([
      this.staff.namesOf(rows.flatMap((r) => [r.createdBy, r.decidedBy ?? '', r.reversedBy ?? ''])),
      this.settings.creditNoteDocuments(rows.filter((r) => r.cnNo).map((r) => r.id)),
      // One probe a customer of the partial index of open bills
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT c.id FROM unnest(${customerIds}::text[]) AS c(id)
         WHERE EXISTS (SELECT 1 FROM customer_bills b WHERE b."customerId" = c.id AND b."companyId" = ${companyId} AND b.pending > 0)`,
    ]);
    const withOpen = new Set(open.map((o) => o.id));
    return rows.map((r) => this.toView(r, names, documents.get(r.id) ?? null, withOpen.has(r.customerId)));
  }

  private toView(n: NoteRow, names: Map<string, string>, document: CreditNoteDocument | null, customerHasOpenBills: boolean) {
    return {
      id: n.id,
      cnNo: n.cnNo,
      kind: n.kind,
      kindLabel: CREDIT_NOTE_KIND_LABEL[n.kind],
      status: n.status,
      customerId: n.customerId,
      customer: n.customer,
      orderId: n.orderId,
      orderNo: n.orderNo,
      invoiceNo: n.invoiceNo,
      reason: n.reason,
      reasonLabel: CREDIT_NOTE_REASON_LABEL[n.reason],
      note: n.note,
      isInterState: n.isInterState,
      placeOfSupply: n.placeOfSupply,
      lines: n.lines.map((l) => ({
        id: l.id,
        ...this.lineFigures(l),
        goodQty: l.goodQty === null ? null : Number(l.goodQty),
        damagedQty: l.damagedQty === null ? null : Number(l.damagedQty),
        notReceivedQty: l.notReceivedQty === null ? null : Number(l.notReceivedQty),
      })),
      subtotal: toNumber(n.subtotal),
      cgstAmount: toNumber(n.cgstAmount),
      sgstAmount: toNumber(n.sgstAmount),
      igstAmount: toNumber(n.igstAmount),
      discountAmount: toNumber(n.discountAmount),
      roundOff: toNumber(n.roundOff),
      total: toNumber(n.total),
      allocations: n.allocations.map((a) => ({ billId: a.billId, ref: a.ref, amount: toNumber(a.amount), source: a.source, at: a.createdAt.toISOString() })),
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
      einvoiceStatus: !n.cnNo ? null : document?.status ?? (n.customer.gstin && n.tallyMasterId === null ? 'PENDING' : 'NOT_APPLICABLE'),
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
      fromTally: n.tallyMasterId !== null,
      tallyMasterId: n.tallyMasterId,
      tallyVoucherNo: n.tallyVoucherNo,
      tallyBroughtInAt: n.tallyBroughtInAt?.toISOString() ?? null,
    };
  }
}
