import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BankAccount, ContraType, ContraVoucher, ExpenseHead, MdCashVoucher, OfficeCashKind, PettyVoucher, PettyVoucherStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { CUSTOMER_AUDIT_ACTIONS, DOCUMENT_SERIES, ERROR_CODES, KAFKA_EVENTS, KAFKA_TOPICS, TALLY_BRING_IN } from '../../common/constants/business.constants';
import { assertSameBringIn, bringInRefused, originColumns, runBringIn, tallyRefs, tallyVoucherText, voucherAt } from '../../common/utils/tally-bring-in.util';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { dec, formatInr, toNumber } from '../../common/utils/money.util';
import { businessDate, formatDbDate, toDbDate } from '../../common/utils/date.util';
import { nextYearlyNo } from '../../common/utils/document-sequence.util';
import { maskBankName } from '../../common/utils/mask.util';
import { BOOK_TX_OPTIONS, OfficeCashBookService } from './office-cash-book.service';
import { cursorPage, decodeCursor } from '../../common/dto/cursor';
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

type ContraWithBanks = ContraVoucher & { fromBank: BankAccount | null; toBank: BankAccount | null };
type PettyWithHead = PettyVoucher & { head: ExpenseHead };

type FoundVoucher =
  | { voucherType: 'MD'; row: MdCashVoucher }
  | { voucherType: 'CONTRA'; row: ContraVoucher }
  | { voucherType: 'PETTY'; row: PettyVoucher };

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
  ) {}

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /** GET /office-cash: the balance, the latest lines with their running balance, the day's movements and the vouchers. */
  async overview(companyId: string, now = new Date()) {
    const today = businessDate(now);
    const { pettyCashLimit, officeCashLedger, mdCashLedger } = await this.settings.getSettings(companyId);
    // One snapshot: the balance and the rows must agree even while vouchers post
    const [book, newest, todays, petty, pettyWaiting, mdVouchers, contras, banks, heads] = await this.prisma.$transaction(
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
        this.prisma.pettyVoucher.findMany({ where: { companyId }, include: { head: true }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: VOUCHER_ROWS }),
        this.prisma.pettyVoucher.findMany({ where: { companyId, status: PettyVoucherStatus.AWAITING_APPROVAL }, include: { head: true }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: VOUCHER_ROWS }),
        this.prisma.mdCashVoucher.findMany({ where: { companyId }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: VOUCHER_ROWS }),
        this.prisma.contraVoucher.findMany({ where: { companyId }, include: { fromBank: true, toBank: true }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: VOUCHER_ROWS }),
        this.prisma.bankAccount.findMany({ where: { companyId }, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: LIST_ROWS }),
        this.prisma.expenseHead.findMany({ where: { companyId }, orderBy: [{ sampledCount: 'desc' }, { name: 'asc' }, { id: 'asc' }], take: LIST_ROWS }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const newestPage = cursorPage(newest.map((r) => ({ id: String(r.seq), row: r })), BOOK_ROWS, 'at', 'desc', (x) => x.row.at.toISOString());
    const rows = withRunningBalance(newestPage.items.map((x) => x.row), dec(book?.balance));
    const hasMore = newestPage.nextCursor !== null;
    const names = await this.staff.namesOf([
      ...rows.map((r) => r.actorId),
      ...[...petty, ...pettyWaiting].flatMap((v) => [v.createdBy, v.decidedBy ?? '', v.reversedBy ?? '']),
      ...[...mdVouchers, ...contras].flatMap((v) => [v.createdBy, v.reversedBy ?? '']),
    ]);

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
      mdVouchers: mdVouchers.map((v) => ({ ...this.mdRow(v), createdByName: firstName(names, v.createdBy), reversedByName: firstName(names, v.reversedBy) })),
      contras: contras.map((v) => this.contraView(v, names)),
      banks: banks.map((b) => this.bankView(b)),
      heads: heads.map((h) => this.headView(h)),
    };
  }

  /**
   * GET /office-cash/entries: the book newest first, by keyset on (at, seq), so lines older than the overview's 200 can be
   * read. Each line's running balance counts back from the stored balance, less what was posted after the page, all in
   * one snapshot so the balance and the lines agree.
   */
  async entries(companyId: string, query: OfficeCashEntriesQueryDto) {
    const limit = query.limit ?? 25;
    let after: { at: string; seq: string } | null = null;
    if (query.cursor !== undefined) {
      const position = decodeCursor(query.cursor, 'at', 'desc');
      if (typeof position.value !== 'string' || Number.isNaN(Date.parse(position.value)) || !/^\d{1,19}$/.test(position.id)) {
        throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
      }
      after = { at: position.value, seq: position.id };
    }
    const [book, fetched, newer] = await this.prisma.$transaction(
      [
        this.prisma.officeCashBook.findUnique({ where: { companyId }, select: { balance: true } }),
        after
          ? this.prisma.$queryRaw<BookRow[]>`
              SELECT e.id, e.seq, e.at, e.date, e.kind::text AS kind, e.ref, e."cashIn", e."cashOut", e.narration, e."actorId", e."closingId", e."voucherId", e."creditNoteId", e."reversesEntryId"
                FROM office_cash_entries e
               WHERE e."companyId" = ${companyId}
                 AND (e.at < ${after.at}::timestamp OR (e.at = ${after.at}::timestamp AND e.seq < ${after.seq}::bigint))
               ORDER BY e.at DESC, e.seq DESC
               LIMIT ${limit + 1}`
          : this.prisma.$queryRaw<BookRow[]>`
              SELECT e.id, e.seq, e.at, e.date, e.kind::text AS kind, e.ref, e."cashIn", e."cashOut", e.narration, e."actorId", e."closingId", e."voucherId", e."creditNoteId", e."reversesEntryId"
                FROM office_cash_entries e
               WHERE e."companyId" = ${companyId}
               ORDER BY e.at DESC, e.seq DESC
               LIMIT ${limit + 1}`,
        // What was posted after the page's first line: the stored balance less this is the balance after that line
        after
          ? this.prisma.$queryRaw<{ moved: Prisma.Decimal | null }[]>`
              SELECT SUM(e."cashIn" - e."cashOut") AS moved
                FROM office_cash_entries e
               WHERE e."companyId" = ${companyId}
                 AND (e.at > ${after.at}::timestamp OR (e.at = ${after.at}::timestamp AND e.seq >= ${after.seq}::bigint))`
          : this.prisma.$queryRaw<{ moved: Prisma.Decimal | null }[]>`SELECT NULL::numeric AS moved`,
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const page = cursorPage(
      fetched.map((r) => ({ id: String(r.seq), row: r })),
      limit,
      'at',
      'desc',
      (x) => x.row.at.toISOString(),
    );
    const rows = withRunningBalance(page.items.map((x) => x.row), dec(book?.balance).minus(dec(newer[0]?.moved)));
    const names = await this.staff.namesOf(rows.map((r) => r.actorId));
    return { items: rows.map((r) => this.bookRowView(r, names)), pagination: page.pagination, nextCursor: page.nextCursor };
  }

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
      return this.prisma.$transaction(async (tx) => {
        const voucherNo = await nextYearlyNo(tx, DOCUMENT_SERIES.CASH_TO_MD, companyId);
        const voucher = await tx.mdCashVoucher.create({
          data: { companyId, voucherNo, amount, note: dto.note || null, debitLedger: mdCashLedger, creditLedger: officeCashLedger, sourceRequestId: dto.sourceRequestId, createdBy: user.id },
        });
        const { balance } = await this.book.draw(
          tx,
          { companyId, kind: OfficeCashKind.CASH_TO_MD, ref: voucherNo, amount, narration: voucher.note ?? 'Cash taken by the MD', actorId: user.id, voucherId: voucher.id },
          'cash to the MD',
        );
        await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CASH_TO_MD, `${voucherNo}: ${formatInr(amount)} to the MD (Payment: ${mdCashLedger}, from ${officeCashLedger}); office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo });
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
      return this.prisma.$transaction(async (tx) => {
        const voucherNo = await nextYearlyNo(tx, DOCUMENT_SERIES.CONTRA, companyId);
        const voucher = await tx.contraVoucher.create({
          data: { companyId, voucherNo, type: dto.type, fromBankId: from?.id ?? null, toBankId: to?.id ?? null, amount, reference, note: dto.note || null, sourceRequestId: dto.sourceRequestId, createdBy: user.id },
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
        await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CONTRA, `${voucherNo}: ${formatInr(amount)} ${route}${reference ? ` (${maskBankName(reference)})` : ''}; office cash now ${formatInr(balance)}`, refs);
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
      return this.prisma.$transaction(async (tx) => {
        const voucherNo = await nextYearlyNo(tx, DOCUMENT_SERIES.PETTY_CASH, companyId);
        const voucher = await tx.pettyVoucher.create({
          data: {
            companyId,
            voucherNo,
            headId: head.id,
            paidTo: dto.paidTo,
            amount,
            note: dto.note || null,
            status: waits ? PettyVoucherStatus.AWAITING_APPROVAL : PettyVoucherStatus.PAID,
            paidAt: waits ? null : new Date(),
            sourceRequestId: dto.sourceRequestId,
            createdBy: user.id,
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
          await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.PETTY_RAISED, `${voucherNo}: ${formatInr(amount)} to ${voucher.paidTo} (${head.name}) is above billing's ${formatInr(pettyCashLimit)} limit; waiting for the supervisor`, { voucherId: voucher.id, voucherNo });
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
      const data = { status: PettyVoucherStatus.PAID, decidedBy: user.id, decidedAt: now, decisionNote: note, decisionRequestId: dto.sourceRequestId, paidAt: now };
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
      await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.PETTY_REJECTED, `${voucher.voucherNo} rejected, no cash paid: ${dto.note}`, { voucherId: voucher.id, voucherNo: voucher.voucherNo });
      return tx.pettyVoucher.findUniqueOrThrow({ where: { id: voucher.id } });
    }, BOOK_TX_OPTIONS);
    return this.pettyRow(decided);
  }

  /**
   * POST /office-cash/:id/reverse (added to the demo). Posts the opposite line under the same number and deletes nothing.
   * A withdrawal's reversal takes cash back out, so it can be refused with 409 OFFICE_CASH_SHORT. Bank to bank has no line:
   * the voucher is only marked. The voucher is marked first, so of two reversals only one goes on to touch the book.
   */
  async reverse(companyId: string, user: RequestUser, id: string, dto: ReverseVoucherDto) {
    const found = await this.findVoucher(companyId, id);
    if (!found) {
      throw new NotFoundException({ error: ERROR_CODES.VOUCHER_NOT_FOUND, message: `Voucher ${id} does not exist` });
    }
    if (found.row.reversalRequestId === dto.sourceRequestId) return this.voucherView(found);
    if (found.row.reversedAt) {
      throw new ConflictException({ error: ERROR_CODES.ALREADY_REVERSED, message: `${found.row.voucherNo} is already reversed.` });
    }
    if (found.voucherType === 'PETTY' && found.row.status !== PettyVoucherStatus.PAID) {
      throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: `${found.row.voucherNo} was not paid: there is nothing to reverse.` });
    }
    const { voucherNo } = found.row;

    return this.prisma.$transaction(async (tx) => {
      const marked = await this.markReversed(tx, found.voucherType, companyId, id, { reversedBy: user.id, reversedAt: new Date(), reversalReason: dto.reason, reversalRequestId: dto.sourceRequestId });
      if (marked !== 1) {
        const now = await this.findVoucher(companyId, id, tx);
        if (now?.row.reversalRequestId === dto.sourceRequestId) return this.voucherView(now);
        throw new ConflictException({ error: ERROR_CODES.ALREADY_REVERSED, message: `${voucherNo} is already reversed.` });
      }

      const original = await tx.officeCashEntry.findFirst({ where: { companyId, voucherId: id, reversesEntryId: null } });
      let detail = 'no office cash moves';
      if (original) {
        const line = { companyId, kind: original.kind, ref: original.ref, narration: `Reversal of ${voucherNo}: ${dto.reason}`, actorId: user.id, voucherId: id, reversesEntryId: original.id };
        if (original.cashOut.gt(0)) {
          const { balance } = await this.book.receive(tx, { ...line, amount: original.cashOut });
          detail = `${formatInr(original.cashOut)} back in office cash, now ${formatInr(balance)}`;
        } else {
          const { balance } = await this.book.draw(tx, { ...line, amount: original.cashIn }, `the reversal of ${voucherNo}`);
          detail = `${formatInr(original.cashIn)} taken back out of office cash, now ${formatInr(balance)}`;
        }
      }
      await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.OFFICE_CASH_REVERSED, `${voucherNo} reversed, ${detail}: ${dto.reason}`, { voucherId: id, voucherNo });
      const now = await this.findVoucher(companyId, id, tx);
      return this.voucherView(now!);
    }, BOOK_TX_OPTIONS);
  }

  // ---------------------------------------------------------------------------
  // Stage 3: bring-in from Tally (tally-bring-in-contract.md, demo tally/bringIn.ts bringInPayment and bringInContra)
  // Each takes the ERP's next number, stores the Tally origin, and goes through the book: office cash never below zero.
  // dryRun runs the same transaction and rolls it back. A refusal is 409 BRING_IN_REFUSED with the rule's code in details.reason.
  // ---------------------------------------------------------------------------

  /** POST /office-cash/tally-bring-in/md: cash taken by the MD, entered in Tally. tally-sync checked it came from the office cash ledger. */
  async bringInMd(companyId: string, user: RequestUser, dto: TallyMdDto) {
    const amount = dec(dto.amount);
    const at = voucherAt(dto.tallyOrigin.voucherDate);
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
          const voucherNo = await nextYearlyNo(tx, DOCUMENT_SERIES.CASH_TO_MD, companyId);
          const voucher = await tx.mdCashVoucher.create({
            data: { companyId, voucherNo, amount, note: TALLY_BRING_IN.NOTE, debitLedger: mdCashLedger, creditLedger: officeCashLedger, sourceRequestId: dto.sourceRequestId, createdBy: user.id, createdAt: at, ...originColumns(dto, user) },
          });
          const { balance } = await this.book.draw(
            tx,
            { companyId, kind: OfficeCashKind.CASH_TO_MD, ref: voucherNo, amount, narration: 'Cash taken by the MD, entered in Tally', actorId: user.id, voucherId: voucher.id },
            'cash to the MD',
          );
          await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CASH_TO_MD, `${voucherNo}: ${formatInr(amount)} to the MD (Payment: ${mdCashLedger}, from ${officeCashLedger}), brought in from ${tallyVoucherText(dto)}; office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo, ...tallyRefs(dto) });
          endIfDry();
          return voucher;
        }, BOOK_TX_OPTIONS);
      },
      (row) => ({ docId: row.id, docNo: row.voucherNo }),
    );
  }

  /**
   * POST /office-cash/tally-bring-in/petty: an expense paid from office cash, entered in Tally. PAID at once (no limit, no
   * approval: Tally already paid it), paid to "Entered in Tally". tally-sync refuses a bank-paid expense before calling.
   */
  async bringInPetty(companyId: string, user: RequestUser, dto: TallyPettyDto) {
    const amount = dec(dto.amount);
    const at = voucherAt(dto.tallyOrigin.voucherDate);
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
          const voucherNo = await nextYearlyNo(tx, DOCUMENT_SERIES.PETTY_CASH, companyId);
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
              ...originColumns(dto, user),
            },
          });
          const { balance } = await this.book.draw(
            tx,
            { companyId, kind: OfficeCashKind.PETTY_CASH, ref: voucherNo, amount, narration: `${head.name}: entered in Tally`, actorId: user.id, voucherId: voucher.id },
            head.name,
          );
          await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.PETTY_PAID, `${voucherNo}: ${formatInr(amount)} to ${TALLY_BRING_IN.PAID_TO} (${head.name}), brought in from ${tallyVoucherText(dto)}; office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo, ...tallyRefs(dto) });
          endIfDry();
          return voucher;
        }, BOOK_TX_OPTIONS);
      },
      (row) => ({ docId: row.id, docNo: row.voucherNo }),
    );
  }

  /** POST /office-cash/tally-bring-in/contra: deposit, withdrawal or bank to bank, as the Tally ledgers show. A deposit needs the cash. */
  async bringInContra(companyId: string, user: RequestUser, dto: TallyContraDto) {
    const amount = dec(dto.amount);
    const at = voucherAt(dto.tallyOrigin.voucherDate);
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
          const voucherNo = await nextYearlyNo(tx, DOCUMENT_SERIES.CONTRA, companyId);
          const voucher = await tx.contraVoucher.create({
            data: { companyId, voucherNo, type: dto.type, fromBankId: from?.id ?? null, toBankId: to?.id ?? null, amount, reference: null, note: TALLY_BRING_IN.NOTE, sourceRequestId: dto.sourceRequestId, createdBy: user.id, createdAt: at, ...originColumns(dto, user) },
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
          await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CONTRA, `${voucherNo}: ${formatInr(amount)} ${route}, brought in from ${tallyVoucherText(dto)}; office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo, ...tallyRefs(dto) });
          endIfDry();
          return voucher;
        }, BOOK_TX_OPTIONS);
      },
      (row) => ({ docId: row.id, docNo: row.voucherNo }),
    );
  }

  /**
   * POST /office-cash/tally-bring-in/cash-line: one FROM_TALLY line ("Entered in Tally") for a document another owner brought in,
   * so far a supplier payment in cash (procurement's PAY number is the ref). OUT never takes office cash below zero.
   */
  async bringInCashLine(companyId: string, user: RequestUser, dto: TallyCashLineDto) {
    const amount = dec(dto.amount);
    voucherAt(dto.tallyOrigin.voucherDate);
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
      voucher.voucherNo,
    );
    await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.PETTY_PAID, `${voucher.voucherNo}: ${formatInr(voucher.amount)} to ${voucher.paidTo} (${head.name})${detail}; office cash now ${formatInr(balance)}`, { voucherId: voucher.id, voucherNo: voucher.voucherNo });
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
    throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: `${voucher.voucherNo} is not waiting for approval.` });
  }

  private assertWaiting(voucher: PettyVoucher) {
    if (voucher.status !== PettyVoucherStatus.AWAITING_APPROVAL) {
      throw new ConflictException({ error: ERROR_CODES.INVALID_STATE, message: `${voucher.voucherNo} is not waiting for approval.` });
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

  private async markReversed(
    tx: Tx,
    voucherType: FoundVoucher['voucherType'],
    companyId: string,
    id: string,
    data: { reversedBy: string; reversedAt: Date; reversalReason: string; reversalRequestId: string },
  ) {
    const where = { id, companyId, reversedAt: null };
    if (voucherType === 'MD') return (await tx.mdCashVoucher.updateMany({ where, data })).count;
    if (voucherType === 'CONTRA') return (await tx.contraVoucher.updateMany({ where, data })).count;
    return (await tx.pettyVoucher.updateMany({ where: { ...where, status: PettyVoucherStatus.PAID }, data: { ...data, status: PettyVoucherStatus.REVERSED } })).count;
  }

  private audit(tx: Tx, companyId: string, user: RequestUser, action: string, detail: string, refs: AuditRefs) {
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

  /** Set when the voucher was entered only in Tally and brought in (Stage 3). */
  private tallyView(v: { tallyMasterId: number | null; tallyVoucherNo: string | null; tallyBroughtInAt: Date | null }) {
    return { fromTally: v.tallyMasterId !== null, tallyMasterId: v.tallyMasterId, tallyVoucherNo: v.tallyVoucherNo, tallyBroughtInAt: v.tallyBroughtInAt?.toISOString() ?? null };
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
    };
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
      date: formatDbDate(r.date),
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
