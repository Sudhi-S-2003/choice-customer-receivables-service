import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BankAccount, ContraType, ContraVoucher, ExpenseHead, MdCashVoucher, OfficeCashKind, PettyVoucher, PettyVoucherStatus, Prisma, RecordOrigin } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { CUSTOMER_AUDIT_ACTIONS, DOCUMENT_SERIES, ERROR_CODES, KAFKA_EVENTS, KAFKA_TOPICS, TALLY_BRING_IN, TALLY_KINDS, TALLY_REQUEST } from '../../common/constants/business.constants';
import { TallyStateReaderService } from '../../infrastructure/readers/tally-state-reader.service';
import { NumberedBy, TallyNumberingReaderService } from '../../infrastructure/readers/tally-numbering-reader.service';
import { WithdrawTallyRequestDto } from '../../common/dto/tally-request.dto';
import {
  appliesAtOnce,
  assertWithdrawable,
  cancelFinal,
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
import { assertSameBringIn, bringInRefused, broughtInNo, NumberHolder, originColumns, runBringIn, tallyRefs, tallyVoucherText, voucherInstant } from '../../common/utils/tally-bring-in.util';
import { TallyBringInDto } from '../../common/dto/tally-bring-in.dto';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { dec, formatInr, toNumber } from '../../common/utils/money.util';
import { businessDateOf, fromDbDate, toDbDate } from '../../common/utils/date.util';
import { nextYearlyNo } from '../../common/utils/document-sequence.util';
import { financialYearOf } from '../../common/utils/financial-year.util';
import { seriesNumberedBy, voucherText } from '../../common/utils/voucher-number.util';
import { maskBankName } from '../../common/utils/mask.util';
import { BOOK_TX_OPTIONS, OfficeCashBookService } from './office-cash-book.service';
import { COUNT_CAP } from '../../common/dto/bounded-list';
import { cursorPage, decodeCursor } from '../../common/dto/cursor';
import { cursorInstant } from '../../common/dto/cursor-instant';
import { dateRange } from '../../common/dto/list-query';
import {
  ApprovePettyDto,
  CashToMdDto,
  ContraDto,
  OfficeCashEntriesQueryDto,
  RaisePettyDto,
  RejectPettyDto,
  ReverseVoucherDto,
  SaveBankDto,
  SaveHeadDto,
  SaveListItemDto,
  TallyCashLineDto,
  TallyContraDto,
  TallyMdDto,
  TallyPettyDto,
} from './dto/office-cash.dto';

type Tx = Prisma.TransactionClient;
type AuditRefs = Record<string, string | number | boolean | null>;

const BOOK_ROWS = 200;

/**
 * Lines newest first, each with the balance after it. The first line's balance is `after`, what the book held after that
 * line; each older line's is the newer line's balance less what the newer line moved. No window over the whole book.
 */
function withRunningBalance(newestFirst: Omit<BookRow, 'balance'>[], after: Prisma.Decimal): BookRow[] {
  let balance = after;
  return newestFirst.map((r) => {
    const row = { ...r, balance };
    balance = balance.minus(r.cashIn).plus(r.cashOut);
    return row;
  });
}

// The largest seq a bigint holds
const MAX_SEQ = 9_223_372_036_854_775_807n;

/**
 * The book's lines as a page: the cursor's id part is the last line's seq, then what the book held before that line, which is the
 * balance after the next one. A page so reads its own lines only, and no sum of the newer ones. The balance is the caller's word, like
 * the rest of a cursor: it only shows on the lines of the page it starts.
 */
function bookPage(rows: BookRow[], limit: number) {
  return cursorPage(
    rows.map((row) => ({ id: `${row.seq}:${row.balance.minus(row.cashIn).plus(row.cashOut).toFixed(2)}`, row })),
    limit,
    'at',
    'desc',
    (x) => x.row.at.toISOString(),
  );
}

/** Where a page of the book starts: 400 INVALID_CURSOR for anything bookPage does not write. */
function bookPosition(cursor: string): { at: string; seq: string; balance: Prisma.Decimal } {
  const position = decodeCursor(cursor, 'at', 'desc');
  const at = cursorInstant(position.value);
  const parts = /^(\d{1,19}):(-?\d{1,12}\.\d{2})$/.exec(position.id);
  if (!at || !parts || BigInt(parts[1]) > MAX_SEQ) throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
  return { at: at.toISOString(), seq: parts[1], balance: dec(parts[2]) };
}
const VOUCHER_ROWS = 100;
const LIST_ROWS = 500;

export const OFFICE_CASH_KIND_LABEL: Record<OfficeCashKind, string> = {
  OPENING: 'Opening balance',
  COUNTER_CLOSING: 'Counter closing',
  CASH_TO_MD: 'Cash to MD',
  BANK_DEPOSIT: 'Deposited to bank',
  BANK_WITHDRAWAL: 'Withdrawn from bank',
  PETTY_CASH: 'Petty cash',
  CREDIT_NOTE_REFUND: 'Credit note refund',
  FROM_TALLY: 'Entered in Tally',
};

export const CONTRA_TYPE_LABEL: Record<ContraType, string> = { DEPOSIT: 'Cash deposited to bank', WITHDRAWAL: 'Cash withdrawn from bank', BANK_TO_BANK: 'Bank to bank' };

export const PETTY_STATUS_LABEL: Record<PettyVoucherStatus, string> = { AWAITING_APPROVAL: 'Awaiting approval', PAID: 'Paid', REJECTED: 'Rejected', REVERSED: 'Reversed' };

interface BookRow {
  id: string;
  seq: bigint;
  at: Date;
  date: Date;
  kind: OfficeCashKind;
  ref: string;
  cashIn: Prisma.Decimal;
  cashOut: Prisma.Decimal;
  balance: Prisma.Decimal;
  narration: string;
  actorId: string;
  closingId: string | null;
  voucherId: string | null;
  creditNoteId: string | null;
  reversesEntryId: string | null;
}

/** The vouchers a Tally entry is brought in as: their series, and their name in a refusal. */
const TALLY_VOUCHERS = {
  MD: { series: DOCUMENT_SERIES.CASH_TO_MD, label: 'cash to the MD voucher' },
  PETTY: { series: DOCUMENT_SERIES.PETTY_CASH, label: 'petty cash voucher' },
  CONTRA: { series: DOCUMENT_SERIES.CONTRA, label: 'Contra voucher' },
} as const;
type TallyVoucherKind = keyof typeof TALLY_VOUCHERS;

type ContraWithBanks = ContraVoucher & { fromBank: BankAccount | null; toBank: BankAccount | null };
type PettyWithHead = PettyVoucher & { head: ExpenseHead };

type FoundVoucher =
  | { voucherType: 'MD'; row: MdCashVoucher }
  | { voucherType: 'CONTRA'; row: ContraVoucher }
  | { voucherType: 'PETTY'; row: PettyVoucher };

export type OfficeVoucherType = FoundVoucher['voucherType'];

/** Each voucher's tally-sync job kind (v_tally_document_states' ref, the outcome event's kind). 0.2.0 piece 13a */
export const VOUCHER_TALLY_KIND: Record<OfficeVoucherType, string> = { MD: TALLY_KINDS.CASH_TO_MD, CONTRA: TALLY_KINDS.CONTRA, PETTY: TALLY_KINDS.PETTY_CASH };

/** A voucher a route may still change: no request waiting for Tally, and its cancel neither confirmed nor sent (F-c). */
const OPEN_FOR_CHANGE = { tallyRequest: null, tallyCancelFinal: { not: true } };

interface ListRow {
  id: string;
  name: string;
  active: boolean;
  tallyName: string | null;
  group?: string | null;
}

/** What a save writes: the name, whether in use, and the Tally names Tally posts by (group for heads only). */
interface ListFields {
  name: string;
  active: boolean;
  tallyName: string | null;
  group?: string | null;
}

/** A bank list or expense head list: the same rules over two tables. */
interface ListTable<T extends ListRow> {
  label: string;
  action: string;
  notFound: string;
  hasGroup: boolean;
  byId(id: string): Promise<T | null>;
  byKey(key: string): Promise<T | null>;
  create(tx: Tx, fields: ListFields, key: string): Promise<T>;
  update(tx: Tx, id: string, fields: ListFields): Promise<T>;
  view(row: T): unknown;
}

const isUniqueOn = (err: unknown, field: string) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && String(err.meta?.target).includes(field);

const isUnique = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

const firstName = (names: Map<string, string>, id: string | null) => (id ? names.get(id)?.split(' (')[0] ?? id : '');

/** Everyone a voucher names, for their names. */
const voucherPeople = (vouchers: { createdBy: string; decidedBy?: string | null; reversedBy: string | null }[]) => vouchers.flatMap((v) => [v.createdBy, v.decidedBy ?? '', v.reversedBy ?? '']);

const notInUse = (row: ListRow) => `${maskBankName(row.name)}${row.active ? '' : ' (not in use)'}`;

/** For the audit line: a bank's Tally ledger can hold its account number too, so it is masked like the name. */
const tallyPart = (row: Pick<ListRow, 'tallyName' | 'group'>) =>
  `${row.tallyName ? `Tally ledger ${maskBankName(row.tallyName)}` : 'no Tally ledger'}${row.group ? ` under ${row.group}` : ''}`;

/**
 * Office cash: vouchers on the book (cash to the MD, Contra, petty cash), their reversal, and the bank and expense head
 * lists. All the cash moves through OfficeCashBookService, in the same transaction as the voucher.
 * Tally: cash to the MD is a Payment (Dr the MD's ledger, Cr office cash); a deposit is a Contra (Dr bank, Cr cash);
 * a withdrawal the reverse; a petty voucher is a Payment (Dr the expense ledger, Cr cash).
 */
@Injectable()
export class OfficeCashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: OfficeCashBookService,
    private readonly settings: ComplianceSettingsReaderService,
    private readonly staff: StaffReaderService,
    private readonly outbox: OutboxService,
    // tally-sync's state of a voucher (0.2.0 piece 13a). A test that builds the service by hand may leave it out: every voucher is then
    // treated as never sent, as before this piece
    private readonly tally?: TallyStateReaderService,
    // Who numbers the CMD, CTR and PCV series (0.2.0 step 4-3): only where a series is the ERP's is a number minted; elsewhere the
    // voucher is saved unnumbered and takes Tally's (TallyNumbersService). A test that builds the service by hand without it saves unnumbered
    private readonly numbering?: TallyNumberingReaderService,
  ) {}

  /** Who numbers this company's series: read once per request, before the transaction (another database). */
  private seriesNumbering(companyId: string, seriesKey: string): Promise<NumberedBy> {
    return seriesNumberedBy(this.numbering, companyId, seriesKey);
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /** GET /office-cash: the balance, the latest lines with their running balance, the day's movements and the vouchers. */
  async overview(companyId: string, now = new Date()) {
    const today = businessDateOf(now);
    const { pettyCashLimit, officeCashLedger, mdCashLedger } = await this.settings.getSettings(companyId);
    // One snapshot: the balance and the rows must agree even while vouchers post
    const [book, newest, todays, pettyRows, waitingRows, mdRows, contraRows, banks, heads] = await this.prisma.$transaction(
      [
        this.prisma.officeCashBook.findUnique({ where: { companyId }, select: { balance: true } }),
        // The newest lines only, on [companyId, at, seq]; one more than shown says whether older lines exist
        this.prisma.$queryRaw<BookRow[]>`
          SELECT e.id, e.seq, e.at, e.date, e.kind::text AS kind, e.ref, e."cashIn", e."cashOut", e.narration, e."actorId", e."closingId", e."voucherId", e."creditNoteId", e."reversesEntryId"
            FROM office_cash_entries e
           WHERE e."companyId" = ${companyId}
           ORDER BY e.at DESC, e.seq DESC
           LIMIT ${BOOK_ROWS + 1}`,
        this.prisma.officeCashEntry.aggregate({ where: { companyId, date: toDbDate(today) }, _sum: { cashIn: true, cashOut: true } }),
        // The newest vouchers, each on its own index (companyId, [status,] createdAt, id); one more than shown says whether older ones exist
        this.prisma.pettyVoucher.findMany({ where: { companyId }, include: { head: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: VOUCHER_ROWS + 1 }),
        this.prisma.pettyVoucher.findMany({ where: { companyId, status: PettyVoucherStatus.AWAITING_APPROVAL }, include: { head: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: VOUCHER_ROWS + 1 }),
        this.prisma.mdCashVoucher.findMany({ where: { companyId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: VOUCHER_ROWS + 1 }),
        this.prisma.contraVoucher.findMany({ where: { companyId }, include: { fromBank: true, toBank: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: VOUCHER_ROWS + 1 }),
        this.prisma.bankAccount.findMany({ where: { companyId }, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: LIST_ROWS }),
        this.prisma.expenseHead.findMany({ where: { companyId }, orderBy: [{ sampledCount: 'desc' }, { name: 'asc' }, { id: 'asc' }], take: LIST_ROWS }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const petty = pettyRows.slice(0, VOUCHER_ROWS);
    const pettyWaiting = waitingRows.slice(0, VOUCHER_ROWS);
    const mdVouchers = mdRows.slice(0, VOUCHER_ROWS);
    const contras = contraRows.slice(0, VOUCHER_ROWS);
    const newestPage = bookPage(withRunningBalance(newest, dec(book?.balance)), BOOK_ROWS);
    const rows = newestPage.items.map((x) => x.row);
    const hasMore = newestPage.nextCursor !== null;
    const names = await this.staff.namesOf([...rows.map((r) => r.actorId), ...voucherPeople([...petty, ...pettyWaiting, ...mdVouchers, ...contras])]);

    return {
      balance: toNumber(book?.balance),
      today,
      inToday: toNumber(todays._sum.cashIn),
      outToday: toNumber(todays._sum.cashOut),
      pettyLimit: toNumber(pettyCashLimit),
      ledgers: { office: officeCashLedger, md: mdCashLedger },
      rows: rows.map((r) => this.bookRowView(r, names)),
      // The lines in rows; the whole book is no longer counted. hasMore and nextCursor lead to GET /office-cash/entries
      entries: rows.length,
      hasMore,
      nextCursor: newestPage.nextCursor,
      petty: petty.map((v) => this.pettyView(v, names)),
      pettyWaiting: pettyWaiting.map((v) => this.pettyView(v, names)),
      mdVouchers: mdVouchers.map((v) => this.mdView(v, names)),
      contras: contras.map((v) => this.contraView(v, names)),
      // True: older vouchers than these exist; their book lines are read by GET /office-cash/entries (the per-kind histories were
      // removed in 0.2.0 step 5-13)
      capped: {
        petty: pettyRows.length > VOUCHER_ROWS,
        pettyWaiting: waitingRows.length > VOUCHER_ROWS,
        mdVouchers: mdRows.length > VOUCHER_ROWS,
        contras: contraRows.length > VOUCHER_ROWS,
      },
      banks: banks.map((b) => this.bankView(b)),
      heads: heads.map((h) => this.headView(h)),
    };
  }

  /**
   * GET /office-cash/entries: the book newest first, by keyset on (at, seq), so lines older than the overview's 200 can be
   * read. The first page's balances count back from the stored balance, in one snapshot so the balance and the lines agree; a
   * later page's from the balance its cursor carries (bookPage), so it reads its own lines only, whatever its depth.
   * from and to narrow the lines, not the balance: with `to` the first page starts from what the book held at the end of that day,
   * the stored balance less what every later line moved. No balance is stored by day, so that sum reads the later lines, from
   * [companyId, at, cashIn, cashOut] alone.
   */
  async entries(companyId: string, query: OfficeCashEntriesQueryDto) {
    const limit = query.limit ?? 25;
    const range = dateRange(query.from, query.to);
    const since = range?.gte ? Prisma.sql`AND e.at >= ${range.gte.toISOString()}::timestamptz` : Prisma.empty;
    const until = range?.lt ? Prisma.sql`AND e.at < ${range.lt.toISOString()}::timestamptz` : Prisma.empty;
    let newestFirst: BookRow[];
    if (query.cursor !== undefined) {
      const after = bookPosition(query.cursor);
      // A cursor from past `to`: the balance it carries is not the one at the end of that day
      if (range?.lt && new Date(after.at) >= range.lt) throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'This cursor was made for other dates' });
      const lines = await this.prisma.$queryRaw<BookRow[]>`
        SELECT e.id, e.seq, e.at, e.date, e.kind::text AS kind, e.ref, e."cashIn", e."cashOut", e.narration, e."actorId", e."closingId", e."voucherId", e."creditNoteId", e."reversesEntryId"
          FROM office_cash_entries e
         WHERE e."companyId" = ${companyId} AND (e.at, e.seq) < (${after.at}::timestamptz, ${after.seq}::bigint) ${since}
         ORDER BY e.at DESC, e.seq DESC
         LIMIT ${limit + 1}`;
      newestFirst = withRunningBalance(lines, after.balance);
    } else {
      const [book, lines, later] = await this.prisma.$transaction(
        [
          this.prisma.officeCashBook.findUnique({ where: { companyId }, select: { balance: true } }),
          this.prisma.$queryRaw<BookRow[]>`
            SELECT e.id, e.seq, e.at, e.date, e.kind::text AS kind, e.ref, e."cashIn", e."cashOut", e.narration, e."actorId", e."closingId", e."voucherId", e."creditNoteId", e."reversesEntryId"
              FROM office_cash_entries e
             WHERE e."companyId" = ${companyId} ${since} ${until}
             ORDER BY e.at DESC, e.seq DESC
             LIMIT ${limit + 1}`,
          this.prisma.$queryRaw<{ moved: Prisma.Decimal | null }[]>`
            SELECT SUM(e."cashIn" - e."cashOut") AS moved FROM office_cash_entries e
             WHERE e."companyId" = ${companyId} AND ${range?.lt ? Prisma.sql`e.at >= ${range.lt.toISOString()}::timestamptz` : Prisma.sql`FALSE`}`,
        ],
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
      newestFirst = withRunningBalance(lines, dec(book?.balance).minus(dec(later[0]?.moved)));
    }
    const page = bookPage(newestFirst, limit);
    const rows = page.items.map((x) => x.row);
    const names = await this.staff.namesOf(rows.map((r) => r.actorId));
    return { items: rows.map((r) => this.bookRowView(r, names)), pagination: page.pagination, nextCursor: page.nextCursor };
  }

  /**
   * GET /office-cash/petty/waiting-count: the petty vouchers awaiting approval, for the menu's badge (0.2.0): one statement on
   * [companyId, status, createdAt, id], LIMIT 1001 in the subquery, so `count` stops at 1,000 and `capped` says there are more.
   */
  async pettyWaitingCount(companyId: string): Promise<{ count: number; capped: boolean }> {
    const [row] = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM (
        SELECT 1 FROM petty_vouchers WHERE "companyId" = ${companyId} AND status = 'AWAITING_APPROVAL' LIMIT ${COUNT_CAP + 1}
      ) t`;
    const n = Number(row?.n ?? 0);
    return { count: Math.min(n, COUNT_CAP), capped: n > COUNT_CAP };
  }

  // GET /office-cash/petty, /cash-to-md and /contra (every voucher of a kind, by page) were removed in 0.2.0 step 5-13 (API-CLEANUP
  // section 4, D2-51): the overview's latest vouchers and /entries are what the web reads

  /** GET /office-cash/lists */
  async lists(companyId: string) {
    const [banks, heads] = await Promise.all([
      this.prisma.bankAccount.findMany({ where: { companyId }, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: LIST_ROWS }),
      this.prisma.expenseHead.findMany({ where: { companyId }, orderBy: [{ sampledCount: 'desc' }, { name: 'asc' }, { id: 'asc' }], take: LIST_ROWS }),
    ]);
    return { banks: banks.map((b) => this.bankView(b)), heads: heads.map((h) => this.headView(h)) };
  }

  // ---------------------------------------------------------------------------
  // Vouchers
  // ---------------------------------------------------------------------------

  /** POST /office-cash/cash-to-md: a Payment to the MD's ledger, any time, any amount the office holds. */
  async cashToMd(companyId: string, user: RequestUser, dto: CashToMdDto) {
    const amount = dec(dto.amount);
    const find = async () => {
      const row = await this.prisma.mdCashVoucher.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } } });
      return row && this.sameRequest(row.createdBy === user.id && row.amount.equals(amount), row);
    };
    const row = await this.once(find, async () => {
      const { officeCashLedger, mdCashLedger } = await this.settings.getSettings(companyId);
      const numberedBy = await this.seriesNumbering(companyId, DOCUMENT_SERIES.CASH_TO_MD);
      return this.prisma.$transaction(async (tx) => {
        // One instant for its number's year, its createdAt and its financial year (0.2.0 step 5-2)
        const at = new Date();
        const voucherNo = numberedBy === 'ERP' ? await nextYearlyNo(tx, DOCUMENT_SERIES.CASH_TO_MD, companyId, at) : null;
        const voucher = await tx.mdCashVoucher.create({
          data: { companyId, voucherNo, amount, note: dto.note || null, debitLedger: mdCashLedger, creditLedger: officeCashLedger, sourceRequestId: dto.sourceRequestId, createdBy: user.id, createdAt: at, fy: financialYearOf(at) },
        });
        const { balance } = await this.book.draw(
          tx,
          { companyId, kind: OfficeCashKind.CASH_TO_MD, ref: voucherNo, amount, narration: voucher.note ?? 'Cash taken by the MD', actorId: user.id, voucherId: voucher.id },
          'cash to the MD',
        );
        await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CASH_TO_MD, `${voucherText(voucherNo)}: ${formatInr(amount)} to the MD (Payment: ${mdCashLedger}, from ${officeCashLedger}); office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo });
        return voucher;
      }, BOOK_TX_OPTIONS);
    });
    return this.mdRow(row);
  }

  /** POST /office-cash/contra: cash deposited to a bank, cash withdrawn from a bank, or bank to bank. */
  async recordContra(companyId: string, user: RequestUser, dto: ContraDto) {
    const amount = dec(dto.amount);
    const find = async () => {
      const row = await this.prisma.contraVoucher.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } } });
      return row && this.sameRequest(row.createdBy === user.id && row.amount.equals(amount) && row.type === dto.type, row);
    };
    const row = await this.once(find, async () => {
      const from = dto.type === ContraType.DEPOSIT ? null : await this.findBank(companyId, dto.fromBankId, 'it comes from');
      const to = dto.type === ContraType.WITHDRAWAL ? null : await this.findBank(companyId, dto.toBankId, 'it goes to');
      if (from && to && from.id === to.id) {
        throw new BadRequestException({ error: ERROR_CODES.SAME_BANK, message: 'Choose two different banks.' });
      }
      const fromName = maskBankName(from?.name);
      const toName = maskBankName(to?.name);
      const reference = dto.reference || null;
      const numberedBy = await this.seriesNumbering(companyId, DOCUMENT_SERIES.CONTRA);
      return this.prisma.$transaction(async (tx) => {
        // One instant for its number's year, its createdAt and its financial year (0.2.0 step 5-2)
        const at = new Date();
        const voucherNo = numberedBy === 'ERP' ? await nextYearlyNo(tx, DOCUMENT_SERIES.CONTRA, companyId, at) : null;
        const voucher = await tx.contraVoucher.create({
          data: { companyId, voucherNo, type: dto.type, fromBankId: from?.id ?? null, toBankId: to?.id ?? null, amount, reference, note: dto.note || null, sourceRequestId: dto.sourceRequestId, createdBy: user.id, createdAt: at, fy: financialYearOf(at) },
        });
        const refs = { voucherId: voucher.id, voucherNo };
        const line = { companyId, ref: voucherNo, amount, actorId: user.id, voucherId: voucher.id };
        let route: string;
        let balance: Prisma.Decimal;
        if (dto.type === ContraType.DEPOSIT) {
          route = `office cash → ${toName}`;
          ({ balance } = await this.book.draw(tx, { ...line, kind: OfficeCashKind.BANK_DEPOSIT, narration: `Deposited to ${toName}` }, `a deposit to ${toName}`));
        } else if (dto.type === ContraType.WITHDRAWAL) {
          route = `${fromName} → office cash`;
          ({ balance } = await this.book.receive(tx, { ...line, kind: OfficeCashKind.BANK_WITHDRAWAL, narration: `Withdrawn from ${fromName}` }));
        } else {
          // Bank balances are not modelled: bank to bank moves no office cash, so no book line
          route = `${fromName} → ${toName}`;
          balance = await this.book.balance(tx, companyId);
        }
        await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CONTRA, `${voucherText(voucherNo)}: ${formatInr(amount)} ${route}${reference ? ` (${maskBankName(reference)})` : ''}; office cash now ${formatInr(balance)}`, refs);
        return voucher;
      }, BOOK_TX_OPTIONS);
    });
    return this.contraRow(row);
  }

  /** POST /office-cash/petty: paid at once up to the limit, above it the voucher waits for the supervisor. */
  async raisePetty(companyId: string, user: RequestUser, dto: RaisePettyDto) {
    // Billing's own act: the supervisor's wildcard does not stand in for it, as the demo's role check
    if (!(user.permissions ?? []).includes(PERMISSIONS.PETTY_CASH_RAISE)) {
      throw new ForbiddenException({ error: ERROR_CODES.BILLING_ONLY, message: 'Only billing raises petty cash vouchers.' });
    }
    const amount = dec(dto.amount);
    const find = async () => {
      const row = await this.prisma.pettyVoucher.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } } });
      return row && this.sameRequest(row.createdBy === user.id && row.amount.equals(amount) && row.headId === dto.headId, row);
    };
    const row = await this.once(find, async () => {
      const head = await this.prisma.expenseHead.findFirst({ where: { id: dto.headId, companyId } });
      if (!head) {
        throw new NotFoundException({ error: ERROR_CODES.HEAD_NOT_FOUND, message: `Expense head ${dto.headId} does not exist` });
      }
      if (!head.active) {
        throw new ConflictException({ error: ERROR_CODES.HEAD_INACTIVE, message: `${head.name} is no longer in use.` });
      }
      const { pettyCashLimit } = await this.settings.getSettings(companyId);
      const waits = amount.gt(pettyCashLimit);
      const numberedBy = await this.seriesNumbering(companyId, DOCUMENT_SERIES.PETTY_CASH);
      return this.prisma.$transaction(async (tx) => {
        // One instant for its number's year, its createdAt, its paidAt when paid at once, and its financial year (0.2.0 step 5-2: of the
        // date Tally files it under, paidAt, else when raised; a voucher that waits moves to its payment's year when approved)
        const at = new Date();
        const voucherNo = numberedBy === 'ERP' ? await nextYearlyNo(tx, DOCUMENT_SERIES.PETTY_CASH, companyId, at) : null;
        const voucher = await tx.pettyVoucher.create({
          data: {
            companyId,
            voucherNo,
            headId: head.id,
            paidTo: dto.paidTo,
            amount,
            note: dto.note || null,
            status: waits ? PettyVoucherStatus.AWAITING_APPROVAL : PettyVoucherStatus.PAID,
            paidAt: waits ? null : at,
            sourceRequestId: dto.sourceRequestId,
            createdBy: user.id,
            createdAt: at,
            fy: financialYearOf(at),
          },
        });
        if (waits) {
          // Moves nothing yet, and the approval checks the balance again: a voucher waiting can lose out to other payments
          await this.book.assertHolds(tx, companyId, amount, head.name);
          // The supervisor's alert. Through the outbox, so it leaves only if this voucher commits
          await this.outbox.add(tx, {
            topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
            key: voucher.id,
            headers: { eventType: KAFKA_EVENTS.PETTY_RAISED },
            value: {
              eventType: KAFKA_EVENTS.PETTY_RAISED,
              voucherId: voucher.id,
              voucherNo,
              companyId,
              headName: head.name,
              paidTo: voucher.paidTo,
              amount: toNumber(amount),
              actorId: user.id,
              timestamp: voucher.createdAt.toISOString(),
            },
          });
          await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.PETTY_RAISED, `${voucherText(voucherNo)}: ${formatInr(amount)} to ${voucher.paidTo} (${head.name}) is above billing's ${formatInr(pettyCashLimit)} limit; waiting for the supervisor`, { voucherId: voucher.id, voucherNo });
        } else {
          await this.pay(tx, companyId, user, voucher, head, '');
        }
        return voucher;
      }, BOOK_TX_OPTIONS);
    });
    return this.pettyRow(row);
  }

  /** POST /office-cash/petty/:id/approve: pays it from office cash. Someone can't approve their own voucher. */
  async approvePetty(companyId: string, user: RequestUser, id: string, dto: ApprovePettyDto) {
    const voucher = await this.findPetty(companyId, id);
    if (voucher.decisionRequestId === dto.sourceRequestId) return this.pettyRow(voucher);
    this.assertWaiting(voucher);
    if (voucher.createdBy === user.id) {
      throw new ForbiddenException({ error: ERROR_CODES.SELF_APPROVAL, message: 'You cannot approve a voucher you raised.' });
    }
    const note = dto.note || null;
    const decided = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      // Paid now: its financial year moves to the payment's (0.2.0 step 5-2), the date Tally files it under, before Tally can number it
      const data = { status: PettyVoucherStatus.PAID, decidedBy: user.id, decidedAt: now, decisionNote: note, decisionRequestId: dto.sourceRequestId, paidAt: now, fy: financialYearOf(now) };
      const repeat = await this.decide(tx, companyId, voucher, dto.sourceRequestId, data);
      if (repeat) return repeat;
      const head = await tx.expenseHead.findUniqueOrThrow({ where: { id: voucher.headId } });
      const approver = user.name?.split(' (')[0] || user.id;
      await this.pay(tx, companyId, user, voucher, head, `; approved by ${approver}${note ? `: ${note}` : ''}`);
      return tx.pettyVoucher.findUniqueOrThrow({ where: { id: voucher.id } });
    }, BOOK_TX_OPTIONS);
    return this.pettyRow(decided);
  }

  /** POST /office-cash/petty/:id/reject: needs a note, and no cash moves. */
  async rejectPetty(companyId: string, user: RequestUser, id: string, dto: RejectPettyDto) {
    const voucher = await this.findPetty(companyId, id);
    if (voucher.decisionRequestId === dto.sourceRequestId) return this.pettyRow(voucher);
    this.assertWaiting(voucher);
    const decided = await this.prisma.$transaction(async (tx) => {
      const data = { status: PettyVoucherStatus.REJECTED, decidedBy: user.id, decidedAt: new Date(), decisionNote: dto.note, decisionRequestId: dto.sourceRequestId };
      const repeat = await this.decide(tx, companyId, voucher, dto.sourceRequestId, data);
      if (repeat) return repeat;
      await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.PETTY_REJECTED, `${voucherText(voucher.voucherNo)} rejected, no cash paid: ${dto.note}`, { voucherId: voucher.id, voucherNo: voucher.voucherNo });
      return tx.pettyVoucher.findUniqueOrThrow({ where: { id: voucher.id } });
    }, BOOK_TX_OPTIONS);
    return this.pettyRow(decided);
  }

  /**
   * POST /office-cash/:id/reverse (added to the demo). Posts the opposite line under the same number and deletes nothing.
   * A withdrawal's reversal takes cash back out, so it can be refused with 409 OFFICE_CASH_SHORT. Bank to bank has no line:
   * the voucher is only marked. The voucher is marked first, so of two reversals only one goes on to touch the book.
   *
   * 0.2.0 piece 13a (D2-49 amended): a voucher that may be in Tally (tally-sync's v_tally_document_states: waiting or in Tally, or
   * not readable) is not reversed here: the Cancel is recorded as requested (tallyRequest CANCEL, who, when, why), the view tally-sync
   * reads shows it cancelled, and Tally's confirmed outcome reverses it (applyTallyOutcome). Only a voucher that never reached Tally
   * is reversed at once. A reversed voucher, or one whose cancel was confirmed or sent, refuses with 409 CANCEL_FINAL (F-c).
   */
  async reverse(companyId: string, user: RequestUser, id: string, dto: ReverseVoucherDto) {
    const found = await this.findVoucher(companyId, id);
    if (!found) {
      throw new NotFoundException({ error: ERROR_CODES.VOUCHER_NOT_FOUND, message: `Voucher ${id} does not exist` });
    }
    // A repeat of the same reversal: done, or still waiting for Tally
    if (found.row.reversalRequestId === dto.sourceRequestId) return this.voucherView(found);
    const { voucherNo, origin } = found.row;
    if (found.row.reversedAt || found.row.tallyCancelFinal) throw cancelFinal(voucherNo ?? 'This voucher');
    if (found.row.tallyRequest) throw requestOpen(voucherNo ?? 'This voucher', found.row.tallyRequest);
    if (found.voucherType === 'PETTY' && found.row.status !== PettyVoucherStatus.PAID) {
      throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: `${voucherText(voucherNo, origin)} was not paid: there is nothing to reverse.` });
    }

    const state = await tallyStateOf(this.tally, companyId, VOUCHER_TALLY_KIND[found.voucherType], id, found.row.origin === RecordOrigin.TALLY);
    if (!appliesAtOnce(state)) return this.requestCancel(companyId, user, found, dto);

    return this.prisma.$transaction(async (tx) => {
      const marked = await this.markReversed(tx, found.voucherType, companyId, id, { reversedBy: user.id, reversedAt: new Date(), reversalReason: dto.reason, reversalRequestId: dto.sourceRequestId }, OPEN_FOR_CHANGE);
      if (marked !== 1) {
        const now = await this.findVoucher(companyId, id, tx);
        if (now?.row.reversalRequestId === dto.sourceRequestId) return this.voucherView(now);
        if (now?.row.tallyRequest && !now.row.reversedAt) throw requestOpen(voucherNo ?? 'This voucher', now.row.tallyRequest);
        throw cancelFinal(voucherNo ?? 'This voucher');
      }
      const detail = await this.reverseBookLine(tx, companyId, id, voucherText(voucherNo, origin), dto.reason, user.id);
      await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.OFFICE_CASH_REVERSED, `${voucherText(voucherNo, origin)} reversed, ${detail}: ${dto.reason}`, { voucherId: id, voucherNo });
      const now = await this.findVoucher(companyId, id, tx);
      return this.voucherView(now!);
    }, BOOK_TX_OPTIONS);
  }

  /** The Cancel recorded as requested: nothing else changes until Tally answers. Of two racing requests one is recorded. */
  private async requestCancel(companyId: string, user: RequestUser, found: FoundVoucher, dto: ReverseVoucherDto) {
    const { id, voucherNo, origin } = found.row;
    return this.prisma.$transaction(async (tx) => {
      const data = { ...requestData(TALLY_REQUEST.CANCEL, user.id, dto.reason), reversalRequestId: dto.sourceRequestId };
      const marked = await this.updateVoucher(tx, found.voucherType, { id, companyId, ...OPEN_FOR_CHANGE }, data);
      if (marked !== 1) {
        const now = await this.findVoucher(companyId, id, tx);
        if (now?.row.reversalRequestId === dto.sourceRequestId) return this.voucherView(now);
        if (now?.row.tallyRequest && !now.row.reversedAt) throw requestOpen(voucherNo ?? 'This voucher', now.row.tallyRequest);
        throw cancelFinal(voucherNo ?? 'This voucher');
      }
      await this.audit(
        tx,
        companyId,
        user,
        CUSTOMER_AUDIT_ACTIONS.OFFICE_CASH_CANCEL_REQUESTED,
        `${voucherText(voucherNo, origin)}: reversal requested, it waits for Tally to cancel the voucher (no office cash moves until then): ${dto.reason}`,
        { voucherId: id, voucherNo },
      );
      const now = await this.findVoucher(companyId, id, tx);
      return this.voucherView(now!);
    }, BOOK_TX_OPTIONS);
  }

  /**
   * POST /office-cash/:id/tally-request/withdraw (0.2.0 piece 13a): takes back a reversal that waits for Tally, while tally-sync has
   * not handed the Cancel to Tally (409 TALLY_REQUEST_SENT after; 503 when tally-sync cannot be read). The view goes back, so
   * tally-sync drops the Cancel it had not sent.
   */
  async withdrawRequest(companyId: string, user: RequestUser, id: string, dto: WithdrawTallyRequestDto) {
    const found = await this.findVoucher(companyId, id);
    if (!found) throw new NotFoundException({ error: ERROR_CODES.VOUCHER_NOT_FOUND, message: `Voucher ${id} does not exist` });
    const what = found.row.voucherNo ?? 'This voucher';
    if (!found.row.tallyRequest || found.row.reversedAt) throw noRequest(what);
    await assertWithdrawable(this.tally, companyId, VOUCHER_TALLY_KIND[found.voucherType], id, what);
    return this.prisma.$transaction(async (tx) => {
      const cleared = await this.updateVoucher(tx, found.voucherType, { id, companyId, reversedAt: null, tallyRequest: found.row.tallyRequest }, { tallyRequest: null, reversalRequestId: null });
      if (cleared !== 1) throw noRequest(what);
      await this.audit(
        tx,
        companyId,
        user,
        CUSTOMER_AUDIT_ACTIONS.OFFICE_CASH_TALLY_REQUEST_WITHDRAWN,
        `${what}: the reversal waiting for Tally was withdrawn; the voucher stands${dto.note ? `: ${dto.note}` : ''}`,
        { voucherId: id, voucherNo: found.row.voucherNo },
      );
      const now = await this.findVoucher(companyId, id, tx);
      return this.voucherView(now!);
    }, BOOK_TX_OPTIONS);
  }

  /**
   * tally-sync's outcome of a voucher's Cancel (tally-sync-events, contract 1b), in one transaction and once per event:
   *  - cancelled (Tally shows it cancelled, or its Create was withdrawn with the cancel): reversed as the route would have, the
   *    request closed, tallyCancelFinal set. Applied even with no open request: the ERP follows Tally.
   *  - refused: the request closed with the reason; the voucher stands. A refusal after the cancel was handed to Tally (cancelSent)
   *    sets tallyCancelFinal: never a new request (F-c). No open request: ignored.
   *  - altered: a voucher here is never altered under this rule: ignored.
   * A failure (office cash short for a withdrawal's reversal) throws, and the consumer parks the event with an alert.
   */
  async applyTallyOutcome(event: TallyOutcomeEvent, voucherType: FoundVoucher['voucherType']) {
    const found = await this.findVoucherOf(this.prisma, voucherType, event.companyId, event.docId);
    if (!found || found.row.tallyOutcomeEventId === event.eventId) return;
    const { id, voucherNo, origin } = found.row;
    const companyId = event.companyId;
    const once = { id, companyId, ...notYetApplied(event.eventId) };

    if (isRefused(event)) {
      if (!found.row.tallyRequest || found.row.reversedAt) return;
      await this.prisma.$transaction(async (tx) => {
        const reason = refusalText(event);
        const closed = await this.updateVoucher(tx, voucherType, { ...once, reversedAt: null, tallyRequest: { not: null } }, {
          tallyRequest: null,
          tallyRefusal: reason,
          tallyRefusedAt: new Date(),
          reversalRequestId: null,
          tallyOutcomeEventId: event.eventId,
          ...(event.cancelSent ? { tallyCancelFinal: true } : {}),
        });
        if (closed !== 1) return;
        await this.audit(
          tx,
          companyId,
          TALLY_ACTOR,
          CUSTOMER_AUDIT_ACTIONS.OFFICE_CASH_TALLY_REFUSED,
          `${voucherText(voucherNo, origin)}: Tally did not cancel it, so the voucher stands: ${reason}${event.cancelSent ? '. The cancel had reached Tally: it cannot be asked again here' : ''}`,
          { voucherId: id, voucherNo, jobId: event.jobId ?? null },
        );
      }, BOOK_TX_OPTIONS);
      return;
    }
    if (!isCancelled(event)) return;

    await this.prisma.$transaction(async (tx) => {
      const closeOnly = { tallyRequest: null, tallyCancelFinal: true, tallyOutcomeEventId: event.eventId };
      // Already reversed here (a voucher reversed at once that Tally cancelled too): only the request is closed
      if (found.row.reversedAt) {
        await this.updateVoucher(tx, voucherType, once, closeOnly);
        return;
      }
      if (found.voucherType === 'PETTY' && found.row.status !== PettyVoucherStatus.PAID) {
        await this.updateVoucher(tx, voucherType, once, closeOnly);
        return;
      }
      const actorId = found.row.tallyRequestedBy ?? TALLY_ACTOR.id;
      const reason = found.row.tallyRequest ? (found.row.tallyRequestReason ?? 'Reversal requested') : `Cancelled in Tally${event.reason ? `: ${event.reason}` : ''}`;
      const marked = await this.markReversed(
        tx,
        voucherType,
        companyId,
        id,
        { reversedBy: actorId, reversedAt: new Date(), reversalReason: reason, reversalRequestId: found.row.reversalRequestId ?? `tally:${event.eventId}`.slice(0, 64) },
        notYetApplied(event.eventId),
        closeOnly,
      );
      if (marked !== 1) return;
      const detail = await this.reverseBookLine(tx, companyId, id, voucherText(voucherNo, origin), reason, actorId);
      await this.audit(
        tx,
        companyId,
        TALLY_ACTOR,
        CUSTOMER_AUDIT_ACTIONS.OFFICE_CASH_CANCEL_CONFIRMED,
        `${voucherText(voucherNo, origin)} reversed: ${event.withdrawn ? 'it never reached Tally and its entry was withdrawn' : 'Tally confirmed the cancel'}, ${detail}: ${reason}`,
        { voucherId: id, voucherNo, jobId: event.jobId ?? null },
      );
    }, BOOK_TX_OPTIONS);
  }

  /** The opposite of the voucher's book line, under the same number (bank to bank has none). `what`: the voucher in words (voucherText). */
  private async reverseBookLine(tx: Tx, companyId: string, id: string, what: string, reason: string, actorId: string) {
    const original = await tx.officeCashEntry.findFirst({ where: { companyId, voucherId: id, reversesEntryId: null } });
    if (!original) return 'no office cash moves';
    const line = { companyId, kind: original.kind, ref: original.ref, narration: `Reversal of ${what}: ${reason}`, actorId, voucherId: id, reversesEntryId: original.id };
    if (original.cashOut.gt(0)) {
      const { balance } = await this.book.receive(tx, { ...line, amount: original.cashOut });
      return `${formatInr(original.cashOut)} back in office cash, now ${formatInr(balance)}`;
    }
    const { balance } = await this.book.draw(tx, { ...line, amount: original.cashIn }, `the reversal of ${what}`);
    return `${formatInr(original.cashIn)} taken back out of office cash, now ${formatInr(balance)}`;
  }

  // ---------------------------------------------------------------------------
  // Stage 3: bring-in from Tally (tally-bring-in-contract.md, demo tally/bringIn.ts bringInPayment and bringInContra)
  // Each keeps Tally's number (S1-17, tallyNo; none when Tally gave it none, 0.2.0 step 4-4), stores the Tally origin (origin TALLY, D2-40), and goes through the book: office cash never below zero.
  // dryRun runs the same transaction and rolls it back. A refusal is 409 BRING_IN_REFUSED with the rule's code in details.reason.
  // ---------------------------------------------------------------------------

  /** POST /office-cash/tally-bring-in/md: cash taken by the MD, entered in Tally. tally-sync checked it came from the office cash ledger. */
  async bringInMd(companyId: string, user: RequestUser, dto: TallyMdDto) {
    const amount = dec(dto.amount);
    const at = voucherInstant(dto.tallyOrigin.voucherDate);
    const find = async () => {
      const row = await this.prisma.mdCashVoucher.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } } });
      return row && assertSameBringIn(row.amount.equals(amount) && row.tallyMasterId === dto.tallyOrigin.masterId, row);
    };
    return runBringIn(
      dto.dryRun,
      find,
      async (endIfDry) => {
        const { officeCashLedger, mdCashLedger } = await this.settings.getSettings(companyId);
        return this.prisma.$transaction(async (tx) => {
          const { no: voucherNo, note } = await this.tallyNo(tx, dto, companyId, 'MD');
          const voucher = await tx.mdCashVoucher.create({
            data: { companyId, voucherNo, amount, note: TALLY_BRING_IN.NOTE, debitLedger: mdCashLedger, creditLedger: officeCashLedger, sourceRequestId: dto.sourceRequestId, createdBy: user.id, createdAt: at, fy: financialYearOf(at), ...originColumns(dto, user) },
          });
          const { balance } = await this.book.draw(
            tx,
            { companyId, kind: OfficeCashKind.CASH_TO_MD, ref: voucherNo, amount, narration: 'Cash taken by the MD, entered in Tally', actorId: user.id, voucherId: voucher.id },
            'cash to the MD',
          );
          await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CASH_TO_MD, `${voucherText(voucherNo, RecordOrigin.TALLY)}: ${formatInr(amount)} to the MD (Payment: ${mdCashLedger}, from ${officeCashLedger}), brought in from ${tallyVoucherText(dto)} (${note}); office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo, ...tallyRefs(dto) });
          endIfDry();
          return voucher;
        }, BOOK_TX_OPTIONS);
      },
      (row) => ({ docId: row.id, docNo: row.voucherNo }),
      this.numberClash(dto, companyId, 'MD'),
    );
  }

  /**
   * POST /office-cash/tally-bring-in/petty: an expense paid from office cash, entered in Tally. PAID at once (no limit, no
   * approval: Tally already paid it), paid to "Entered in Tally". tally-sync refuses a bank-paid expense before calling.
   */
  async bringInPetty(companyId: string, user: RequestUser, dto: TallyPettyDto) {
    const amount = dec(dto.amount);
    const at = voucherInstant(dto.tallyOrigin.voucherDate);
    const find = async () => {
      const row = await this.prisma.pettyVoucher.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } } });
      return row && assertSameBringIn(row.amount.equals(amount) && row.headId === dto.headId && row.tallyMasterId === dto.tallyOrigin.masterId, row);
    };
    return runBringIn(
      dto.dryRun,
      find,
      async (endIfDry) => {
        // As the demo: a head Tally posted to is found whether or not it is still in use
        const head = await this.prisma.expenseHead.findFirst({ where: { id: dto.headId, companyId } });
        if (!head) {
          throw bringInRefused(ERROR_CODES.HEAD_NOT_FOUND, `Expense head ${dto.headId} is not on this company's list. Add it first, or resolve this with a note.`);
        }
        return this.prisma.$transaction(async (tx) => {
          const { no: voucherNo, note } = await this.tallyNo(tx, dto, companyId, 'PETTY');
          const voucher = await tx.pettyVoucher.create({
            data: {
              companyId,
              voucherNo,
              headId: head.id,
              paidTo: TALLY_BRING_IN.PAID_TO,
              amount,
              note: TALLY_BRING_IN.NOTE,
              status: PettyVoucherStatus.PAID,
              paidAt: at,
              sourceRequestId: dto.sourceRequestId,
              createdBy: user.id,
              createdAt: at,
              fy: financialYearOf(at), // Paid at once on Tally's date (0.2.0 step 5-2)
              ...originColumns(dto, user),
            },
          });
          const { balance } = await this.book.draw(
            tx,
            { companyId, kind: OfficeCashKind.PETTY_CASH, ref: voucherNo, amount, narration: `${head.name}: entered in Tally`, actorId: user.id, voucherId: voucher.id },
            head.name,
          );
          await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.PETTY_PAID, `${voucherText(voucherNo, RecordOrigin.TALLY)}: ${formatInr(amount)} to ${TALLY_BRING_IN.PAID_TO} (${head.name}), brought in from ${tallyVoucherText(dto)} (${note}); office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo, ...tallyRefs(dto) });
          endIfDry();
          return voucher;
        }, BOOK_TX_OPTIONS);
      },
      (row) => ({ docId: row.id, docNo: row.voucherNo }),
      this.numberClash(dto, companyId, 'PETTY'),
    );
  }

  /** POST /office-cash/tally-bring-in/contra: deposit, withdrawal or bank to bank, as the Tally ledgers show. A deposit needs the cash. */
  async bringInContra(companyId: string, user: RequestUser, dto: TallyContraDto) {
    const amount = dec(dto.amount);
    const at = voucherInstant(dto.tallyOrigin.voucherDate);
    const find = async () => {
      const row = await this.prisma.contraVoucher.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } } });
      return row && assertSameBringIn(row.amount.equals(amount) && row.type === dto.type && row.tallyMasterId === dto.tallyOrigin.masterId, row);
    };
    return runBringIn(
      dto.dryRun,
      find,
      async (endIfDry) => {
        // As the demo: a bank Tally posted to is found whether or not it is still in use
        const bank = async (id: string | null | undefined, side: string) => {
          if (!id) throw bringInRefused(ERROR_CODES.BANK_REQUIRED, `This Contra needs the bank ${side}.`);
          const row = await this.prisma.bankAccount.findFirst({ where: { id, companyId } });
          if (!row) throw bringInRefused(ERROR_CODES.BANK_NOT_FOUND, `Bank ${id} is not on this company's list. Add it first, or resolve this with a note.`);
          return row;
        };
        const from = dto.type === ContraType.DEPOSIT ? null : await bank(dto.fromBankId, 'it comes from');
        const to = dto.type === ContraType.WITHDRAWAL ? null : await bank(dto.toBankId, 'it goes to');
        const fromName = maskBankName(from?.name);
        const toName = maskBankName(to?.name);
        return this.prisma.$transaction(async (tx) => {
          const { no: voucherNo, note } = await this.tallyNo(tx, dto, companyId, 'CONTRA');
          const voucher = await tx.contraVoucher.create({
            data: { companyId, voucherNo, type: dto.type, fromBankId: from?.id ?? null, toBankId: to?.id ?? null, amount, reference: null, note: TALLY_BRING_IN.NOTE, sourceRequestId: dto.sourceRequestId, createdBy: user.id, createdAt: at, fy: financialYearOf(at), ...originColumns(dto, user) },
          });
          const line = { companyId, ref: voucherNo, amount, actorId: user.id, voucherId: voucher.id };
          let route: string;
          let balance: Prisma.Decimal;
          if (dto.type === ContraType.DEPOSIT) {
            route = `office cash → ${toName}`;
            ({ balance } = await this.book.draw(tx, { ...line, kind: OfficeCashKind.BANK_DEPOSIT, narration: `Deposited to ${toName}, entered in Tally` }, `a deposit to ${toName}`));
          } else if (dto.type === ContraType.WITHDRAWAL) {
            route = `${fromName} → office cash`;
            ({ balance } = await this.book.receive(tx, { ...line, kind: OfficeCashKind.BANK_WITHDRAWAL, narration: `Withdrawn from ${fromName}, entered in Tally` }));
          } else {
            route = `${fromName} → ${toName}`;
            balance = await this.book.balance(tx, companyId);
          }
          await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CONTRA, `${voucherText(voucherNo, RecordOrigin.TALLY)}: ${formatInr(amount)} ${route}, brought in from ${tallyVoucherText(dto)} (${note}); office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo, ...tallyRefs(dto) });
          endIfDry();
          return voucher;
        }, BOOK_TX_OPTIONS);
      },
      (row) => ({ docId: row.id, docNo: row.voucherNo }),
      this.numberClash(dto, companyId, 'CONTRA'),
    );
  }

  /**
   * S1-17: the voucher keeps Tally's number (broughtInNo): the series moves past it when it is on the book's series (taken
   * where minting takes the series' lock, before the book), a number already on a voucher of this kind is refused
   * (NUMBER_USED), another format is kept as issued, and a voucher with no number in Tally is kept without one (0.2.0 step 4-4: the
   * series untouched, never minted).
   */
  private tallyNo(tx: Prisma.TransactionClient, dto: TallyBringInDto, companyId: string, kind: TallyVoucherKind) {
    const { series, label } = TALLY_VOUCHERS[kind];
    return broughtInNo(tx, dto, { series, companyId, label }, (no) => this.voucherHolding(tx, kind, companyId, no, financialYearOf(dto.tallyOrigin.voucherDate)));
  }

  /** runBringIn's clash: two documents saved with Tally's number at the same moment. */
  private numberClash(dto: TallyBringInDto, companyId: string, kind: TallyVoucherKind) {
    const { series, label } = TALLY_VOUCHERS[kind];
    return { field: 'voucherNo', series, label, dto, holder: (no: string) => this.voucherHolding(this.prisma, kind, companyId, no, financialYearOf(dto.tallyOrigin.voucherDate)) };
  }

  /**
   * The voucher of this kind in this book carrying this number in the financial year `fy` (the brought-in voucher's, from its date:
   * a brought-in voucher is dated, and a petty one paid, on Tally's date), reversed or not: the unique key (companyId, voucherNo, fy),
   * exact. The same number in another year is another voucher (0.2.0 step 5-2).
   */
  private async voucherHolding(
    client: Pick<Prisma.TransactionClient, 'mdCashVoucher' | 'pettyVoucher' | 'contraVoucher'>,
    kind: TallyVoucherKind,
    companyId: string,
    no: string,
    fy: number,
  ): Promise<NumberHolder> {
    const args = { where: { companyId, voucherNo: no, fy, tallyGone: null }, select: { voucherNo: true, tallyMasterId: true } };
    const row =
      kind === 'MD' ? await client.mdCashVoucher.findFirst(args) : kind === 'PETTY' ? await client.pettyVoucher.findFirst(args) : await client.contraVoucher.findFirst(args);
    return row && { no, tallyMasterId: row.tallyMasterId }; // Found by the number, so it is this one
  }

  /**
   * POST /office-cash/tally-bring-in/cash-line: one FROM_TALLY line ("Entered in Tally") for a document another owner brought in,
   * so far a supplier payment in cash (procurement's PAY number is the ref). OUT never takes office cash below zero.
   */
  async bringInCashLine(companyId: string, user: RequestUser, dto: TallyCashLineDto) {
    const amount = dec(dto.amount);
    voucherInstant(dto.tallyOrigin.voucherDate);
    const find = async () => {
      const row = await this.prisma.officeCashEntry.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } } });
      if (!row) return null;
      const moved = dto.direction === 'IN' ? row.cashIn : row.cashOut;
      return assertSameBringIn(moved.equals(amount) && row.ref === dto.ref && row.kind === OfficeCashKind.FROM_TALLY, row);
    };
    const narration = maskBankName(dto.narration);
    return runBringIn(
      dto.dryRun,
      find,
      (endIfDry) =>
        this.prisma.$transaction(async (tx) => {
          const line = { companyId, kind: OfficeCashKind.FROM_TALLY, ref: dto.ref, amount, narration, actorId: user.id, sourceRequestId: dto.sourceRequestId };
          const { entry, balance } = dto.direction === 'IN' ? await this.book.receive(tx, line) : await this.book.draw(tx, line, narration);
          await this.audit(
            tx,
            companyId,
            user,
            CUSTOMER_AUDIT_ACTIONS.OFFICE_CASH_FROM_TALLY,
            `${dto.ref}: ${formatInr(amount)} ${dto.direction === 'IN' ? 'into' : 'out of'} office cash (${narration}), brought in from ${tallyVoucherText(dto)}; office cash now ${formatInr(balance)}`,
            { entryId: entry.id, ref: dto.ref, direction: dto.direction, ...tallyRefs(dto) },
          );
          endIfDry();
          return entry;
        }, BOOK_TX_OPTIONS),
      (row) => ({ docId: row.id, docNo: row.ref }),
    );
  }

  // ---------------------------------------------------------------------------
  // Banks and expense heads
  // ---------------------------------------------------------------------------

  /** PUT /office-cash/banks: names and Tally ledgers can hold account numbers, so audit text and errors carry them masked. */
  async saveBank(companyId: string, user: RequestUser, dto: SaveBankDto) {
    return this.saveListItem(companyId, user, dto, {
      label: 'Bank',
      action: CUSTOMER_AUDIT_ACTIONS.BANK_LIST_CHANGED,
      notFound: ERROR_CODES.BANK_NOT_FOUND,
      hasGroup: false,
      byId: (id) => this.prisma.bankAccount.findFirst({ where: { id, companyId } }),
      byKey: (key) => this.prisma.bankAccount.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: key } } }),
      create: (tx, f, key) => tx.bankAccount.create({ data: { companyId, name: f.name, tallyName: f.tallyName, sourceRequestId: key } }),
      update: (tx, id, f) => tx.bankAccount.update({ where: { id }, data: { name: f.name, active: f.active, tallyName: f.tallyName } }),
      view: (row) => this.bankView(row),
    });
  }

  /** PUT /office-cash/heads: the Tally ledger a petty voucher debits, and its Tally group. */
  async saveHead(companyId: string, user: RequestUser, dto: SaveHeadDto) {
    return this.saveListItem(companyId, user, dto, {
      label: 'Expense head',
      action: CUSTOMER_AUDIT_ACTIONS.EXPENSE_HEAD_CHANGED,
      notFound: ERROR_CODES.HEAD_NOT_FOUND,
      hasGroup: true,
      byId: (id) => this.prisma.expenseHead.findFirst({ where: { id, companyId } }),
      byKey: (key) => this.prisma.expenseHead.findUnique({ where: { companyId_sourceRequestId: { companyId, sourceRequestId: key } } }),
      create: (tx, f, key) => tx.expenseHead.create({ data: { companyId, name: f.name, tallyName: f.tallyName, group: f.group ?? null, sourceRequestId: key } }),
      update: (tx, id, f) => tx.expenseHead.update({ where: { id }, data: { name: f.name, active: f.active, tallyName: f.tallyName, group: f.group ?? null } }),
      view: (row) => this.headView(row),
    });
  }

  /**
   * Adding is keyed on sourceRequestId; a change by id is a PUT, so saving the same values again changes and audits nothing.
   * tallyName (and a head's group) left out keeps what is there, null clears it. Two rows of a list cannot share a Tally ledger:
   * Tally posts petty cash and Contra by that name, so the second would post to the first one's ledger.
   */
  private async saveListItem<T extends ListRow>(companyId: string, user: RequestUser, dto: SaveListItemDto & { tallyName?: string | null; group?: string | null }, list: ListTable<T>) {
    const masked = maskBankName(dto.name);
    const duplicate = (err: unknown) =>
      isUniqueOn(err, 'tallyName')
        ? new ConflictException({ error: ERROR_CODES.DUPLICATE_TALLY_NAME, message: `Another ${list.label.toLowerCase()} already posts to the Tally ledger ${maskBankName(dto.tallyName)}.` })
        : new ConflictException({ error: ERROR_CODES.DUPLICATE_NAME, message: `${masked} is already on the list.` });
    const fieldsFrom = (existing: T | null): ListFields => ({
      name: dto.name,
      active: dto.active ?? existing?.active ?? true,
      tallyName: dto.tallyName === undefined ? existing?.tallyName ?? null : dto.tallyName,
      group: list.hasGroup ? (dto.group === undefined ? existing?.group ?? null : dto.group) : undefined,
    });

    if (dto.id) {
      const existing = await list.byId(dto.id);
      if (!existing) {
        throw new NotFoundException({ error: list.notFound, message: `${list.label} ${dto.id} does not exist` });
      }
      const f = fieldsFrom(existing);
      const unchanged = existing.name === f.name && existing.active === f.active && existing.tallyName === f.tallyName && (!list.hasGroup || (existing.group ?? null) === f.group);
      if (unchanged) return list.view(existing);
      const tallyChanged = existing.tallyName !== f.tallyName || (list.hasGroup && (existing.group ?? null) !== f.group);
      // The "before" half of the audit line is written from the row as read, before anything can change it
      const before = { name: notInUse(existing), tally: tallyPart(existing) };
      try {
        const saved = await this.prisma.$transaction(async (tx) => {
          const row = await list.update(tx, existing.id, f);
          const detail = `${list.label} ${before.name} → ${notInUse(row)}${tallyChanged ? `; ${before.tally} → ${tallyPart(row)}` : ''}`;
          await this.audit(tx, companyId, user, list.action, detail, { listItemId: row.id });
          return row;
        });
        return list.view(saved);
      } catch (err) {
        if (isUnique(err)) throw duplicate(err);
        throw err;
      }
    }

    const repeat = await list.byKey(dto.sourceRequestId);
    if (repeat) return list.view(repeat);
    try {
      const saved = await this.prisma.$transaction(async (tx) => {
        const row = await list.create(tx, fieldsFrom(null), dto.sourceRequestId);
        const detail = `${list.label} added: ${masked}${row.tallyName || row.group ? ` (${tallyPart(row)})` : ''}`;
        await this.audit(tx, companyId, user, list.action, detail, { listItemId: row.id });
        return row;
      });
      return list.view(saved);
    } catch (err) {
      if (isUniqueOn(err, 'sourceRequestId')) {
        const winner = await list.byKey(dto.sourceRequestId);
        if (winner) return list.view(winner);
      }
      if (isUnique(err)) throw duplicate(err);
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** The codebase's idempotency pattern: find by the key, else do it; a lost race on the unique key returns the winner. */
  private async once<T>(find: () => Promise<T | null>, run: () => Promise<T>): Promise<T> {
    const repeat = await find();
    if (repeat) return repeat;
    try {
      return await run();
    } catch (err) {
      if (isUniqueOn(err, 'sourceRequestId')) {
        const winner = await find();
        if (winner) return winner;
      }
      throw err;
    }
  }

  /** The same key on a different request is a client bug, not a retry: it must not read as success. */
  private sameRequest<T>(same: boolean, row: T): T {
    if (!same) {
      throw new ConflictException({ error: ERROR_CODES.REQUEST_KEY_REUSED, message: 'This sourceRequestId was already used for a different request.' });
    }
    return row;
  }

  private async pay(tx: Tx, companyId: string, user: RequestUser, voucher: PettyVoucher, head: ExpenseHead, detail: string) {
    const { balance } = await this.book.draw(
      tx,
      { companyId, kind: OfficeCashKind.PETTY_CASH, ref: voucher.voucherNo, amount: voucher.amount, narration: `${head.name}: ${voucher.paidTo}`, actorId: user.id, voucherId: voucher.id },
      voucherText(voucher.voucherNo),
    );
    await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.PETTY_PAID, `${voucherText(voucher.voucherNo)}: ${formatInr(voucher.amount)} to ${voucher.paidTo} (${head.name})${detail}; office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo: voucher.voucherNo });
  }

  /**
   * Moves a waiting voucher to its decision, guarded on the status so two decisions cannot both win. Returns the voucher
   * when this same request already decided it, null when this call did.
   */
  private async decide(tx: Tx, companyId: string, voucher: PettyVoucher, key: string, data: Prisma.PettyVoucherUpdateManyMutationInput) {
    const res = await tx.pettyVoucher.updateMany({ where: { id: voucher.id, companyId, status: PettyVoucherStatus.AWAITING_APPROVAL }, data });
    if (res.count === 1) return null;
    const now = await tx.pettyVoucher.findUniqueOrThrow({ where: { id: voucher.id } });
    if (now.decisionRequestId === key) return now;
    throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: `${voucherText(voucher.voucherNo)} is not waiting for approval.` });
  }

  private assertWaiting(voucher: PettyVoucher) {
    if (voucher.status !== PettyVoucherStatus.AWAITING_APPROVAL) {
      throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: `${voucherText(voucher.voucherNo)} is not waiting for approval.` });
    }
  }

  private async findPetty(companyId: string, id: string) {
    const voucher = await this.prisma.pettyVoucher.findFirst({ where: { id, companyId } });
    if (!voucher) {
      throw new NotFoundException({ error: ERROR_CODES.PETTY_VOUCHER_NOT_FOUND, message: `Petty cash voucher ${id} does not exist` });
    }
    return voucher;
  }

  private async findBank(companyId: string, id: string | null | undefined, label: string) {
    const bank = id ? await this.prisma.bankAccount.findFirst({ where: { id, companyId } }) : null;
    if (!bank) {
      throw new BadRequestException({ error: ERROR_CODES.BANK_REQUIRED, message: `Choose the bank ${label}.` });
    }
    if (!bank.active) {
      throw new ConflictException({ error: ERROR_CODES.BANK_INACTIVE, message: `${maskBankName(bank.name)} is no longer in use.` });
    }
    return bank;
  }

  /** A voucher's id, whichever of the three kinds it is, in this company only. */
  private async findVoucher(companyId: string, id: string, client: Tx = this.prisma): Promise<FoundVoucher | null> {
    const [md, contra, petty] = await Promise.all([
      client.mdCashVoucher.findFirst({ where: { id, companyId } }),
      client.contraVoucher.findFirst({ where: { id, companyId } }),
      client.pettyVoucher.findFirst({ where: { id, companyId } }),
    ]);
    if (md) return { voucherType: 'MD', row: md };
    if (contra) return { voucherType: 'CONTRA', row: contra };
    if (petty) return { voucherType: 'PETTY', row: petty };
    return null;
  }

  /** One voucher of a known kind, in this company only (the outcome event names its kind). */
  private async findVoucherOf(client: Tx, voucherType: FoundVoucher['voucherType'], companyId: string, id: string): Promise<FoundVoucher | null> {
    if (voucherType === 'MD') {
      const row = await client.mdCashVoucher.findFirst({ where: { id, companyId } });
      return row && { voucherType, row };
    }
    if (voucherType === 'CONTRA') {
      const row = await client.contraVoucher.findFirst({ where: { id, companyId } });
      return row && { voucherType, row };
    }
    const row = await client.pettyVoucher.findFirst({ where: { id, companyId } });
    return row && { voucherType, row };
  }

  /**
   * Marks the voucher reversed, guarded: not reversed yet, and `guard` (the route: no open request and not final; an outcome: not
   * this event yet, closing the request). Of two reversals only one goes on to touch the book.
   */
  private async markReversed(
    tx: Tx,
    voucherType: FoundVoucher['voucherType'],
    companyId: string,
    id: string,
    data: { reversedBy: string; reversedAt: Date; reversalReason: string; reversalRequestId: string },
    guard: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) {
    const where = { id, companyId, reversedAt: null, ...guard };
    const all = { ...data, ...extra };
    if (voucherType === 'MD') return (await tx.mdCashVoucher.updateMany({ where: where as Prisma.MdCashVoucherWhereInput, data: all })).count;
    if (voucherType === 'CONTRA') return (await tx.contraVoucher.updateMany({ where: where as Prisma.ContraVoucherWhereInput, data: all })).count;
    return (await tx.pettyVoucher.updateMany({ where: { ...where, status: PettyVoucherStatus.PAID } as Prisma.PettyVoucherWhereInput, data: { ...all, status: PettyVoucherStatus.REVERSED } })).count;
  }

  /** A guarded update of one voucher of a kind (the request columns); the count it changed. */
  private async updateVoucher(tx: Tx, voucherType: FoundVoucher['voucherType'], where: Record<string, unknown>, data: Record<string, unknown>) {
    if (voucherType === 'MD') return (await tx.mdCashVoucher.updateMany({ where: where as Prisma.MdCashVoucherWhereInput, data })).count;
    if (voucherType === 'CONTRA') return (await tx.contraVoucher.updateMany({ where: where as Prisma.ContraVoucherWhereInput, data })).count;
    return (await tx.pettyVoucher.updateMany({ where: where as Prisma.PettyVoucherWhereInput, data })).count;
  }

  private audit(tx: Tx, companyId: string, user: Pick<RequestUser, 'id'> & { roleCode?: string }, action: string, detail: string, refs: AuditRefs) {
    return tx.customerAuditLog.create({
      data: { companyId, action, detail, refs, actorId: user.id, actorRole: user.roleCode ?? 'UNKNOWN' },
    });
  }

  // ---------------------------------------------------------------------------
  // Views
  // ---------------------------------------------------------------------------

  private voucherView(found: FoundVoucher) {
    if (found.voucherType === 'MD') return { voucherType: found.voucherType, ...this.mdRow(found.row) };
    if (found.voucherType === 'CONTRA') return { voucherType: found.voucherType, ...this.contraRow(found.row) };
    return { voucherType: found.voucherType, ...this.pettyRow(found.row) };
  }

  private reversalView(v: { reversedBy: string | null; reversedAt: Date | null; reversalReason: string | null }) {
    return { reversedBy: v.reversedBy, reversedAt: v.reversedAt?.toISOString() ?? null, reversalReason: v.reversalReason };
  }

  /** Set when the voucher was entered only in Tally and brought in (Stage 3); origin (D2-40) says so, fromTally kept for the web. */
  private tallyView(v: { origin: RecordOrigin; tallyMasterId: number | null; tallyVoucherNo: string | null; tallyBroughtInAt: Date | null }) {
    return { origin: v.origin, fromTally: v.origin === RecordOrigin.TALLY, tallyMasterId: v.tallyMasterId, tallyVoucherNo: v.tallyVoucherNo, tallyBroughtInAt: v.tallyBroughtInAt?.toISOString() ?? null };
  }

  private mdRow(v: MdCashVoucher) {
    return {
      id: v.id,
      voucherNo: v.voucherNo,
      amount: toNumber(v.amount),
      note: v.note,
      debitLedger: v.debitLedger,
      creditLedger: v.creditLedger,
      createdBy: v.createdBy,
      createdAt: v.createdAt.toISOString(),
      ...this.reversalView(v),
      ...this.tallyView(v),
      ...tallyRequestView(v),
    };
  }

  private mdView(v: MdCashVoucher, names: Map<string, string>) {
    return { ...this.mdRow(v), createdByName: firstName(names, v.createdBy), reversedByName: firstName(names, v.reversedBy) };
  }

  private contraRow(v: ContraVoucher) {
    return {
      id: v.id,
      voucherNo: v.voucherNo,
      type: v.type,
      fromBankId: v.fromBankId,
      toBankId: v.toBankId,
      amount: toNumber(v.amount),
      reference: v.reference,
      note: v.note,
      createdBy: v.createdBy,
      createdAt: v.createdAt.toISOString(),
      ...this.reversalView(v),
      ...this.tallyView(v),
      ...tallyRequestView(v),
    };
  }

  private contraView(v: ContraWithBanks, names: Map<string, string>) {
    return {
      ...this.contraRow(v),
      fromName: v.fromBank?.name ?? 'Office cash',
      toName: v.toBank?.name ?? 'Office cash',
      typeLabel: CONTRA_TYPE_LABEL[v.type],
      createdByName: firstName(names, v.createdBy),
      reversedByName: firstName(names, v.reversedBy),
    };
  }

  private pettyRow(v: PettyVoucher) {
    return {
      id: v.id,
      voucherNo: v.voucherNo,
      headId: v.headId,
      paidTo: v.paidTo,
      amount: toNumber(v.amount),
      note: v.note,
      status: v.status,
      createdBy: v.createdBy,
      createdAt: v.createdAt.toISOString(),
      decidedBy: v.decidedBy,
      decidedAt: v.decidedAt?.toISOString() ?? null,
      decisionNote: v.decisionNote,
      paidAt: v.paidAt?.toISOString() ?? null,
      ...this.reversalView(v),
      ...this.tallyView(v),
      ...tallyRequestView(v),
    };
  }

  private pettyView(v: PettyWithHead, names: Map<string, string>) {
    return {
      ...this.pettyRow(v),
      head: this.headView(v.head),
      createdByName: firstName(names, v.createdBy),
      decidedByName: firstName(names, v.decidedBy),
      reversedByName: firstName(names, v.reversedBy),
      statusLabel: PETTY_STATUS_LABEL[v.status],
    };
  }

  private bookRowView(r: BookRow, names: Map<string, string>) {
    return {
      id: r.id,
      at: r.at.toISOString(),
      date: fromDbDate(r.date),
      kind: r.kind,
      kindLabel: OFFICE_CASH_KIND_LABEL[r.kind],
      ref: r.ref,
      cashIn: toNumber(r.cashIn),
      cashOut: toNumber(r.cashOut),
      balance: toNumber(r.balance),
      narration: r.narration,
      by: r.actorId,
      byName: firstName(names, r.actorId),
      closingId: r.closingId,
      voucherId: r.voucherId,
      creditNoteId: r.creditNoteId,
      reversesEntryId: r.reversesEntryId,
    };
  }

  private bankView(b: BankAccount) {
    return { id: b.id, name: b.name, tallyName: b.tallyName, active: b.active };
  }

  private headView(h: ExpenseHead) {
    return { id: h.id, name: h.name, tallyName: h.tallyName, group: h.group, sampledCount: h.sampledCount, active: h.active };
  }
}
