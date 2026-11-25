import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { CashBankKind, CustomerChannel, CustomerType, Prisma } from '@prisma/client';
import { CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, seriesPrefixFor } from '../../common/constants/business.constants';
import { inChunks, MAX_BINDS } from '../../common/dto/bounded-list';
import { buildPaginatedResponse, PaginationQueryDto } from '../../common/dto/pagination.dto';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { CsvCell, parseCsv, toCsv } from '../../common/utils/csv.util';
import { documentNumberYear } from '../../common/utils/document-sequence.util';
import { addDays, businessDateOf, businessToday, formatBusinessDate, fromDbDate, isRealDate, toDbDate } from '../../common/utils/date.util';
import { formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { maskBankName } from '../../common/utils/mask.util';
import { OfficeCashBookService } from '../office-cash/office-cash-book.service';
import { TALLY_NAME } from '../office-cash/dto/office-cash.dto';
import { PostOpeningDto } from './dto/opening.dto';
import { countOf, plural } from '../../common/utils/plural.util';
import { cycleOf, dueDateFor } from '../customers/credit-terms.rules';

type Tx = Prisma.TransactionClient;
type OpeningKind = 'CUSTOMER_BILLS' | 'CASH_BANK';

const LABEL: Record<OpeningKind, string> = { CUSTOMER_BILLS: 'Customer outstandings', CASH_BANK: 'Cash and bank balances' };
const COLUMNS: Record<OpeningKind, string[]> = {
  CUSTOMER_BILLS: ['customer', 'bill_ref', 'bill_date', 'due_date', 'amount'],
  // group and sampled_count are optional, for EXPENSE rows: the demo's real-data builder loads Tally's bank ledgers and the
  // ledgers under its expense groups (with how often sampled cash payments used them) into the bank and expense head lists
  CASH_BANK: ['account', 'kind', 'amount', 'group', 'sampled_count'],
};
const OPTIONAL_COLUMNS = ['due_date', 'group', 'sampled_count'];
/** A row naming a Tally expense ledger: it registers an expense head and carries no balance. */
const EXPENSE_KIND = 'EXPENSE';
const MAX_SAMPLED_COUNT = 1_000_000;
const MAX_OPENING_ROWS = 20_000;
const MAX_REF_LENGTH = 100; // Far above any real bill number; a unique index cannot hold an arbitrarily long one
const MAX_ACCOUNT_LENGTH = 200;
const MAX_AMOUNT = new Prisma.Decimal('9999999999.99'); // amount is Decimal(12, 2)
const MAX_IMPORTS_RETURNED = 200;
const MAX_CASH_BANK_ACCOUNTS = 500;
const MAX_ROW_ERRORS_RETURNED = 50;
const POST_TIMEOUT_MS = 120_000; // A full opening file writes thousands of rows in one transaction

export interface OpeningRow {
  line: number;
  ok: boolean;
  error: string | null;
  cells: string[]; // What the row will post, for the preview table
  amount: number;
}

interface BillLine {
  customerId: string;
  ref: string;
  billDate: string;
  dueDate: string;
  amount: Prisma.Decimal;
}

interface CashBankLine {
  account: string;
  kind: CashBankKind | typeof EXPENSE_KIND;
  amount: Prisma.Decimal;
  group: string | null; // EXPENSE only
  sampledCount: number | null; // EXPENSE only
}

/** What the import did to the bank and expense head lists, for the audit line. */
interface LedgerTally {
  banksAdded: number;
  banksNamed: number;
  headsAdded: number;
  headsUpdated: number;
  kept: string[]; // Rows whose list entry already posts to another Tally ledger: left alone, masked
}

interface Parsed<L> {
  rows: OpeningRow[];
  lines: L[];
  valid: number;
  invalid: number;
  total: Prisma.Decimal;
  replaces: number; // Earlier opening entries of the kind that posting replaces
  blocked: string | null; // Why posting is not possible at all
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

// Same cleaning as the blueprint; a number the regex refuses is what its Number() would have made NaN
function parseAmount(raw: string): Prisma.Decimal | null {
  const cleaned = raw.replace(/[₹,\s]/g, '');
  return /^-?\d+(\.\d+)?$/.test(cleaned) ? new Prisma.Decimal(cleaned).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : null;
}

function readFile(kind: OpeningKind, text: string) {
  const grid = parseCsv(text);
  if (!grid.length) {
    throw new BadRequestException({
      error: ERROR_CODES.EMPTY_FILE,
      message: 'The file is empty: download the sample CSV, replace its rows with yours and upload it again.',
    });
  }
  const header = grid[0].map((h) => norm(h).replace(/[\s-]+/g, '_'));
  const missing = COLUMNS[kind].filter((c) => !OPTIONAL_COLUMNS.includes(c) && !header.includes(c));
  if (missing.length) {
    throw new BadRequestException({
      error: ERROR_CODES.BAD_HEADER,
      message: `${LABEL[kind]}: the first row must name the columns ${COLUMNS[kind].join(', ')} (missing ${missing.join(', ')}).`,
      details: { missing },
    });
  }
  if (grid.length === 1) throw new BadRequestException({ error: ERROR_CODES.EMPTY_FILE, message: 'The file has a header but no rows.' });
  const rows = grid.slice(1);
  if (rows.length > MAX_OPENING_ROWS) {
    throw new BadRequestException({
      error: ERROR_CODES.TOO_MANY_ROWS,
      message: `${LABEL[kind]}: a file holds at most ${MAX_OPENING_ROWS} rows; this one has ${rows.length}.`,
      details: { max: MAX_OPENING_ROWS, rows: rows.length },
    });
  }
  const col = (r: string[], name: string) => (header.indexOf(name) >= 0 ? (r[header.indexOf(name)] ?? '').trim() : '');
  return { rows, col };
}

function summarise<L>(rows: OpeningRow[], lines: L[], amountOf: (l: L) => Prisma.Decimal, replaces: number, blocked: string | null): Parsed<L> {
  const valid = rows.filter((r) => r.ok).length;
  return { rows, lines, valid, invalid: rows.length - valid, total: lines.reduce((acc, l) => acc.plus(amountOf(l)), ZERO), replaces, blocked };
}

/**
 * Opening balances this service owns, per company, on the blueprint's rules: every row is checked, a preview saves
 * nothing, a file with any refused row is not posted, and a re-import replaces the kind's earlier entries, with a
 * confirmation, until go-live. Posting publishes no event: ageing, the ledger and the credit gate all read
 * customer_bills and currentOutstanding directly.
 */
@Injectable()
export class OpeningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly officeCash: OfficeCashBookService,
  ) {}

  previewBills(companyId: string, csv: string, query: PaginationQueryDto) {
    return this.parseBills(this.prisma, companyId, csv).then((parsed) => this.toPreview('CUSTOMER_BILLS', parsed, query));
  }

  previewCashBank(companyId: string, csv: string, query: PaginationQueryDto) {
    return this.parseCashBank(this.prisma, companyId, csv).then((parsed) => this.toPreview('CASH_BANK', parsed, query));
  }

  /**
   * A CSV to copy: two example bills on this company's customers, one named by code and one by Tally name (or name),
   * the second with its due date blank. Sister ledgers and walk-in accounts carry no opening bills. Each row goes
   * through the import's own checks and one that would be refused is left out. The amounts are examples.
   */
  async billsSampleCsv(companyId: string): Promise<string> {
    const [first, second = first] = await this.prisma.customer.findMany({
      where: { companyId, sisterCompany: null, customerType: { not: CustomerType.WALKIN } },
      select: { code: true, name: true, tallyName: true },
      orderBy: { code: 'asc' },
      take: 2,
    });
    const now = new Date();
    const today = businessDateOf(now);
    const billDate = addDays(today, -30);
    const series = `${seriesPrefixFor(companyId, CustomerChannel.INSTITUTIONAL)}-`;
    const fy = documentNumberYear(now);
    const candidates: CsvCell[][] = first
      ? [
          [first.code, `${series}90001/${fy}`, billDate, today, 12500],
          [second.tallyName ?? second.name, `${series}90002/${fy}`, billDate, '', 4800.5],
        ]
      : [];
    if (candidates.length === 0) return toCsv(COLUMNS.CUSTOMER_BILLS, []);
    const checked = await this.parseBills(this.prisma, companyId, toCsv(COLUMNS.CUSTOMER_BILLS, candidates));
    return toCsv(COLUMNS.CUSTOMER_BILLS, candidates.filter((_, i) => checked.rows.find((r) => r.line === i + 2)?.ok));
  }

  /** Fixed example rows: a cash ledger, a bank ledger, an overdraft and an expense ledger. No master holds these accounts. */
  cashBankSampleCsv(): string {
    return toCsv(COLUMNS.CASH_BANK, [
      ['CASH IN HAND - OFFICE', 'CASH', 25000, '', ''],
      ['Bank account (Tally ledger name)', 'BANK', 150000, '', ''],
      ['Overdraft account (Tally ledger name)', 'BANK', -50000, '', ''],
      ['Expense ledger (Tally ledger name)', EXPENSE_KIND, 0, 'Indirect Expenses', 12],
    ]);
  }

  async postBills(companyId: string, user: RequestUser, dto: PostOpeningDto) {
    return this.prisma.$transaction(
      async (tx) => {
        await this.lockState(tx, companyId);
        // A collection racing this post waits here, then finds the bills it was after gone or replaced
        await tx.$queryRaw`SELECT id FROM customer_bills WHERE "companyId" = ${companyId} AND opening FOR UPDATE`;
        const parsed = await this.parseBills(tx, companyId, dto.csv);
        this.assertPostable('CUSTOMER_BILLS', parsed, dto.replace);

        const earlier = await tx.customerBill.groupBy({
          by: ['customerId'],
          where: { companyId, opening: true },
          _sum: { pending: true },
        });
        const deltas = new Map<string, Prisma.Decimal>();
        const shift = (id: string, by: Prisma.Decimal) => deltas.set(id, (deltas.get(id) ?? ZERO).plus(by));
        for (const e of earlier) shift(e.customerId, (e._sum.pending ?? ZERO).negated());
        for (const l of parsed.lines) shift(l.customerId, l.amount);

        const credited = await tx.creditNoteAllocation.count({ where: { bill: { companyId, opening: true } } });
        if (credited > 0) {
          throw new ConflictException({ error: ERROR_CODES.OPENING_BLOCKED, message: 'A credit note was already set against an opening bill, so the opening bills can no longer be replaced.' });
        }
        await tx.customerBill.deleteMany({ where: { companyId, opening: true } });
        // A file holds up to 20,000 bills: MAX_BINDS of them a statement
        await inChunks(parsed.lines, async (lines) => [
          await tx.customerBill.createMany({
            data: lines.map((l) => ({
              companyId,
              customerId: l.customerId,
              ref: l.ref,
              opening: true,
              billDate: toDbDate(l.billDate),
              dueDate: toDbDate(l.dueDate),
              amount: l.amount,
              pending: l.amount,
            })),
          }),
        ]);
        for (const [id, delta] of deltas) {
          if (!delta.isZero()) await tx.customer.update({ where: { id }, data: { currentOutstanding: { increment: delta } } });
        }

        const customers = new Set(parsed.lines.map((l) => l.customerId)).size;
        const detail = `${countOf(parsed.lines.length, 'bill')} for ${countOf(customers, 'customer')}, ${formatInr(parsed.total)}`;
        return this.record(tx, companyId, user, 'CUSTOMER_BILLS', parsed, detail);
      },
      { timeout: POST_TIMEOUT_MS },
    );
  }

  async postCashBank(companyId: string, user: RequestUser, dto: PostOpeningDto) {
    return this.prisma.$transaction(
      async (tx) => {
        await this.lockState(tx, companyId);
        const parsed = await this.parseCashBank(tx, companyId, dto.csv);
        this.assertPostable('CASH_BANK', parsed, dto.replace);

        const today = businessToday();
        const asOf = toDbDate(today);
        await tx.cashBankOpening.deleteMany({ where: { companyId } });
        const balances = parsed.lines.filter((l): l is CashBankLine & { kind: CashBankKind } => l.kind !== EXPENSE_KIND);
        await tx.cashBankOpening.createMany({
          data: balances.map((l) => ({ companyId, account: l.account, kind: l.kind, amount: l.amount, asOf, createdBy: user.id })),
        });

        // The CASH rows open the office cash book; a re-import replaces them, or is refused if too much was paid out since
        const cash = balances.filter((l) => l.kind === CashBankKind.CASH).map((l) => ({ account: l.account, amount: l.amount }));
        await this.officeCash.replaceOpening(tx, companyId, user.id, today, cash);

        // BANK rows join the bank list and EXPENSE rows the expense heads, with their Tally names
        const ledgers = await this.registerTallyLedgers(tx, companyId, parsed.lines);

        // A bank ledger's name can hold its account number
        const detail = `${balances.map((l) => `${maskBankName(l.account)} ${formatInr(l.amount)}`).join(', ') || 'no balances'}${this.ledgerDetail(ledgers)}`;
        return this.record(tx, companyId, user, 'CASH_BANK', parsed, detail);
      },
      { timeout: POST_TIMEOUT_MS },
    );
  }

  /** What this service holds now. inventory-godown-service composes the whole answer from the contract views. */
  async status(companyId: string) {
    const [state, bills, cashBank, imports] = await Promise.all([
      this.prisma.openingBalanceState.findUnique({ where: { companyId } }),
      this.prisma.customerBill.aggregate({ where: { companyId, opening: true }, _count: { _all: true }, _sum: { amount: true } }),
      this.prisma.cashBankOpening.findMany({ where: { companyId }, orderBy: [{ account: 'asc' }, { id: 'asc' }], take: MAX_CASH_BANK_ACCOUNTS }),
      this.prisma.openingImportLog.findMany({
        where: { companyId },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: MAX_IMPORTS_RETURNED,
      }),
    ]);
    return {
      companyId,
      goLiveAt: state?.goLiveAt?.toISOString() ?? null,
      goLiveBy: state?.goLiveBy ?? null,
      counts: {
        CUSTOMER_BILLS: { entries: bills._count._all, total: toNumber(bills._sum.amount) },
        CASH_BANK: { entries: cashBank.length, total: toNumber(cashBank.reduce((acc, c) => acc.plus(c.amount), ZERO)) },
      },
      cashBank: cashBank.map((c) => ({ account: c.account, kind: c.kind, amount: toNumber(c.amount), asOf: fromDbDate(c.asOf) })),
      imports: imports.map((i) => ({
        id: i.id,
        kind: i.kind,
        label: LABEL[i.kind as OpeningKind] ?? i.kind,
        rows: i.rowCount,
        total: toNumber(i.total),
        replaced: i.replaced,
        at: i.createdAt.toISOString(),
        by: i.createdBy,
      })),
    };
  }

  /** Go-live for this service's kinds: no more imports. Permanent. Calling it again changes nothing. */
  async lock(companyId: string, user: RequestUser) {
    return this.prisma.$transaction(async (tx) => {
      const state = await this.lockState(tx, companyId);
      if (state.goLiveAt) {
        return { companyId, goLiveAt: state.goLiveAt.toISOString(), goLiveBy: state.goLiveBy, alreadyLive: true };
      }
      const updated = await tx.openingBalanceState.update({ where: { companyId }, data: { goLiveAt: new Date(), goLiveBy: user.id } });
      await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.GO_LIVE_MARKED, `Go-live marked for ${companyId}: customer outstandings and cash and bank locked`);
      return { companyId, goLiveAt: updated.goLiveAt!.toISOString(), goLiveBy: updated.goLiveBy, alreadyLive: false };
    });
  }

  /** Row-locks the company's state row so a post and a lock cannot pass each other. */
  private async lockState(tx: Tx, companyId: string) {
    await tx.openingBalanceState.upsert({ where: { companyId }, create: { companyId }, update: {} });
    await tx.$queryRaw`SELECT "companyId" FROM opening_balance_state WHERE "companyId" = ${companyId} FOR UPDATE`;
    return tx.openingBalanceState.findUniqueOrThrow({ where: { companyId } });
  }

  private goLiveMessage(goLiveAt: Date) {
    return `Go-live was marked on ${formatBusinessDate(businessDateOf(goLiveAt))}: opening balances can no longer be imported.`;
  }

  private assertPostable(kind: OpeningKind, parsed: Parsed<unknown>, replace: boolean | undefined) {
    if (parsed.blocked) throw new ConflictException({ error: ERROR_CODES.OPENING_BLOCKED, message: parsed.blocked });
    if (parsed.invalid) {
      throw new BadRequestException({
        error: ERROR_CODES.INVALID_ROWS,
        message: `${countOf(parsed.invalid, 'row')} ${plural(parsed.invalid, 'is', 'are')} refused: fix ${plural(parsed.invalid, 'it', 'them')} and upload the file again.`,
        details: { rows: parsed.rows.filter((r) => !r.ok).slice(0, MAX_ROW_ERRORS_RETURNED) },
      });
    }
    if (parsed.replaces && !replace) {
      throw new ConflictException({
        error: ERROR_CODES.CONFIRM_REPLACE,
        message: `This replaces ${parsed.replaces} earlier opening entr${parsed.replaces === 1 ? 'y' : 'ies'} of ${LABEL[kind].toLowerCase()}: confirm to go ahead.`,
        details: { replaces: parsed.replaces },
      });
    }
  }

  private async record(tx: Tx, companyId: string, user: RequestUser, kind: OpeningKind, parsed: Parsed<unknown>, detail: string) {
    const log = await tx.openingImportLog.create({
      data: { companyId, kind, rowCount: parsed.valid, total: parsed.total, replaced: parsed.replaces > 0, createdBy: user.id },
    });
    await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.OPENING_IMPORTED, `${LABEL[kind]} imported as OPENING entries: ${detail}`);
    return {
      importId: log.id,
      kind,
      posted: parsed.valid,
      valid: parsed.valid,
      total: toNumber(parsed.total),
      replaced: parsed.replaces,
      postedAt: log.createdAt.toISOString(),
    };
  }

  private audit(tx: Tx, companyId: string, user: RequestUser, action: string, detail: string) {
    return tx.customerAuditLog.create({ data: { companyId, action, detail, actorId: user.id, actorRole: user.roleCode } });
  }

  private toPreview(kind: OpeningKind, parsed: Parsed<unknown>, query: PaginationQueryDto) {
    // Refused rows first, so the first page shows what needs fixing
    const ordered = [...parsed.rows].sort((a, b) => Number(a.ok) - Number(b.ok) || a.line - b.line);
    return {
      kind,
      columns: COLUMNS[kind],
      valid: parsed.valid,
      invalid: parsed.invalid,
      total: toNumber(parsed.total),
      replaces: parsed.replaces,
      blocked: parsed.blocked,
      ...buildPaginatedResponse(ordered.slice(query.skip, query.skip + query.limit), ordered.length, query.page, query.limit),
    };
  }

  private async parseBills(tx: Tx, companyId: string, text: string): Promise<Parsed<BillLine>> {
    const { rows: dataRows, col } = readFile('CUSTOMER_BILLS', text);
    const refs = dataRows.map((r) => col(r, 'customer'));
    const findCustomer = await this.loadCustomers(tx, companyId, refs);
    const named = [...new Set(refs.map((r) => findCustomer(r)?.id).filter((id): id is string => !!id))];
    const invoiced = await this.loadInvoiceRefs(tx, companyId, named, dataRows.map((r) => col(r, 'bill_ref')));
    const today = businessToday();

    const rows: OpeningRow[] = [];
    const lines: BillLine[] = [];
    const seen = new Set<string>();
    dataRows.forEach((r, i) => {
      const line = i + 2;
      const [customerRef, ref, billDate, dueRaw, amountRaw] = COLUMNS.CUSTOMER_BILLS.map((c) => col(r, c));
      const cells = [customerRef, ref, billDate, dueRaw || '-', amountRaw];
      const fail = (error: string) => {
        rows.push({ line, ok: false, error, cells, amount: 0 });
      };

      const customer = findCustomer(customerRef);
      if (!customer) return fail(`Unknown customer “${customerRef}” (use the code or the Tally ledger name)`);
      if (!ref) return fail('Enter the bill reference');
      if (ref.length > MAX_REF_LENGTH) return fail(`The bill reference is longer than ${MAX_REF_LENGTH} characters`);
      if (!isRealDate(billDate) || billDate > today) return fail('Bill date is YYYY-MM-DD and not in the future');
      if (dueRaw && (!isRealDate(dueRaw) || dueRaw < billDate)) return fail('Due date is YYYY-MM-DD, on or after the bill date (or blank)');
      const amount = parseAmount(amountRaw);
      if (!amount || !amount.greaterThan(0)) return fail('Amount must be above 0');
      if (amount.greaterThan(MAX_AMOUNT)) return fail('Amount is too large');
      const key = `${customer.id}|${norm(ref)}`;
      if (seen.has(key)) return fail(`${ref} for ${customer.name} is on an earlier line`);
      seen.add(key);
      if (invoiced.has(key)) return fail(`${ref} is already an invoice in this book`);

      // A blank due date follows the customer's terms from the bill date (D-C1): the same dueDateFor as order-sales' invoicing
      const dueDate = dueRaw || dueDateFor(customer.creditDays, cycleOf(customer.creditCycle), billDate);
      lines.push({ customerId: customer.id, ref, billDate, dueDate, amount });
      rows.push({ line, ok: true, error: null, cells: [customer.name, ref, billDate, dueDate, amount.toFixed(2)], amount: toNumber(amount) });
    });

    const [state, replaces, touched] = await Promise.all([
      tx.openingBalanceState.findUnique({ where: { companyId } }),
      tx.customerBill.count({ where: { companyId, opening: true } }),
      tx.$queryRaw<{ touched: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM customer_bills b
           WHERE b."companyId" = ${companyId} AND b.opening
             AND (b.pending <> b.amount OR EXISTS (SELECT 1 FROM bill_allocations a WHERE a."billId" = b.id))
        ) AS touched`,
    ]);
    const blocked = state?.goLiveAt
      ? this.goLiveMessage(state.goLiveAt)
      : touched[0]?.touched
        ? 'Collections have already been taken against the opening outstandings: they can no longer be replaced.'
        : null;
    return summarise(rows, lines, (l) => l.amount, replaces, blocked);
  }

  private async parseCashBank(tx: Tx, companyId: string, text: string): Promise<Parsed<CashBankLine>> {
    const { rows: dataRows, col } = readFile('CASH_BANK', text);
    const rows: OpeningRow[] = [];
    const lines: CashBankLine[] = [];
    const seen = new Set<string>();
    dataRows.forEach((r, i) => {
      const line = i + 2;
      const [account, kindRaw, amountRaw, groupRaw, sampledRaw] = COLUMNS.CASH_BANK.map((c) => col(r, c));
      const cells = [account, kindRaw, amountRaw, groupRaw, sampledRaw];
      const fail = (error: string) => {
        rows.push({ line, ok: false, error, cells, amount: 0 });
      };

      const kind = kindRaw.toUpperCase();
      if (!account) return fail('Name the cash or bank account (as the Tally ledger)');
      if (account.length > MAX_ACCOUNT_LENGTH) return fail(`The account name is longer than ${MAX_ACCOUNT_LENGTH} characters`);
      if (!TALLY_NAME.test(account)) return fail('The account name holds a character Tally cannot take');
      if (kind !== CashBankKind.CASH && kind !== CashBankKind.BANK && kind !== EXPENSE_KIND) return fail('Kind is CASH, BANK or EXPENSE');
      if (seen.has(norm(account))) return fail(`${account} is on an earlier line`);

      if (kind === EXPENSE_KIND) {
        const amount = amountRaw ? parseAmount(amountRaw) : ZERO;
        if (!amount || !amount.isZero()) return fail('An expense ledger carries no opening balance: leave the amount 0');
        if (groupRaw.length > MAX_ACCOUNT_LENGTH) return fail(`The group is longer than ${MAX_ACCOUNT_LENGTH} characters`);
        if (groupRaw && !TALLY_NAME.test(groupRaw)) return fail('The group holds a character Tally cannot take');
        if (sampledRaw && !/^\d+$/.test(sampledRaw)) return fail('sampled_count is a whole number, 0 or more');
        const sampledCount = sampledRaw ? Number(sampledRaw) : null;
        if (sampledCount !== null && sampledCount > MAX_SAMPLED_COUNT) return fail('sampled_count is too large');
        seen.add(norm(account));
        lines.push({ account, kind, amount: ZERO, group: groupRaw || null, sampledCount });
        rows.push({ line, ok: true, error: null, cells: [account, kind, '0.00', groupRaw, sampledCount === null ? '' : String(sampledCount)], amount: 0 });
        return;
      }

      if (groupRaw || sampledRaw) return fail('group and sampled_count are for EXPENSE rows only');
      const amount = parseAmount(amountRaw);
      if (!amount) return fail('Amount is a number (negative for an overdraft)');
      if (amount.abs().greaterThan(MAX_AMOUNT)) return fail('Amount is too large');
      seen.add(norm(account));

      lines.push({ account, kind, amount, group: null, sampledCount: null });
      rows.push({ line, ok: true, error: null, cells: [account, kind, amount.toFixed(2), '', ''], amount: toNumber(amount) });
    });

    const [state, replaces] = await Promise.all([
      tx.openingBalanceState.findUnique({ where: { companyId } }),
      tx.cashBankOpening.count({ where: { companyId } }),
    ]);
    return summarise(rows, lines, (l) => l.amount, replaces, state?.goLiveAt ? this.goLiveMessage(state.goLiveAt) : null);
  }

  /**
   * The demo's real-data builder: a BANK row's account is a Tally bank ledger, an EXPENSE row's a ledger under an expense group.
   * Matched case-insensitively by Tally name, then by name: a row already on the list gets its Tally name if it had none (and a
   * head its group and sampled count); a new one is added with name and Tally name alike. A row whose list entry already posts
   * to another Tally ledger is left alone: the supervisor chose that. Nothing is removed, as vouchers point at these rows.
   */
  private async registerTallyLedgers(tx: Tx, companyId: string, lines: CashBankLine[]): Promise<LedgerTally> {
    const out: LedgerTally = { banksAdded: 0, banksNamed: 0, headsAdded: 0, headsUpdated: 0, kept: [] };
    const banks = lines.filter((l) => l.kind === CashBankKind.BANK);
    const heads = lines.filter((l) => l.kind === EXPENSE_KIND);
    const key = (s: string | null) => (s ?? '').toUpperCase().replace(/\s+/g, ' ').trim();
    const find = <T extends { name: string; tallyName: string | null }>(rows: T[], account: string) =>
      rows.find((r) => r.tallyName && key(r.tallyName) === key(account)) ?? rows.find((r) => key(r.name) === key(account)) ?? null;

    if (banks.length) {
      const rows = await tx.bankAccount.findMany({ where: { companyId } });
      for (const l of banks) {
        const hit = find(rows, l.account);
        if (!hit) {
          rows.push(await tx.bankAccount.create({ data: { companyId, name: l.account, tallyName: l.account } }));
          out.banksAdded++;
        } else if (!hit.tallyName) {
          Object.assign(hit, await tx.bankAccount.update({ where: { id: hit.id }, data: { tallyName: l.account } }));
          out.banksNamed++;
        } else if (key(hit.tallyName) !== key(l.account)) out.kept.push(maskBankName(l.account));
      }
    }
    if (heads.length) {
      const rows = await tx.expenseHead.findMany({ where: { companyId } });
      for (const l of heads) {
        const hit = find(rows, l.account);
        if (!hit) {
          rows.push(await tx.expenseHead.create({ data: { companyId, name: l.account, tallyName: l.account, group: l.group, sampledCount: l.sampledCount ?? 0 } }));
          out.headsAdded++;
          continue;
        }
        if (hit.tallyName && key(hit.tallyName) !== key(l.account)) {
          out.kept.push(l.account);
          continue;
        }
        const data: Prisma.ExpenseHeadUpdateInput = {};
        if (!hit.tallyName) data.tallyName = l.account;
        if (l.group !== null && l.group !== hit.group) data.group = l.group;
        if (l.sampledCount !== null && l.sampledCount !== hit.sampledCount) data.sampledCount = l.sampledCount;
        if (Object.keys(data).length) {
          Object.assign(hit, await tx.expenseHead.update({ where: { id: hit.id }, data }));
          out.headsUpdated++;
        }
      }
    }
    return out;
  }

  private ledgerDetail(t: LedgerTally) {
    const parts = [
      t.banksAdded || t.banksNamed ? `bank list: ${t.banksAdded} added, ${t.banksNamed} given a Tally name` : '',
      t.headsAdded || t.headsUpdated ? `expense heads: ${t.headsAdded} added, ${t.headsUpdated} updated` : '',
      t.kept.length ? `kept on another Tally ledger: ${t.kept.join(', ')}` : '',
    ].filter(Boolean);
    return parts.length ? `; ${parts.join('; ')}` : '';
  }

  /** Resolves file references by code, then Tally ledger name, then name. Only the customers the file names are loaded. */
  private async loadCustomers(tx: Tx, companyId: string, refs: string[]) {
    const keys = [...new Set(refs.map(norm).filter(Boolean))];
    if (keys.length === 0) return () => null;
    // Reads the book's customers once, whatever the file names: their codes and names cleaned as the file's are, which no index holds
    const matches = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM customers
       WHERE "companyId" = ${companyId}
         AND (lower(trim(regexp_replace(code, '\\s+', ' ', 'g'))) = ANY(${keys}::text[])
           OR lower(trim(regexp_replace(name, '\\s+', ' ', 'g'))) = ANY(${keys}::text[])
           OR lower(trim(regexp_replace("tallyName", '\\s+', ' ', 'g'))) = ANY(${keys}::text[]))
       ORDER BY code`;
    const read = await inChunks(matches.map((m) => m.id), (ids) =>
      tx.customer.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, tallyName: true, creditDays: true, creditCycle: true }, take: ids.length }),
    );
    const byId = new Map(read.map((c) => [c.id, c]));
    // In code order, as the statement above gives them: the first of two with one name is the one a row means
    const customers = matches.flatMap((m) => byId.get(m.id) ?? []);
    type Found = (typeof customers)[number];
    const byCode = new Map<string, Found>();
    const byTally = new Map<string, Found>();
    const byName = new Map<string, Found>();
    const first = (map: Map<string, Found>, key: string, c: Found) => {
      if (!map.has(key)) map.set(key, c);
    };
    for (const c of customers) {
      first(byCode, norm(c.code), c);
      if (c.tallyName) first(byTally, norm(c.tallyName), c);
      first(byName, norm(c.name), c);
    }
    return (ref: string): Found | null => {
      const k = norm(ref);
      return byCode.get(k) ?? byTally.get(k) ?? byName.get(k) ?? null;
    };
  }

  /** The customer|reference pairs of the file that are already real invoices (bills not from an opening import). */
  private async loadInvoiceRefs(tx: Tx, companyId: string, customerIds: string[], refs: string[]) {
    const keys = [...new Set(refs.map(norm).filter(Boolean))];
    if (customerIds.length === 0 || keys.length === 0) return new Set<string>();
    // Reads the bills of the file's customers, before go-live; MAX_BINDS customers a statement
    const rows = await inChunks(customerIds, (ids) => tx.$queryRaw<{ customerId: string; ref: string }[]>`
      SELECT "customerId", lower(trim(regexp_replace(ref, '\\s+', ' ', 'g'))) AS ref
        FROM customer_bills
       WHERE "companyId" = ${companyId}
         AND NOT opening
         AND "customerId" = ANY(${ids}::text[])
         AND lower(trim(regexp_replace(ref, '\\s+', ' ', 'g'))) = ANY(${keys}::text[])`, MAX_BINDS);
    return new Set(rows.map((r) => `${r.customerId}|${r.ref}`));
  }
}
