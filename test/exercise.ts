/**
 * In-process exercise of what can run without PostgreSQL, Redis or Kafka: the demo's office cash and closing cases (a4.test.ts),
 * reversal, idempotency, company scope, masking and validation, on a fake Prisma. The fake models the row semantics the real SQL
 * promises; it does not prove the SQL itself. test/office-cash-concurrency.ts does, on a throwaway database.
 *
 *   npx ts-node test/exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { spawnSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ForbiddenException, HttpException, Logger, ValidationPipe, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CashBankKind, Prisma } from '@prisma/client';
import { dec, ZERO } from '../src/common/utils/money.util';
import { lineAmounts } from '../src/common/utils/gst-calc.util';
import { addDays, businessDateOf, businessToday, toDbDate } from '../src/common/utils/date.util';
import { documentNumberYear, onCreditNoteSeries, onYearlySeries } from '../src/common/utils/document-sequence.util';
import { broughtInNo, NUMBER_USED, originColumns } from '../src/common/utils/tally-bring-in.util';
import { receiptText, voucherText } from '../src/common/utils/voucher-number.util';
import { maskBankName } from '../src/common/utils/mask.util';
import { ERROR_CODES, KAFKA_EVENTS } from '../src/common/constants/business.constants';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { PermissionsGuard } from '../src/common/guards/permissions.guard';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { ComplianceSettingsReaderService } from '../src/infrastructure/readers/compliance-settings-reader.service';
import { CounterService } from '../src/modules/counter/counter.service';
import { CloseCounterDto } from '../src/modules/counter/dto/counter.dto';
import { OpeningService } from '../src/modules/opening/opening.service';
import { OfficeCashBookService } from '../src/modules/office-cash/office-cash-book.service';
import { OfficeCashController } from '../src/modules/office-cash/office-cash.controller';
import { OfficeCashService } from '../src/modules/office-cash/office-cash.service';
import { ApprovePettyDto, CashToMdDto, ContraDto, RaisePettyDto, RejectPettyDto, ReverseVoucherDto, SaveBankDto, SaveHeadDto, SaveListItemDto } from '../src/modules/office-cash/dto/office-cash.dto';
import { nullFieldsOf, SearchCustomersQueryDto, UpdateCustomerDto, UpdateCustomerEmailDto } from '../src/modules/customers/dto/customer.dto';
import { CustomersService } from '../src/modules/customers/customers.service';
import { CustomerImportService } from '../src/modules/customers/customer-import.service';
import { CustomersController } from '../src/modules/customers/customers.controller';
import { changesOf, csvRowOf, CUSTOMER_CSV_COLUMNS, describeChanges, groupStep, gstinMatchesState, readCustomerRow } from '../src/modules/customers/customer-master.rules';
import { CustomerLedgerQueryDto } from '../src/modules/customers/dto/customer.dto';
import { AGE_BUCKETS, ageBucket, daysOverdue } from '../src/modules/customers/ageing.util';
import { ListCreditNotesQueryDto } from '../src/modules/credit-notes/dto/credit-note.dto';
import { CreditNotesService, flagWhere } from '../src/modules/credit-notes/credit-notes.service';
import { agedOpen, assessCredit } from '../src/modules/customers/credit-standing.service';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { encodeCursor } from '../src/common/dto/cursor';
import { ReceivablesController } from '../src/modules/receivables/receivables.controller';
import { ListReceiptsQueryDto, ReceivablesOverviewQueryDto } from '../src/modules/receivables/dto/receivables.dto';
import { ReceiptLedgerService } from '../src/modules/receivables/receipt-ledger.service';
import { bucketBounds, ReceivablesService } from '../src/modules/receivables/receivables.service';
import { SERVICE_METADATA } from '../src/common/constants/service.constant';

// Who numbers each series (0.2.0 step 4-3): the ERP, so receipts, credit notes and office cash vouchers are minted as before
const ERP_NUMBERING: any = { numberedBy: async () => 'ERP' };

Logger.overrideLogger(false);

const results: { name: string; ok: boolean; error?: string }[] = [];

async function check(name: string, run: () => unknown | Promise<unknown>) {
  try {
    await run();
    results.push({ name, ok: true });
  } catch (err: any) {
    results.push({ name, ok: false, error: err?.message ?? String(err) });
  }
}

// ---------------------------------------------------------------------------
// A fake Prisma: rows in arrays, unique keys, rollback on a throw
// ---------------------------------------------------------------------------

type Row = Record<string, any>;

const isDecimal = (v: unknown) => Prisma.Decimal.isDecimal(v);
const isPlain = (v: unknown) => !!v && typeof v === 'object' && !(v instanceof Date) && !isDecimal(v) && !Array.isArray(v);

function same(a: any, b: any) {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (isDecimal(a) || isDecimal(b)) return a !== null && a !== undefined && b !== null && b !== undefined && dec(a).equals(dec(b));
  return (a ?? null) === (b ?? null);
}

function compare(a: any, b: any) {
  if (a instanceof Date) return a.getTime() - b.getTime();
  if (isDecimal(a) || isDecimal(b)) return dec(a).comparedTo(dec(b));
  return a < b ? -1 : a > b ? 1 : 0;
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as Row[]).some((w) => matches(row, w));
    if (!isPlain(want)) return same(row[key], want);
    return Object.entries(want as Row).every(([op, value]) => {
      if (op === 'not') return !same(row[key], value);
      if (op === 'in') return (value as any[]).some((x) => same(row[key], x));
      if (op === 'notIn') return !(value as any[]).some((x) => same(row[key], x));
      if (row[key] === null || row[key] === undefined) return false;
      if (op === 'gt') return compare(row[key], value) > 0;
      if (op === 'gte') return compare(row[key], value) >= 0;
      if (op === 'lt') return compare(row[key], value) < 0;
      if (op === 'some') return true;
      throw new Error(`fake where: ${op}`);
    });
  });
}

/** { companyId_sourceRequestId: { ... } } and { id } alike */
function flatten(where: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(where)) {
    if (k.includes('_') && isPlain(v)) Object.assign(out, v);
    else out[k] = v;
  }
  return out;
}

function sorted(rows: Row[], orderBy?: Row | Row[]) {
  const orders = orderBy ? (Array.isArray(orderBy) ? orderBy : [orderBy]) : [];
  return [...rows].sort((a, b) => {
    for (const order of orders) {
      const [field, dir] = Object.entries(order)[0] as [string, string];
      const c = compare(a[field], b[field]);
      if (c) return dir === 'asc' ? c : -c;
    }
    return 0;
  });
}

function uniqueError(target: string) {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'fake', meta: { target: [target] } });
}

interface TableOptions {
  unique?: ((r: Row) => string | null)[];
  uniqueNames?: string[];
  defaults?: () => Row;
  include?: Record<string, (row: Row) => Row | null>;
}

class FakeDb {
  tables: Record<string, Row[]> = {};
  sequences: Record<string, number> = {};
  private seq = 0;
  private ids = 0;

  constructor(private readonly opts: Record<string, TableOptions>) {}

  rows(name: string) {
    return (this.tables[name] ??= []);
  }

  nextSeq() {
    return ++this.seq;
  }

  nextId(prefix: string) {
    return `${prefix}-${++this.ids}`;
  }

  table(name: string) {
    const db = this;
    const o = db.opts[name] ?? {};
    const withIncludes = (row: Row | null, include?: Row) => {
      if (!row || !include) return row;
      const out = { ...row };
      for (const key of Object.keys(include)) {
        if (o.include?.[key]) out[key] = o.include[key](row);
      }
      return out;
    };
    const assertUnique = (row: Row, except?: Row) => {
      (o.unique ?? []).forEach((key, i) => {
        const value = key(row);
        if (value === null) return;
        if (db.rows(name).some((r) => r !== except && key(r) === value)) throw uniqueError(o.uniqueNames?.[i] ?? `${name}_unique_${i}`);
      });
    };
    return {
      findUnique: async ({ where, include }: Row) => withIncludes(db.rows(name).find((r) => matches(r, flatten(where))) ?? null, include),
      findUniqueOrThrow: async ({ where, include }: Row) => {
        const row = db.rows(name).find((r) => matches(r, flatten(where)));
        if (!row) throw new Error(`${name} not found`);
        return withIncludes(row, include);
      },
      findFirst: async ({ where, orderBy, include }: Row) => withIncludes(sorted(db.rows(name).filter((r) => matches(r, where)), orderBy)[0] ?? null, include),
      findMany: async ({ where, orderBy, take, include }: Row = {}) =>
        sorted(db.rows(name).filter((r) => matches(r, where)), orderBy)
          .slice(0, take ?? undefined)
          .map((r) => withIncludes(r, include)!),
      count: async ({ where }: Row = {}) => db.rows(name).filter((r) => matches(r, where)).length,
      aggregate: async ({ where, _sum, _count }: Row) => {
        const rows = db.rows(name).filter((r) => matches(r, where));
        const sum: Row = {};
        for (const field of Object.keys(_sum ?? {})) {
          const present = rows.filter((r) => r[field] !== null && r[field] !== undefined);
          sum[field] = present.length ? present.reduce((acc, r) => acc.plus(dec(r[field])), ZERO) : null;
        }
        return { _sum: sum, _count: _count ? { _all: rows.length } : undefined };
      },
      create: async ({ data }: Row) => {
        const row: Row = { id: db.nextId(name), createdAt: new Date(), ...(o.defaults?.() ?? {}), ...data };
        assertUnique(row);
        db.rows(name).push(row);
        return row;
      },
      createMany: async ({ data }: Row) => {
        for (const d of data) db.rows(name).push({ id: db.nextId(name), createdAt: new Date(), ...d });
        return { count: data.length };
      },
      update: async ({ where, data }: Row) => {
        const row = db.rows(name).find((r) => matches(r, flatten(where)));
        if (!row) throw new Error(`${name} not found`);
        assertUnique({ ...row, ...data }, row);
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = db.rows(name).filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      deleteMany: async ({ where }: Row) => {
        const keep = db.rows(name).filter((r) => !matches(r, where));
        const count = db.rows(name).length - keep.length;
        db.tables[name] = keep;
        return { count };
      },
      upsert: async ({ where, create, update }: Row) => {
        const row = db.rows(name).find((r) => matches(r, flatten(where)));
        if (row) return Object.assign(row, update);
        const made = { id: db.nextId(name), ...create };
        db.rows(name).push(made);
        return made;
      },
    };
  }
}

function bookSql(db: FakeDb, sql: string, values: any[]): any {
  // The counter day's hold (0.2.0 F11): one process, one request at a time here, so the lock has nothing to wait for
  if (sql.includes('pg_advisory_xact_lock')) return [{}];
  const book = (companyId: string) => db.rows('officeCashBook').find((b) => b.companyId === companyId);
  if (sql.includes('INSERT INTO document_sequences')) {
    const key = values[0] as string;
    db.sequences[key] = (db.sequences[key] ?? 0) + 1;
    return [{ issued: db.sequences[key] }];
  }
  if (sql.includes('balance = balance -')) {
    const [amount, companyId] = [dec(values[0]), values[1] as string];
    const row = book(companyId);
    if (!row || dec(row.balance).lt(amount)) return [];
    row.balance = dec(row.balance).minus(amount);
    return [{ balance: row.balance, at: new Date() }];
  }
  if (sql.includes('INSERT INTO office_cash_books') && sql.includes('DO NOTHING')) {
    if (!book(values[0])) db.rows('officeCashBook').push({ companyId: values[0], balance: ZERO });
    return 1;
  }
  if (sql.includes('INSERT INTO office_cash_books')) {
    const [companyId, amount] = [values[0] as string, dec(values[1])];
    let row = book(companyId);
    if (!row) db.rows('officeCashBook').push((row = { companyId, balance: ZERO }));
    row.balance = dec(row.balance).plus(amount);
    return [{ balance: row.balance, at: new Date() }];
  }
  if (sql.includes('balance = balance +')) {
    const [delta, companyId] = [dec(values[0]), values[1] as string];
    const row = book(companyId);
    if (!row || dec(row.balance).plus(delta).lt(0)) return [];
    row.balance = dec(row.balance).plus(delta);
    return [{ balance: row.balance }];
  }
  if (sql.includes('SELECT DISTINCT r."tripId"')) {
    // The trips whose driver still holds cash or a cheque (CounterService.tripsWithDriverCash): [companyId, limit]
    const held = db.rows('receipt').filter((r) => r.companyId === values[0] && r.context === 'DELIVERY' && r.cashCustody === 'HELD' && r.tripId && (dec(r.cashAmount).gt(0) || (r.components ?? []).some((c: Row) => c.mode === 'CHEQUE')));
    return [...new Set(held.map((r) => r.tripId as string))].sort().slice(0, values[1]).map((tripId) => ({ tripId }));
  }
  if (sql.includes('r.context = \'DELIVERY\'') && sql.includes('r."tripId" = ANY')) {
    // What trips took (CounterService.takingsOf): [tripIds, companyId]
    const taken = sorted(db.rows('receipt').filter((r) => values[0].includes(r.tripId) && r.companyId === values[1] && r.context === 'DELIVERY'), [{ createdAt: 'asc' }, { id: 'asc' }]);
    if (sql.includes('SUM(r."cashAmount")')) return [...new Set(taken.map((r) => r.tripId))].map((tripId) => ({ tripId, cash: taken.filter((r) => r.tripId === tripId).reduce((acc, r) => acc.plus(r.cashAmount), ZERO) }));
    return taken.flatMap((r) => (r.components ?? []).filter((c: Row) => c.mode === 'CHEQUE').map((c: Row) => ({ tripId: r.tripId, receiptId: r.id, receiptNo: r.receiptNo, orderId: r.orderId, ...c })));
  }
  if (sql.includes('FROM office_cash_entries')) {
    // What came after `to`: none is given here (test/list-filters.ts). Without dates the page's own clauses for them are empty
    if (sql.includes('SUM(')) return [{ moved: null }];
    values = values.filter((v) => v !== Prisma.empty);
    let balance = ZERO;
    const lines = sorted(db.rows('officeCashEntry').filter((e) => e.companyId === values[0]), [{ at: 'asc' }, { seq: 'asc' }]).map((e) => {
      balance = balance.plus(e.cashIn).minus(e.cashOut);
      return { ...e, balance };
    });
    // The page of GET /office-cash/entries after a cursor: [companyId, at, seq, limit]
    const newer = (e: Row) => e.at.getTime() > new Date(values[1]).getTime() || (e.at.getTime() === new Date(values[1]).getTime() && Number(e.seq) >= Number(values[2]));
    const newestFirst = values.length === 4 ? lines.reverse().filter((e) => !newer(e)) : lines.reverse();
    return newestFirst.slice(0, values[values.length - 1] as number);
  }
  if (sql.includes('FOR UPDATE')) return [];
  throw new Error(`fake SQL: ${sql.slice(0, 80)}`);
}

const MODELS = ['officeCashBook', 'officeCashEntry', 'mdCashVoucher', 'contraVoucher', 'pettyVoucher', 'bankAccount', 'expenseHead', 'customerAuditLog', 'outboxEvent', 'counterOpening', 'counterClosing', 'receipt', 'cashHandover', 'openingBalanceState', 'cashBankOpening', 'openingImportLog', 'documentSequence'];

function fakePrisma() {
  const voucherKeys = [(r: Row) => `${r.companyId}:${r.voucherNo}`, (r: Row) => `${r.companyId}:${r.sourceRequestId}`];
  const voucherNames = ['voucherNo', 'sourceRequestId'];
  const listKeys = [
    (r: Row) => `${r.companyId}:${String(r.name).toUpperCase()}`,
    (r: Row) => (r.sourceRequestId ? `${r.companyId}:${r.sourceRequestId}` : null),
    (r: Row) => (r.tallyName ? `${r.companyId}:${String(r.tallyName).toUpperCase()}` : null),
  ];
  const listNames = ['bank_accounts_companyId_name_ci', 'sourceRequestId', 'bank_accounts_companyId_tallyName_ci'];
  const db: FakeDb = new FakeDb({
    officeCashEntry: { defaults: () => ({ seq: db.nextSeq(), at: new Date(), cashIn: ZERO, cashOut: ZERO, reversesEntryId: null }), unique: [(r) => r.reversesEntryId ?? null], uniqueNames: ['reversesEntryId'] },
    mdCashVoucher: { unique: voucherKeys, uniqueNames: voucherNames, defaults: () => ({ reversedAt: null, reversedBy: null, reversalReason: null, reversalRequestId: null }) },
    contraVoucher: {
      unique: voucherKeys,
      uniqueNames: voucherNames,
      defaults: () => ({ reversedAt: null, reversedBy: null, reversalReason: null, reversalRequestId: null }),
      include: { fromBank: (r) => db.rows('bankAccount').find((b) => b.id === r.fromBankId) ?? null, toBank: (r) => db.rows('bankAccount').find((b) => b.id === r.toBankId) ?? null },
    },
    pettyVoucher: {
      unique: voucherKeys,
      uniqueNames: voucherNames,
      defaults: () => ({ decidedBy: null, decidedAt: null, decisionNote: null, decisionRequestId: null, paidAt: null, reversedAt: null, reversedBy: null, reversalReason: null, reversalRequestId: null }),
      include: { head: (r) => db.rows('expenseHead').find((h) => h.id === r.headId) ?? null },
    },
    bankAccount: { unique: listKeys, uniqueNames: listNames, defaults: () => ({ active: true, tallyName: null }) },
    expenseHead: { unique: listKeys, uniqueNames: listNames, defaults: () => ({ active: true, tallyName: null, group: null, sampledCount: 0 }) },
    counterOpening: { defaults: () => ({ openedAt: new Date() }) },
    counterClosing: { unique: [(r) => `${r.companyId}:${r.date.toISOString()}:${r.counterId}`], uniqueNames: ['date'], defaults: () => ({ closedAt: new Date() }) },
  });

  const prisma: any = {
    db,
    $queryRaw: async (strings: TemplateStringsArray, ...values: any[]) => bookSql(db, strings.join('?'), values),
    $executeRaw: async (strings: TemplateStringsArray, ...values: any[]) => bookSql(db, strings.join('?'), values),
    $transaction: async (arg: any) => {
      if (Array.isArray(arg)) return Promise.all(arg);
      const saved = Object.fromEntries(Object.entries(db.tables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]));
      const sequences = { ...db.sequences };
      try {
        return await arg(prisma);
      } catch (err) {
        db.tables = saved;
        db.sequences = sequences;
        throw err;
      }
    },
  };
  for (const model of MODELS) prisma[model] = db.table(model);
  return prisma;
}

// ---------------------------------------------------------------------------
// The people and the services
// ---------------------------------------------------------------------------

const person = (id: string, name: string, roleCode: string, permissions: string[], companies = ['CTL', 'FS']): RequestUser => ({ id, code: id, name, email: `${id}@x`, roleId: roleCode, roleCode, roleName: roleCode, permissions, sessionId: 's', companies });

const BILLING_PERMISSIONS = [PERMISSIONS.OFFICE_CASH_VIEW, PERMISSIONS.OFFICE_CASH_MD_PAYOUT, PERMISSIONS.OFFICE_CASH_CONTRA, PERMISSIONS.PETTY_CASH_RAISE, PERMISSIONS.CASH_DESK_RECONCILE, PERMISSIONS.CASH_DESK_CLOSE];
const ANJALI = person('usr-anjali', 'Anjali M (Billing)', 'BILLING', BILLING_PERMISSIONS);
const ARUN = person('usr-arun', 'Arun (Supervisor)', 'ADMIN', ['*']);
const MOHAN = person('usr-mohan', 'Mohan (MD)', 'MD', [PERMISSIONS.OFFICE_CASH_VIEW]);
const MANOJ = person('usr-manoj', 'Manoj K (Inventory)', 'INVENTORY', []);

const FY = documentNumberYear();
const today = () => businessToday();
const FLOAT = { '500': 8 };
const SETTINGS = { warnPct: 80, overdueGraceDays: 30, changeFloat: dec(4000), creditNoteLimit: dec(5000), pettyCashLimit: dec(2000), officeCashLedger: 'CASH IN HAND - OFFICE', mdCashLedger: 'CASH TAKEN BY MD' };

let keySeq = 0;
const key = () => `req-${++keySeq}`;
// The core columns every Tally voucher view ends with (0.2.0 piece 13), after changed_at: erp_ref, voucher_kind, version, invoiced_at,
// tally_number (the number: minted on an ERP series, else empty until Tally's comes, 0.2.0 step 4-3), and cancelled on a view that had none (a receipt's: reversed, or its
// Cancel requested, 0.2.0 piece 13a)
const coreTail = (alias: string) =>
  `(?:\\s*--[^\\n]*)*\\s+'choice-erp:' \\|\\| ${alias}\\."companyId" \\|\\| ':[A-Z_]+:' \\|\\| ${alias}\\.id::text AS erp_ref,\\s+'[A-Z_]+'::text\\s+AS voucher_kind,` +
  `\\s+${alias}\\."tallyVersion"\\s+AS version,\\s+${alias}\\."(?:invoicedAt|issuedAt)"\\s+AS invoiced_at,\\s+(?:${alias}\\."(?:receiptNo|cnNo|voucherNo|refundTallyNo)"|NULL::text)\\s+AS tally_number(?:,\\s+(?:FALSE|\\(${alias}\\.status = 'REVERSED' OR ${alias}\\."tallyRequest" IS NOT DISTINCT FROM 'CANCEL'\\))\\s+AS cancelled)?`;

function world(opening = 10000) {
  const prisma = fakePrisma();
  const db: FakeDb = prisma.db;
  const settings: any = { getSettings: async () => SETTINGS, creditRulesForDisplay: async () => SETTINGS };
  const staff: any = { namesOf: async (ids: string[]) => new Map(ids.filter(Boolean).map((id) => [id, `${id} (Role)`])) };
  const book = new OfficeCashBookService(new OutboxService());
  const office = new OfficeCashService(prisma, book, settings, staff, new OutboxService(), undefined, ERP_NUMBERING);
  const supplierPayments: any[] = [];
  const procurement: any = { counterPayments: async () => supplierPayments };
  const logistics: any = { tripsOf: async () => new Map(), countCollectorTrips: async () => ({ count: 0, capped: false }) };
  const orders: any = { ordersOf: async () => new Map() };
  const counter = new CounterService(prisma, new OutboxService(), settings, logistics, orders, procurement, staff, book);
  const openingService = new OpeningService(prisma, book);

  for (const companyId of ['CTL', 'FS']) {
    if (opening > 0) {
      db.rows('officeCashBook').push({ companyId, balance: dec(opening) });
      db.rows('officeCashEntry').push({ id: `ofc-opening-${companyId}`, seq: db.nextSeq(), companyId, at: new Date(Date.now() - 86400000), date: toDbDate(today()), kind: 'OPENING', ref: 'OPENING', cashIn: dec(opening), cashOut: ZERO, narration: 'Opening balance (DEMO)', actorId: 'usr-arun', closingId: null, voucherId: null, creditNoteId: null, reversesEntryId: null });
    }
  }
  db.rows('bankAccount').push(
    { id: 'bank-1', companyId: 'CTL', name: 'Anantha Demo Bank', tallyName: null, active: true },
    { id: 'bank-2', companyId: 'CTL', name: 'Malabar Demo Bank', tallyName: null, active: true },
    { id: 'bank-fs', companyId: 'FS', name: 'Pettah Demo Bank', tallyName: null, active: true },
  );
  db.rows('expenseHead').push(
    { id: 'head-01', companyId: 'CTL', name: 'Loading and unloading', tallyName: null, group: null, sampledCount: 0, active: true },
    { id: 'head-05', companyId: 'CTL', name: 'Tea and snacks', tallyName: null, group: null, sampledCount: 0, active: true },
    { id: 'head-fs', companyId: 'FS', name: 'Courier', tallyName: null, group: null, sampledCount: 0, active: true },
  );

  const balance = (companyId = 'CTL') => Number(dec(db.rows('officeCashBook').find((b) => b.companyId === companyId)?.balance).toFixed(2));
  const lines = (companyId = 'CTL') => sorted(db.rows('officeCashEntry').filter((e) => e.companyId === companyId), [{ at: 'asc' }, { seq: 'asc' }]);
  const events = () => db.rows('outboxEvent').map((e) => e.value as Row);
  const auditTexts = () => db.rows('customerAuditLog').map((a) => a.detail as string);
  const cashToMd = (amount: number, user = ANJALI, note?: string) => office.cashToMd('CTL', user, { sourceRequestId: key(), amount, note });
  const contra = (body: Partial<ContraDto>, user = ANJALI) => office.recordContra('CTL', user, { sourceRequestId: key(), type: 'DEPOSIT', amount: 1, ...body } as ContraDto);
  const petty = (amount: number, headId = 'head-01', paidTo = 'Crew', user = ANJALI) => office.raisePetty('CTL', user, { sourceRequestId: key(), headId, paidTo, amount });
  const openToday = () => counter.openCounter('CTL', ANJALI, { denominations: FLOAT });
  return { prisma, db, office, counter, book, logistics, openingService, supplierPayments, balance, lines, events, auditTexts, cashToMd, contra, petty, openToday };
}

async function refuses(run: () => unknown, status: number, code: string, message?: RegExp) {
  try {
    await run();
  } catch (err: any) {
    assert.ok(err instanceof HttpException, `expected an HTTP refusal, got ${err?.message}`);
    assert.strictEqual(err.getStatus(), status, `status ${err.getStatus()}: ${err.message}`);
    const body = err.getResponse() as Row;
    assert.strictEqual(body.error, code);
    if (message) assert.match(String(body.message), message);
    return body;
  }
  throw new Error(`expected ${status} ${code}, but it went through`);
}

async function validates(dto: any, value: Row) {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  return pipe.transform(value, { type: 'body', metatype: dto });
}

async function invalid(dto: any, value: Row) {
  try {
    await validates(dto, value);
  } catch {
    return;
  }
  throw new Error(`expected 400 for ${JSON.stringify(value)}`);
}

function guardAllows(method: keyof OfficeCashController, user: RequestUser) {
  const guard = new PermissionsGuard(new Reflector());
  const handler = OfficeCashController.prototype[method] as any;
  const context: any = { getHandler: () => handler, getClass: () => OfficeCashController, switchToHttp: () => ({ getRequest: () => ({ user }) }) };
  try {
    return guard.canActivate(context);
  } catch (err) {
    if (err instanceof ForbiddenException) return false;
    throw err;
  }
}

async function main() {
  // ----------------------------------------------------------------
  // Closing (a4.test.ts: counter closing moves the counted cash in)
  // ----------------------------------------------------------------
  await check('closing moves the counted cash in, float outside, supplier cash off the expected figure, petty cash not in it', async () => {
    const w = world();
    w.db.rows('receipt').push({ id: 'r1', companyId: 'CTL', context: 'COUNTER', cashCustody: 'DESK', cashAmount: dec(544), createdAt: new Date(), receiptNo: 'RCT-1', orderId: null, total: dec(544), change: ZERO });
    w.supplierPayments.push({ paymentId: 'pay-1', voucherNo: 'PAY-00001/26-27', supplierName: 'Supplier', amount: dec(44) });
    await w.openToday();
    await w.petty(120, 'head-05', 'Tea stall');
    const day: any = await w.counter.getDay('CTL');
    assert.strictEqual(day.cashSales, 544);
    assert.strictEqual(day.supplierCash, 44);
    assert.strictEqual(day.officeCash, 9880);
    assert.deepStrictEqual(day.pettyToday.map((p: Row) => p.amount), [120]);
    assert.strictEqual(day.expectedCash, 500);
    assert.ok(!('expensesCash' in day));
    const c: any = await w.counter.closeCounter('CTL', ANJALI, { floatDenominations: FLOAT, denominations: { '500': 1 } });
    assert.strictEqual(c.expectedCash, 500);
    assert.strictEqual(c.countedCash, 500);
    assert.strictEqual(c.variance, 0);
    assert.strictEqual(c.cashToOffice, 500);
    assert.ok(!('cashHandedToMd' in c));
    assert.deepStrictEqual(c.expenses.map((e: Row) => [e.paymentId, e.amount]), [['pay-1', 44]]);
    assert.strictEqual(w.balance(), 10380);
    const last = w.lines().at(-1)!;
    assert.strictEqual(last.kind, 'COUNTER_CLOSING');
    assert.strictEqual(last.ref, today());
    assert.ok(dec(last.cashIn).equals(500));
    assert.strictEqual(last.closingId, c.id);
    assert.ok(w.auditTexts().some((t) => t.includes('moved to office cash')));
    const closed = w.events().find((e) => e.eventType === KAFKA_EVENTS.COUNTER_CLOSED)!;
    assert.strictEqual(closed.cashToOffice, 500);
    assert.ok(!('cashHandedToMd' in closed));
  });

  await check('a shortage needs a note; the count, not the expected figure, reaches the book', async () => {
    const w = world();
    w.db.rows('receipt').push({ id: 'r1', companyId: 'CTL', context: 'COUNTER', cashCustody: 'DESK', cashAmount: dec(500), createdAt: new Date() });
    await w.openToday();
    await refuses(() => w.counter.closeCounter('CTL', ANJALI, { floatDenominations: FLOAT, denominations: { '200': 2 } }), 400, ERROR_CODES.NOTE_REQUIRED);
    assert.strictEqual(w.balance(), 10000);
    const c: any = await w.counter.closeCounter('CTL', ANJALI, { floatDenominations: FLOAT, denominations: { '200': 2 }, notes: 'Short' });
    assert.strictEqual(c.variance, -100);
    assert.strictEqual(w.balance(), 10400);
  });

  await check('a closing with nothing counted posts no line; a second closing of the day is refused and moves nothing', async () => {
    const w = world();
    await w.openToday();
    await w.counter.closeCounter('CTL', ANJALI, { floatDenominations: FLOAT, denominations: {} });
    assert.strictEqual(w.lines().filter((e) => e.kind === 'COUNTER_CLOSING').length, 0);
    await refuses(() => w.counter.closeCounter('CTL', ANJALI, { floatDenominations: FLOAT, denominations: { '500': 1 } }), 409, ERROR_CODES.COUNTER_ALREADY_CLOSED);
    assert.strictEqual(w.balance(), 10000);
  });

  await check('a backdated closing keeps its own date but takes its place in posting order', async () => {
    const w = world();
    const yesterday = addDays(businessToday(), -1);
    await w.cashToMd(100);
    await w.counter.openCounter('CTL', ANJALI, { date: yesterday, denominations: FLOAT });
    w.db.rows('receipt').push({ id: 'r1', companyId: 'CTL', context: 'COUNTER', cashCustody: 'DESK', cashAmount: dec(500), createdAt: new Date(Date.now() - 86400000) });
    await w.counter.closeCounter('CTL', ANJALI, { date: yesterday, floatDenominations: FLOAT, denominations: { '500': 1 }, notes: 'Late' });
    const last = w.lines().at(-1)!;
    assert.strictEqual(last.kind, 'COUNTER_CLOSING');
    assert.strictEqual(last.ref, yesterday);
    assert.ok(same(last.date, toDbDate(yesterday)));
    assert.ok(last.seq > w.lines().find((e) => e.kind === 'CASH_TO_MD')!.seq);
  });

  await check('free-text expenses are gone: the closing body refuses them', async () => {
    await invalid(CloseCounterDto, { floatDenominations: FLOAT, denominations: {}, expenses: [{ note: 'Tea', amount: 10 }] });
    await validates(CloseCounterDto, { floatDenominations: FLOAT, denominations: {} });
  });

  // ----------------------------------------------------------------
  // Cash to the MD
  // ----------------------------------------------------------------
  await check('cash to the MD: a numbered Payment, any amount the office holds, never below zero', async () => {
    const w = world();
    const v: any = await w.cashToMd(4000);
    assert.strictEqual(v.voucherNo, `CMD-00001/${FY}`);
    assert.strictEqual(v.debitLedger, 'CASH TAKEN BY MD');
    assert.strictEqual(v.creditLedger, 'CASH IN HAND - OFFICE');
    assert.strictEqual(v.createdBy, ANJALI.id);
    assert.strictEqual(((await w.cashToMd(1000, ARUN, 'Rent')) as any).voucherNo, `CMD-00002/${FY}`);
    assert.strictEqual(w.balance(), 5000);
    await refuses(() => w.cashToMd(5001), 409, ERROR_CODES.OFFICE_CASH_SHORT, /Office cash holds ₹5,000\.00/);
    assert.strictEqual(w.balance(), 5000);
    assert.strictEqual(w.db.rows('mdCashVoucher').length, 2);
    // A refused payment burns no number
    assert.strictEqual(((await w.cashToMd(5000)) as any).voucherNo, `CMD-00003/${FY}`);
    assert.strictEqual(w.balance(), 0);
    assert.ok(w.auditTexts().some((t) => t.startsWith(`CMD-00001/${FY}: ₹4,000.00 to the MD`)));
  });

  await check('who may do what: billing and the supervisor pay the MD, godown and the MD itself cannot', async () => {
    assert.ok(guardAllows('cashToMd', ANJALI));
    assert.ok(guardAllows('cashToMd', ARUN));
    assert.ok(!guardAllows('cashToMd', MANOJ));
    assert.ok(!guardAllows('cashToMd', MOHAN));
    assert.ok(guardAllows('overview', MOHAN));
    assert.ok(!guardAllows('overview', MANOJ));
    assert.ok(!guardAllows('reverse', ANJALI));
    assert.ok(guardAllows('reverse', ARUN));
    assert.ok(!guardAllows('approvePetty', ANJALI));
    assert.ok(guardAllows('approvePetty', ARUN));
    assert.ok(!guardAllows('saveBank', ANJALI));
    assert.ok(guardAllows('saveBank', ARUN));
    assert.ok(guardAllows('lists', ANJALI));
    assert.ok(!guardAllows('lists', MANOJ));
    for (const method of ['overview', 'lists', 'cashToMd', 'contra', 'raisePetty', 'approvePetty', 'rejectPetty', 'reverse', 'saveBank', 'saveHead'] as const) {
      assert.ok(Reflect.getMetadata(PERMISSIONS_KEY, OfficeCashController.prototype[method])?.length > 0, `${method} has no permission`);
    }
  });

  // ----------------------------------------------------------------
  // Contra
  // ----------------------------------------------------------------
  await check('Contra: cash to a bank, from a bank, and bank to bank, which moves no office cash', async () => {
    const w = world();
    const dep: any = await w.contra({ type: 'DEPOSIT', amount: 3000, toBankId: 'bank-1', reference: 'Slip 44' });
    assert.strictEqual(dep.voucherNo, `CTR-00001/${FY}`);
    assert.strictEqual(dep.fromBankId, null);
    assert.strictEqual(dep.toBankId, 'bank-1');
    assert.strictEqual(w.balance(), 7000);
    await w.contra({ type: 'WITHDRAWAL', amount: 500, fromBankId: 'bank-2' }, ARUN);
    assert.strictEqual(w.balance(), 7500);
    const lineCount = w.lines().length;
    const eventCount = w.events().length;
    await w.contra({ type: 'BANK_TO_BANK', amount: 99999, fromBankId: 'bank-1', toBankId: 'bank-2' });
    assert.strictEqual(w.balance(), 7500);
    assert.strictEqual(w.lines().length, lineCount);
    assert.strictEqual(w.events().length, eventCount);
    assert.strictEqual(w.lines().filter((r) => r.kind === 'BANK_DEPOSIT' || r.kind === 'BANK_WITHDRAWAL').length, 2);
    await refuses(() => w.contra({ type: 'DEPOSIT', amount: 9000, toBankId: 'bank-1' }), 409, ERROR_CODES.OFFICE_CASH_SHORT, /Office cash holds/);
    await refuses(() => w.contra({ type: 'DEPOSIT', amount: 1 }), 400, ERROR_CODES.BANK_REQUIRED, /Choose the bank/);
    await refuses(() => w.contra({ type: 'WITHDRAWAL', amount: 1 }), 400, ERROR_CODES.BANK_REQUIRED);
    await refuses(() => w.contra({ type: 'BANK_TO_BANK', amount: 1, fromBankId: 'bank-1', toBankId: 'bank-1' }), 400, ERROR_CODES.SAME_BANK, /two different banks/);
    // Another company's bank is the same as no bank
    await refuses(() => w.contra({ type: 'DEPOSIT', amount: 1, toBankId: 'bank-fs' }), 400, ERROR_CODES.BANK_REQUIRED);
  });

  // ----------------------------------------------------------------
  // Petty cash
  // ----------------------------------------------------------------
  await check('petty cash: billing pays up to the limit, above it the supervisor approves or rejects', async () => {
    const w = world();
    const small: any = await w.petty(2000);
    assert.strictEqual(small.voucherNo, `PCV-00001/${FY}`);
    assert.strictEqual(small.status, 'PAID');
    assert.ok(small.paidAt);
    assert.strictEqual(w.balance(), 8000);
    const big: any = await w.petty(2000.5);
    assert.strictEqual(big.status, 'AWAITING_APPROVAL');
    assert.strictEqual(big.paidAt, null);
    assert.strictEqual(w.balance(), 8000);
    const raised = w.db.rows('outboxEvent').filter((e) => e.value.eventType === KAFKA_EVENTS.PETTY_RAISED);
    assert.strictEqual(raised.length, 1, 'only the voucher that waits asks the supervisor');
    assert.strictEqual(raised[0].value.voucherId, big.id);
    assert.strictEqual(raised[0].value.amount, 2000.5);
    const approved: any = await w.office.approvePetty('CTL', ARUN, big.id, { sourceRequestId: key(), note: 'Festival' });
    assert.strictEqual(approved.status, 'PAID');
    assert.strictEqual(approved.decidedBy, ARUN.id);
    assert.strictEqual(approved.decisionNote, 'Festival');
    assert.strictEqual(w.balance(), 5999.5);
    const rejected: any = await w.petty(3000, 'head-01', 'Anyone');
    const r: any = await w.office.rejectPetty('CTL', ARUN, rejected.id, { sourceRequestId: key(), note: 'Pay by bank' });
    assert.strictEqual(r.status, 'REJECTED');
    assert.strictEqual(w.balance(), 5999.5);
    await refuses(() => w.office.approvePetty('CTL', ARUN, rejected.id, { sourceRequestId: key() }), 409, ERROR_CODES.INVALID_STATE, /not waiting/);
    await refuses(() => w.petty(9000), 409, ERROR_CODES.OFFICE_CASH_SHORT, /Office cash holds/);
    await refuses(() => w.petty(10, 'head-01', 'x', ARUN), 403, ERROR_CODES.BILLING_ONLY, /Only billing/);
    await invalid(RaisePettyDto, { sourceRequestId: 'k', headId: 'head-01', paidTo: '   ', amount: 10 });
  });

  await check('a voucher waiting can lose out to other payments: the approval checks the balance again and it stays waiting', async () => {
    const w = world();
    const later: any = await w.petty(5000, 'head-01', 'Painter');
    await w.cashToMd(6000);
    await refuses(() => w.office.approvePetty('CTL', ARUN, later.id, { sourceRequestId: key() }), 409, ERROR_CODES.OFFICE_CASH_SHORT, /Office cash holds/);
    assert.strictEqual(w.db.rows('pettyVoucher')[0].status, 'AWAITING_APPROVAL');
    assert.strictEqual(w.db.rows('pettyVoucher')[0].decidedBy ?? null, null);
    assert.strictEqual(w.balance(), 4000);
  });

  await check('the raiser cannot approve their own voucher, but someone else can', async () => {
    const w = world();
    const both = person('usr-both', 'Both', 'CUSTOM', [PERMISSIONS.PETTY_CASH_RAISE, PERMISSIONS.PETTY_CASH_APPROVE]);
    const v: any = await w.petty(3000, 'head-01', 'Painter', both);
    await refuses(() => w.office.approvePetty('CTL', both, v.id, { sourceRequestId: key() }), 403, ERROR_CODES.SELF_APPROVAL);
    assert.strictEqual(w.balance(), 10000);
    assert.strictEqual(((await w.office.approvePetty('CTL', ARUN, v.id, { sourceRequestId: key() })) as any).status, 'PAID');
  });

  await check('a rejection needs a note; an approval does not', async () => {
    await invalid(RejectPettyDto, { sourceRequestId: 'k' });
    await invalid(RejectPettyDto, { sourceRequestId: 'k', note: '   ' });
    await validates(RejectPettyDto, { sourceRequestId: 'k', note: 'No' });
    await validates(ApprovePettyDto, { sourceRequestId: 'k' });
  });

  await check('an inactive or unknown head is refused; a head of another company is unknown', async () => {
    const w = world();
    const head: any = await w.office.saveHead('CTL', ARUN, { sourceRequestId: key(), name: 'Generator diesel' });
    assert.strictEqual(((await w.petty(100, head.id, 'Pump')) as any).status, 'PAID');
    await w.office.saveHead('CTL', ARUN, { sourceRequestId: key(), id: head.id, name: 'Generator diesel', active: false });
    await refuses(() => w.petty(100, head.id, 'Pump'), 409, ERROR_CODES.HEAD_INACTIVE, /no longer in use/);
    await refuses(() => w.petty(100, 'head-fs', 'Pump'), 404, ERROR_CODES.HEAD_NOT_FOUND);
  });

  // ----------------------------------------------------------------
  // Banks and heads
  // ----------------------------------------------------------------
  await check('banks and heads are per company and the supervisor keeps them', async () => {
    const w = world();
    assert.ok(!guardAllows('saveHead', ANJALI));
    const bank: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), name: 'New Demo Bank' });
    await refuses(() => w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), name: 'new demo bank' }), 409, ERROR_CODES.DUPLICATE_NAME, /already on the list/);
    // The same name is fine in the other book
    await w.office.saveBank('FS', ARUN, { sourceRequestId: key(), name: 'New Demo Bank' });
    await refuses(() => w.office.saveBank('FS', ARUN, { sourceRequestId: key(), id: bank.id, name: 'Stolen' }), 404, ERROR_CODES.BANK_NOT_FOUND);
    await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), id: bank.id, name: 'New Demo Bank', active: false });
    await refuses(() => w.contra({ type: 'DEPOSIT', amount: 1, toBankId: bank.id }), 409, ERROR_CODES.BANK_INACTIVE, /no longer in use/);
    const lists: any = await w.office.lists('CTL');
    assert.ok(lists.banks.every((b: Row) => b.name !== 'Pettah Demo Bank'));
    assert.ok(lists.heads.every((h: Row) => h.name !== 'Courier'));
  });

  await check('saving the same list row again changes and audits nothing', async () => {
    const w = world();
    const k = key();
    const a: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: k, name: 'Retry Bank' });
    const b: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: k, name: 'Retry Bank' });
    assert.strictEqual(a.id, b.id);
    const before = w.auditTexts().length;
    await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), id: a.id, name: 'Retry Bank' });
    assert.strictEqual(w.auditTexts().length, before);
  });

  await check('banks and heads take their Tally ledger names (and a head its group): validated, audited, masked, one ledger per row', async () => {
    const w = world();
    const acct = '50100123456789';
    const bank: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), name: 'HDFC current', tallyName: `HDFC Bank A/c ${acct}` });
    assert.strictEqual(bank.tallyName, `HDFC Bank A/c ${acct}`, 'the screen sees the real Tally name');
    // Left out keeps it; null clears it
    const renamed: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), id: bank.id, name: 'HDFC main' });
    assert.strictEqual(renamed.tallyName, `HDFC Bank A/c ${acct}`);
    const cleared: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), id: bank.id, name: 'HDFC main', tallyName: null });
    assert.strictEqual(cleared.tallyName, null);
    await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), id: bank.id, name: 'HDFC main', tallyName: `HDFC Bank A/c ${acct}` });
    // Two banks cannot post to one Tally ledger, whatever the case
    const other: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), name: 'Federal' });
    const dup = await refuses(() => w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), id: other.id, name: 'Federal', tallyName: `hdfc bank a/c ${acct}` }), 409, ERROR_CODES.DUPLICATE_TALLY_NAME);
    const head: any = await w.office.saveHead('CTL', ARUN, { sourceRequestId: key(), name: 'Diesel', tallyName: 'Generator Diesel Exp', group: 'Indirect Expenses' });
    assert.deepStrictEqual([head.tallyName, head.group], ['Generator Diesel Exp', 'Indirect Expenses']);
    const regrouped: any = await w.office.saveHead('CTL', ARUN, { sourceRequestId: key(), id: head.id, name: 'Diesel', group: 'Direct Expenses' });
    assert.deepStrictEqual([regrouped.tallyName, regrouped.group], ['Generator Diesel Exp', 'Direct Expenses']);
    const texts = w.auditTexts();
    assert.ok(texts.some((t) => t.includes('Tally ledger Generator Diesel Exp under Indirect Expenses → Tally ledger Generator Diesel Exp under Direct Expenses')));
    assert.ok(texts.some((t) => t.includes('Tally ledger HDFC Bank A/c ****6789')), 'the Tally change is audited, masked');
    assert.ok(!JSON.stringify([texts, dup]).includes(acct), 'the full account number leaked');
    // Validation: a bank takes no group, a Tally name is printable and not too long, blank clears
    await invalid(SaveBankDto, { sourceRequestId: 'k', name: 'x', group: 'Bank Accounts' });
    await invalid(SaveBankDto, { sourceRequestId: 'k', name: 'x', tallyName: 'HDFC\u0007' });
    await invalid(SaveHeadDto, { sourceRequestId: 'k', name: 'x', tallyName: 'y'.repeat(201) });
    await invalid(SaveHeadDto, { sourceRequestId: 'k', name: 'x', group: 7 });
    assert.strictEqual((await validates(SaveHeadDto, { sourceRequestId: 'k', name: 'x', tallyName: '  ', group: ' Indirect Expenses ' })).tallyName, null);
    assert.strictEqual((await validates(SaveHeadDto, { sourceRequestId: 'k', name: 'x', group: ' Indirect Expenses ' })).group, 'Indirect Expenses');
  });

  await check('the opening import puts BANK rows on the bank list and EXPENSE rows on the expense heads, with Tally names (demo real data v4)', async () => {
    const w = world(0);
    const csv = (...rows: string[]) => ['account,kind,amount,group,sampled_count', ...rows].join('\n');
    // A seeded bank of the same name gets its Tally name; a new ledger is added; a head is added with group and count
    const seeded = w.db.rows('bankAccount').find((b) => b.companyId === 'CTL')!;
    const before = w.db.rows('bankAccount').filter((b) => b.companyId === 'CTL').length;
    await w.openingService.postCashBank('CTL', ARUN, {
      csv: csv('CASH IN HAND - OFFICE,CASH,1000,,', `${seeded.name},BANK,500,,`, 'SBI OD 5010012345,BANK,-200,,', 'Loading Charges,EXPENSE,0,Indirect Expenses,41', 'Tea Expenses,EXPENSE,,Indirect Expenses,'),
    } as any);
    const banks = w.db.rows('bankAccount').filter((b) => b.companyId === 'CTL');
    assert.strictEqual(banks.length, before + 1);
    assert.strictEqual(banks.find((b) => b.id === seeded.id)!.tallyName, seeded.name);
    assert.deepStrictEqual(banks.filter((b) => b.name === 'SBI OD 5010012345').map((b) => b.tallyName), ['SBI OD 5010012345']);
    const loading = w.db.rows('expenseHead').find((h) => h.companyId === 'CTL' && h.name === 'Loading Charges')!;
    assert.deepStrictEqual([loading.tallyName, loading.group, loading.sampledCount], ['Loading Charges', 'Indirect Expenses', 41]);
    assert.strictEqual(w.db.rows('cashBankOpening').filter((c) => c.companyId === 'CTL').length, 3, 'EXPENSE rows carry no balance');
    assert.strictEqual(w.balance(), 1000);
    const audit = w.auditTexts().find((t) => t.includes('Cash and bank balances imported'))!;
    assert.ok(audit.includes('bank list: 1 added, 1 given a Tally name') && audit.includes('expense heads: 2 added, 0 updated'), audit);
    assert.ok(!audit.includes('5010012345'), 'audit text masks the account number');
    // A re-import updates the count and adds nothing twice; a row whose bank already posts elsewhere is left alone
    w.db.rows('bankAccount').find((b) => b.id === seeded.id)!.tallyName = 'Chosen By Supervisor';
    await w.openingService.postCashBank('CTL', ARUN, { csv: csv('CASH IN HAND - OFFICE,CASH,1000,,', `${seeded.name},BANK,500,,`, 'loading charges,EXPENSE,0,,55'), replace: true } as any);
    assert.strictEqual(w.db.rows('expenseHead').filter((h) => h.companyId === 'CTL' && h.name === 'Loading Charges').length, 1);
    assert.strictEqual(loading.sampledCount, 55);
    assert.strictEqual(w.db.rows('bankAccount').find((b) => b.id === seeded.id)!.tallyName, 'Chosen By Supervisor');
    // Refused rows: an expense ledger with a balance, group on a BANK row, a bad count, an unknown kind
    const preview: any = await w.openingService.previewCashBank('CTL', csv('Tea,EXPENSE,10,,', 'HDFC,BANK,5,Bank Accounts,', 'Rent,EXPENSE,0,,-3', 'X,LOAN,1,,'), { page: 1, limit: 25, skip: 0 } as any);
    assert.strictEqual(preview.invalid, 4);
    assert.deepStrictEqual(preview.columns, ['account', 'kind', 'amount', 'group', 'sampled_count']);
  });

  // ----------------------------------------------------------------
  // Opening (a4.test.ts: the opening import brings the cash balance in)
  // ----------------------------------------------------------------
  await check('the opening import brings the cash in, BANK rows stay out; a re-import replaces it or is refused', async () => {
    const w = world(0);
    assert.strictEqual(w.balance(), 0);
    await refuses(() => w.cashToMd(1), 409, ERROR_CODES.OFFICE_CASH_SHORT, /Office cash holds ₹0\.00/);
    const csv = (...rows: string[]) => ['account,kind,amount', ...rows].join('\n');
    await w.openingService.postCashBank('CTL', ARUN, { csv: csv('CASH IN HAND - OFFICE,CASH,15000', 'Bank OD 50100123456789,BANK,-2500') } as any);
    assert.strictEqual(w.balance(), 15000);
    assert.deepStrictEqual(w.lines().map((e) => [e.kind, Number(dec(e.cashIn).toFixed(2))]), [['OPENING', 15000]]);
    assert.ok(w.db.rows('cashBankOpening').some((c) => c.kind === CashBankKind.BANK), 'BANK rows stay on the opening table');
    assert.ok(!w.auditTexts().some((t) => t.includes('50100123456789')), 'audit text masks the account number');
    await w.cashToMd(10000);
    await refuses(() => w.openingService.postCashBank('CTL', ARUN, { csv: csv('CASH IN HAND - OFFICE,CASH,9000'), replace: true } as any), 409, ERROR_CODES.OFFICE_CASH_SHORT, /already paid out/);
    assert.strictEqual(w.balance(), 5000);
    await w.openingService.postCashBank('CTL', ARUN, { csv: csv('CASH IN HAND - OFFICE,CASH,12000'), replace: true } as any);
    assert.strictEqual(w.balance(), 2000);
    const lines = w.lines();
    assert.strictEqual(lines.filter((e) => e.kind === 'OPENING').length, 1);
    assert.strictEqual(lines[0].kind, 'OPENING', 'the opening comes ahead of what was posted');
  });

  // ----------------------------------------------------------------
  // Reversal (added to the demo)
  // ----------------------------------------------------------------
  await check('a reversal posts the opposite line under the same number and deletes nothing', async () => {
    const w = world();
    const v: any = await w.cashToMd(1000);
    assert.strictEqual(w.balance(), 9000);
    const before = w.lines().length;
    const r: any = await w.office.reverse('CTL', ARUN, v.id, { sourceRequestId: key(), reason: 'Entered twice' });
    assert.strictEqual(w.balance(), 10000);
    assert.strictEqual(r.voucherType, 'MD');
    assert.strictEqual(r.voucherNo, v.voucherNo);
    assert.strictEqual(r.reversedBy, ARUN.id);
    assert.strictEqual(r.reversalReason, 'Entered twice');
    assert.strictEqual(w.lines().length, before + 1);
    assert.strictEqual(w.db.rows('mdCashVoucher').length, 1);
    const [original, opposite] = w.lines().slice(-2);
    assert.strictEqual(opposite.reversesEntryId, original.id);
    assert.strictEqual(opposite.ref, v.voucherNo);
    assert.strictEqual(opposite.kind, 'CASH_TO_MD');
    assert.ok(dec(opposite.cashIn).equals(1000));
    assert.ok(w.auditTexts().some((t) => t.includes('Entered twice')));
  });

  await check('no double reversal; only a paid petty voucher can be reversed; reversal is the supervisor\'s', async () => {
    const w = world();
    const v: any = await w.cashToMd(1000);
    await w.office.reverse('CTL', ARUN, v.id, { sourceRequestId: key(), reason: 'One' });
    await refuses(() => w.office.reverse('CTL', ARUN, v.id, { sourceRequestId: key(), reason: 'Two' }), 409, ERROR_CODES.CANCEL_FINAL);
    assert.strictEqual(w.balance(), 10000);
    const waiting: any = await w.petty(3000);
    await refuses(() => w.office.reverse('CTL', ARUN, waiting.id, { sourceRequestId: key(), reason: 'No' }), 409, ERROR_CODES.INVALID_STATE);
    const paid: any = await w.petty(500);
    const r: any = await w.office.reverse('CTL', ARUN, paid.id, { sourceRequestId: key(), reason: 'Wrong head' });
    assert.strictEqual(r.status, 'REVERSED');
    assert.strictEqual(w.balance(), 10000);
    await invalid(ReverseVoucherDto, { sourceRequestId: 'k' });
    await invalid(ReverseVoucherDto, { sourceRequestId: 'k', reason: '  ' });
    assert.ok(!guardAllows('reverse', ANJALI));
  });

  await check('a reversal that would take the book below zero is refused and changes nothing', async () => {
    const w = world();
    const wd: any = await w.contra({ type: 'WITHDRAWAL', amount: 5000, fromBankId: 'bank-1' });
    await w.cashToMd(15000);
    assert.strictEqual(w.balance(), 0);
    await refuses(() => w.office.reverse('CTL', ARUN, wd.id, { sourceRequestId: key(), reason: 'Wrong' }), 409, ERROR_CODES.OFFICE_CASH_SHORT);
    assert.strictEqual(w.balance(), 0);
    assert.strictEqual(w.db.rows('contraVoucher')[0].reversedAt, null);
  });

  await check('reversing a deposit brings the cash back; reversing bank to bank moves none', async () => {
    const w = world();
    const dep: any = await w.contra({ type: 'DEPOSIT', amount: 2000, toBankId: 'bank-1' });
    await w.office.reverse('CTL', ARUN, dep.id, { sourceRequestId: key(), reason: 'Bounced' });
    assert.strictEqual(w.balance(), 10000);
    const b2b: any = await w.contra({ type: 'BANK_TO_BANK', amount: 500, fromBankId: 'bank-1', toBankId: 'bank-2' });
    const lines = w.lines().length;
    const r: any = await w.office.reverse('CTL', ARUN, b2b.id, { sourceRequestId: key(), reason: 'Wrong' });
    assert.strictEqual(r.voucherType, 'CONTRA');
    assert.ok(r.reversedAt);
    assert.strictEqual(w.lines().length, lines);
    assert.strictEqual(w.balance(), 10000);
  });

  // ----------------------------------------------------------------
  // Security
  // ----------------------------------------------------------------
  await check('every lookup is scoped by company: another book\'s voucher is the same 404 as none', async () => {
    const w = world();
    const v: any = await w.petty(3000);
    await refuses(() => w.office.approvePetty('FS', ARUN, v.id, { sourceRequestId: key() }), 404, ERROR_CODES.PETTY_VOUCHER_NOT_FOUND);
    await refuses(() => w.office.rejectPetty('FS', ARUN, v.id, { sourceRequestId: key(), note: 'No' }), 404, ERROR_CODES.PETTY_VOUCHER_NOT_FOUND);
    const md: any = await w.cashToMd(100);
    await refuses(() => w.office.reverse('FS', ARUN, md.id, { sourceRequestId: key(), reason: 'No' }), 404, ERROR_CODES.VOUCHER_NOT_FOUND);
    await w.office.cashToMd('FS', ANJALI, { sourceRequestId: key(), amount: 100 });
    assert.strictEqual(w.balance('CTL'), 9900);
    assert.strictEqual(w.balance('FS'), 9900);
    const overview: any = await w.office.overview('FS');
    assert.strictEqual(overview.petty.length, 0);
    assert.strictEqual(overview.mdVouchers.length, 1);
    assert.strictEqual(overview.rows.length, 2);
  });

  await check('the actor comes from the token: a body naming one is refused', async () => {
    await invalid(CashToMdDto, { sourceRequestId: 'k', amount: 1, createdBy: 'usr-arun' });
    await invalid(RaisePettyDto, { sourceRequestId: 'k', headId: 'h', paidTo: 'x', amount: 1, actorId: 'usr-arun' });
    await invalid(ReverseVoucherDto, { sourceRequestId: 'k', reason: 'x', reversedBy: 'usr-arun' });
    await invalid(CashToMdDto, { sourceRequestId: 'k', amount: 1, companyId: 'FS' });
  });

  await check('every write takes an idempotency key, in the safe id shape, and amounts are real', async () => {
    await invalid(CashToMdDto, { amount: 1 });
    await invalid(ContraDto, { type: 'DEPOSIT', amount: 1 });
    await invalid(RaisePettyDto, { headId: 'h', paidTo: 'x', amount: 1 });
    await invalid(ApprovePettyDto, {});
    await invalid(RejectPettyDto, { note: 'x' });
    await invalid(ReverseVoucherDto, { reason: 'x' });
    await invalid(SaveListItemDto, { name: 'x' });
    await invalid(CashToMdDto, { sourceRequestId: 'bad key!', amount: 1 });
    await invalid(CashToMdDto, { sourceRequestId: 'k', amount: 0 });
    await invalid(CashToMdDto, { sourceRequestId: 'k', amount: -5 });
    await invalid(CashToMdDto, { sourceRequestId: 'k', amount: 1.234 });
    await invalid(ContraDto, { sourceRequestId: 'k', type: 'SIDEWAYS', amount: 1 });
    const ok = await validates(ContraDto, { sourceRequestId: 'k', type: 'DEPOSIT', amount: '12.5', fromBankId: null, toBankId: 'bank-1' });
    assert.strictEqual(ok.amount, 12.5);
  });

  await check('a customer e-mail is stored and compared lower-cased, as the demo (create, update, PUT /:id/email)', async () => {
    assert.strictEqual((await validates(UpdateCustomerEmailDto, { email: '  Accounts@RoyalSuites.IN ' })).email, 'accounts@royalsuites.in');
    assert.strictEqual((await validates(UpdateCustomerEmailDto, { email: '   ' })).email, null);
    assert.strictEqual((await validates(UpdateCustomerDto, { email: 'Malabar@Gmail.com' })).email, 'malabar@gmail.com');
    await invalid(UpdateCustomerEmailDto, { email: 'NOT AN EMAIL' });
    // One migration since 18 Nov 2026 (0.0.3 starts from an empty database): no data step to lower-case old rows, and no
    // unique index on an e-mail for lower-casing to collide with
    const migration = readFileSync(join(__dirname, '../prisma/migrations/20261105000000_init/migration.sql'), 'utf8');
    assert.ok(!/UNIQUE INDEX[^;]*"email"/.test(migration), 'no unique index holds an e-mail');
    const schema = readFileSync(join(__dirname, '../prisma/schema.prisma'), 'utf8');
    assert.ok(!/@@unique\([^)]*email/.test(schema), 'no unique key holds an e-mail, so lower-casing cannot collide');
  });

  await check('v_customer_ledger_moves appends ref and kind last; v_customer_bills and the tender reference are in the contract', async () => {
    const sql = readFileSync(join(__dirname, '../prisma/sql/contract-views.sql'), 'utf8');
    const ledger = sql.slice(sql.indexOf('CREATE OR REPLACE VIEW v_customer_ledger_moves'), sql.indexOf(';', sql.indexOf('CREATE OR REPLACE VIEW v_customer_ledger_moves')));
    // at stays an instant: a bill's billedAt, or for an opening bill (a date only) the start of its day in the business zone
    assert.ok(/AS customer_id, COALESCE\(b\."billedAt", b\."billDate"::timestamp AT TIME ZONE business_time_zone\(\)\) AS at, b\.amount AS amount,\s+b\.ref AS ref, CASE WHEN b\.opening THEN 'OPENING_BILL' ELSE 'INVOICE' END AS kind/.test(ledger), 'existing columns keep their order');
    for (const kind of ['RECEIPT', 'CREDIT_NOTE', 'CASH_REFUND', 'CREDIT_NOTE_REVERSAL']) assert.ok(ledger.includes(`'${kind}'`), kind);
    assert.ok(/GRANT SELECT ON v_customer_bills TO choice_customer_reader/.test(sql));
    assert.ok(/r\."createdAt"  AS created_at,\s+c\.reference    AS reference,\s+r\.status       AS status\s+FROM payment_components/.test(sql), 'reference keeps its place, status (piece 13a follow-up) is appended after it');
  });

  await check('Stage 3: FROM_TALLY is labelled, in the init migration, and the five scanned views end with tally_master_id, then tally_brought_in_by', async () => {
    const { OFFICE_CASH_KIND_LABEL } = await import('../src/modules/office-cash/office-cash.service');
    assert.strictEqual(OFFICE_CASH_KIND_LABEL.FROM_TALLY, 'Entered in Tally');
    // One migration since 18 Nov 2026: the kind and the nullable Tally columns are in the tables init creates
    const migration = readFileSync(join(__dirname, '../prisma/migrations/20261105000000_init/migration.sql'), 'utf8');
    assert.match(migration, /CREATE TYPE "OfficeCashKind" AS ENUM \([^)]*'FROM_TALLY'/);
    for (const table of ['receipts', 'credit_notes', 'md_cash_vouchers', 'contra_vouchers', 'petty_vouchers']) {
      assert.match(migration, new RegExp(`CREATE TABLE "${table}" \\([^;]*"tallyMasterId" INTEGER,[^;]*"tallyVoucherNo" TEXT,`), table);
    }
    // 0.2.0 step 4-4 (D2-40): origin on the five documents and on customers, CHOICE_ERP unless a bring-in sets TALLY; no view shows it
    assert.match(migration, /CREATE TYPE "RecordOrigin" AS ENUM \('CHOICE_ERP', 'TALLY'\);/);
    for (const table of ['receipts', 'credit_notes', 'md_cash_vouchers', 'contra_vouchers', 'petty_vouchers', 'customers']) {
      assert.match(migration, new RegExp(`CREATE TABLE "${table}" \\([^;]*"origin" "RecordOrigin" NOT NULL DEFAULT 'CHOICE_ERP',`), table);
    }
    const sql = readFileSync(join(__dirname, '../prisma/sql/contract-views.sql'), 'utf8');
    assert.ok(!sql.includes('"origin"'), 'the contract views do not carry origin (no reader needs it)');
    for (const [view, table] of [['v_tally_receipts', 'receipts'], ['v_tally_credit_notes', 'credit_notes'], ['v_tally_md_vouchers', 'md_cash_vouchers'], ['v_tally_contra_vouchers', 'contra_vouchers'], ['v_tally_petty_vouchers', 'petty_vouchers']]) {
      const start = sql.indexOf(`CREATE OR REPLACE VIEW ${view} AS`);
      const body = sql.slice(start, sql.indexOf(';', start));
      // Who brought it in (for the linked Tally job) is appended after tally_master_id: no column moves
      // and changed_at after it (0.2.0 piece 12, tally-sync's scan), then the core columns (0.2.0 piece 13)
      assert.ok(new RegExp(`AS tally_master_id,\\s+[a-z]\\."tallyBroughtInBy"\\s+AS tally_brought_in_by,(?:\\s*--[^\\n]*)?\\s+[a-z]\\."tallyChangedAt"\\s+AS changed_at,${coreTail('[a-z]')}\\s+FROM ${table} [a-z]$`).test(body.trim()), `${view} ends with tally_master_id, then tally_brought_in_by, then changed_at, then the core columns`);
    }
    // v_customer_bills keeps its regex anchors: the expressions of customer_bills_ref_serial_idx
    assert.ok(sql.includes(`substring(b.ref FROM '^([^-/]+)-[0-9]+/[^/]+$') AS ref_prefix`));
  });

  await check('a retry with the same key returns the first result and moves no more cash', async () => {
    const w = world();
    const k = key();
    const a: any = await w.office.cashToMd('CTL', ANJALI, { sourceRequestId: k, amount: 1000 });
    const b: any = await w.office.cashToMd('CTL', ANJALI, { sourceRequestId: k, amount: 1000 });
    assert.strictEqual(a.id, b.id);
    assert.strictEqual(w.balance(), 9000);
    assert.strictEqual(w.db.rows('mdCashVoucher').length, 1);
    // The same key on another book is another request
    const fs: any = await w.office.cashToMd('FS', ANJALI, { sourceRequestId: k, amount: 1000 });
    assert.notStrictEqual(fs.id, a.id);
    // The same key with another amount is a client bug, not a retry
    await refuses(() => w.office.cashToMd('CTL', ANJALI, { sourceRequestId: k, amount: 2 }), 409, ERROR_CODES.REQUEST_KEY_REUSED);
    await refuses(() => w.office.cashToMd('CTL', ARUN, { sourceRequestId: k, amount: 1000 }), 409, ERROR_CODES.REQUEST_KEY_REUSED);

    const ck = key();
    const c1: any = await w.office.recordContra('CTL', ANJALI, { sourceRequestId: ck, type: 'DEPOSIT', amount: 100, toBankId: 'bank-1' });
    const c2: any = await w.office.recordContra('CTL', ANJALI, { sourceRequestId: ck, type: 'DEPOSIT', amount: 100, toBankId: 'bank-1' });
    assert.strictEqual(c1.id, c2.id);
    assert.strictEqual(w.balance(), 8900);

    const pk = key();
    const p1: any = await w.office.raisePetty('CTL', ANJALI, { sourceRequestId: pk, headId: 'head-01', paidTo: 'x', amount: 100 });
    const p2: any = await w.office.raisePetty('CTL', ANJALI, { sourceRequestId: pk, headId: 'head-01', paidTo: 'x', amount: 100 });
    assert.strictEqual(p1.id, p2.id);
    assert.strictEqual(w.balance(), 8800);

    const waiting: any = await w.petty(3000);
    const ak = key();
    await w.office.approvePetty('CTL', ARUN, waiting.id, { sourceRequestId: ak });
    assert.strictEqual(((await w.office.approvePetty('CTL', ARUN, waiting.id, { sourceRequestId: ak })) as any).status, 'PAID');
    assert.strictEqual(w.balance(), 5800);

    const rk = key();
    await w.office.reverse('CTL', ARUN, waiting.id, { sourceRequestId: rk, reason: 'x' });
    assert.strictEqual(((await w.office.reverse('CTL', ARUN, waiting.id, { sourceRequestId: rk, reason: 'x' })) as any).status, 'REVERSED');
    assert.strictEqual(w.balance(), 8800);
  });

  await check('a lost race on the key returns the winner', async () => {
    const w = world();
    const k = key();
    let raced = false;
    w.prisma.mdCashVoucher.findUnique = (() => {
      const real = w.db.table('mdCashVoucher').findUnique;
      return async (args: any) => {
        // First look finds nothing, as if the other request had not committed yet
        if (!raced) {
          raced = true;
          return null;
        }
        return real(args);
      };
    })();
    await w.db.table('mdCashVoucher').create({ data: { id: 'winner', companyId: 'CTL', voucherNo: 'CMD-W', amount: dec(1000), note: null, debitLedger: 'a', creditLedger: 'b', sourceRequestId: k, createdBy: ANJALI.id } });
    const r: any = await w.office.cashToMd('CTL', ANJALI, { sourceRequestId: k, amount: 1000 });
    assert.strictEqual(r.id, 'winner');
    assert.strictEqual(w.balance(), 10000);
  });

  await check('bank names are masked in audit text, book lines, errors and events', async () => {
    assert.strictEqual(maskBankName('HDFC 50100123456789'), 'HDFC ****6789');
    assert.strictEqual(maskBankName('SBI 5010 0123 4567 89'), 'SBI ****6789');
    assert.strictEqual(maskBankName('SBI 5010-0123-4567'), 'SBI ****4567');
    assert.strictEqual(maskBankName('A/C 1234'), 'A/C ****');
    assert.strictEqual(maskBankName('Federal Bank'), 'Federal Bank');
    assert.strictEqual(maskBankName('Canara 42'), 'Canara 42');
    assert.strictEqual(maskBankName(null), '');

    const w = world();
    const acct = '50100123456789';
    const bank: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), name: `HDFC ${acct}` });
    const other: any = await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), name: 'Federal 998877665544' });
    await w.contra({ type: 'DEPOSIT', amount: 100, toBankId: bank.id, reference: `Slip to ${acct}` });
    await w.contra({ type: 'WITHDRAWAL', amount: 100, fromBankId: bank.id });
    await w.contra({ type: 'BANK_TO_BANK', amount: 100, fromBankId: bank.id, toBankId: other.id });
    await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), id: bank.id, name: `HDFC New ${acct}` });
    const body = await refuses(() => w.contra({ type: 'DEPOSIT', amount: 999999, toBankId: bank.id }), 409, ERROR_CODES.OFFICE_CASH_SHORT);
    const dup = await refuses(() => w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), name: `hdfc new ${acct}` }), 409, ERROR_CODES.DUPLICATE_NAME);
    await w.office.saveBank('CTL', ARUN, { sourceRequestId: key(), id: bank.id, name: `HDFC New ${acct}`, active: false });
    const off = await refuses(() => w.contra({ type: 'DEPOSIT', amount: 1, toBankId: bank.id }), 409, ERROR_CODES.BANK_INACTIVE);

    const haystack = JSON.stringify([w.auditTexts(), w.lines().map((e) => e.narration), w.events(), body, dup, off]);
    assert.ok(!haystack.includes(acct), 'the full account number leaked');
    assert.ok(!haystack.includes('998877665544'), 'the full account number leaked');
    assert.ok(haystack.includes('****6789'));
    // A screen with office_cash:view still sees the real name, to choose the right bank
    const overview: any = await w.office.overview('CTL');
    assert.ok(overview.banks.some((b: Row) => b.name.includes(acct)));
  });

  await check('choice.customer.office_cash_posted goes through the outbox with each line, with no narration or bank', async () => {
    const w = world();
    await w.cashToMd(100, ANJALI, 'For HDFC 50100123456789');
    const events = w.db.rows('outboxEvent').filter((e) => e.value.eventType === KAFKA_EVENTS.OFFICE_CASH_POSTED);
    assert.strictEqual(events.length, 1);
    const [e] = events;
    assert.strictEqual(e.key, 'CTL');
    assert.strictEqual(e.headers.eventType, KAFKA_EVENTS.OFFICE_CASH_POSTED);
    assert.strictEqual(e.value.kind, 'CASH_TO_MD');
    assert.strictEqual(e.value.cashOut, 100);
    assert.strictEqual(e.value.balance, 9900);
    assert.strictEqual(e.value.actorId, ANJALI.id);
    assert.ok(!('narration' in e.value));
    // A refused draw leaves no event, no number, no line
    const lines = w.lines().length;
    await refuses(() => w.cashToMd(999999), 409, ERROR_CODES.OFFICE_CASH_SHORT);
    assert.strictEqual(w.db.rows('outboxEvent').length, 1);
    assert.strictEqual(w.lines().length, lines);
  });

  // ----------------------------------------------------------------
  // The method Phase 6 uses
  // ----------------------------------------------------------------
  await check('OfficeCashBookService.draw takes the caller\'s transaction and a credit note refund line', async () => {
    const w = world();
    const posted = await w.prisma.$transaction((tx: any) =>
      w.book.draw(tx, { companyId: 'CTL', kind: 'CREDIT_NOTE_REFUND', ref: 'CN-1', amount: 544, narration: 'Refund', actorId: ANJALI.id, creditNoteId: 'cn-1' }, 'the refund on CN-1'),
    );
    assert.ok(posted.balance.equals(9456));
    assert.strictEqual(posted.entry.creditNoteId, 'cn-1');
    assert.strictEqual(w.balance(), 9456);
    // When the rest of the caller's transaction fails, the draw goes with it
    await assert.rejects(() =>
      w.prisma.$transaction(async (tx: any) => {
        await w.book.draw(tx, { companyId: 'CTL', kind: 'CREDIT_NOTE_REFUND', ref: 'CN-2', amount: 100, narration: 'Refund', actorId: ANJALI.id });
        throw new Error('the credit note failed');
      }),
    );
    assert.strictEqual(w.balance(), 9456);
    await refuses(() => w.prisma.$transaction((tx: any) => w.book.draw(tx, { companyId: 'CTL', kind: 'CREDIT_NOTE_REFUND', ref: 'CN-3', amount: 99999, narration: 'Refund', actorId: ANJALI.id }, 'the refund on CN-3')), 409, ERROR_CODES.OFFICE_CASH_SHORT, /the refund on CN-3/);
    // A negative amount must not turn a draw into money appearing
    await refuses(() => w.prisma.$transaction((tx: any) => w.book.draw(tx, { companyId: 'CTL', kind: 'PETTY_CASH', ref: 'X', amount: -100, narration: 'x', actorId: 'x' })), 400, ERROR_CODES.NO_AMOUNT);
    assert.strictEqual(w.balance(), 9456);
  });

  // ----------------------------------------------------------------
  // Overview
  // ----------------------------------------------------------------
  await check('GET /office-cash follows the demo\'s shape: newest row first with its running balance', async () => {
    const w = world();
    await w.cashToMd(1000);
    await w.petty(500);
    const waiting: any = await w.petty(2500);
    await w.contra({ type: 'DEPOSIT', amount: 200, toBankId: 'bank-1' });
    const o: any = await w.office.overview('CTL');
    assert.strictEqual(o.balance, 8300);
    assert.strictEqual(o.pettyLimit, 2000);
    assert.deepStrictEqual(o.ledgers, { office: 'CASH IN HAND - OFFICE', md: 'CASH TAKEN BY MD' });
    assert.strictEqual(o.entries, 4);
    assert.deepStrictEqual(o.rows.map((r: Row) => [r.kind, r.balance]), [['BANK_DEPOSIT', 8300], ['PETTY_CASH', 8500], ['CASH_TO_MD', 9000], ['OPENING', 10000]]);
    assert.strictEqual(o.rows[0].kindLabel, 'Deposited to bank');
    assert.strictEqual(o.rows[1].byName, ANJALI.id);
    assert.strictEqual(o.outToday, 1700);
    assert.strictEqual(o.inToday, 10000);
    assert.deepStrictEqual(o.pettyWaiting.map((v: Row) => v.id), [waiting.id]);
    assert.strictEqual(o.pettyWaiting[0].statusLabel, 'Awaiting approval');
    assert.strictEqual(o.pettyWaiting[0].head.name, 'Loading and unloading');
    assert.strictEqual(o.petty.length, 2);
    assert.strictEqual(o.mdVouchers.length, 1);
    assert.strictEqual(o.contras[0].fromName, 'Office cash');
    assert.strictEqual(o.contras[0].toName, 'Anantha Demo Bank');
    assert.strictEqual(o.contras[0].typeLabel, 'Cash deposited to bank');
    assert.strictEqual(JSON.stringify(o).includes('sourceRequestId'), false);
    assert.strictEqual(o.hasMore, false);
    assert.strictEqual(o.nextCursor, null);
  });

  await check('GET /office-cash/entries walks the book newest first by (at, seq), balances counted back from the stored balance', async () => {
    const w = world();
    await w.cashToMd(1000);
    await w.petty(500);
    await w.contra({ type: 'DEPOSIT', amount: 200, toBankId: 'bank-1' });
    const first: any = await w.office.entries('CTL', { limit: 2 } as any);
    assert.deepStrictEqual(first.items.map((r: Row) => [r.kind, r.balance]), [['BANK_DEPOSIT', 8300], ['PETTY_CASH', 8500]]);
    assert.strictEqual(first.pagination.totalItems, null);
    assert.ok(first.nextCursor);
    const second: any = await w.office.entries('CTL', { limit: 2, cursor: first.nextCursor } as any);
    assert.deepStrictEqual(second.items.map((r: Row) => [r.kind, r.balance]), [['CASH_TO_MD', 9000], ['OPENING', 10000]]);
    assert.strictEqual(second.nextCursor, null);
    await refuses(() => w.office.entries('CTL', { limit: 2, cursor: 'not-a-cursor' } as any), 400, 'INVALID_CURSOR');
    // The cursor carries what the book held before its last line, so a page sums no newer line; anything else in its place is refused
    const { i } = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
    assert.match(i, /^\d+:9000\.00$/);
    const at = new Date().toISOString();
    for (const id of ['5', '5:', '5:1', '5:abc', '5:1e3', ' 5:1.00', '5:1.00 OR 1=1', '9223372036854775808:1.00']) {
      await refuses(() => w.office.entries('CTL', { limit: 2, cursor: encodeCursor({ value: at, id }, 'at', 'desc') } as any), 400, 'INVALID_CURSOR');
    }
    await refuses(() => w.office.entries('CTL', { limit: 2, cursor: encodeCursor({ value: 'noon', id: '5:1.00' }, 'at', 'desc') } as any), 400, 'INVALID_CURSOR');
    // The overview's cursor is the same one: its 200 newest lines, then the page after them
    for (let n = 0; n < 205; n += 1) await w.cashToMd(1);
    const o: any = await w.office.overview('CTL');
    assert.deepStrictEqual([o.rows.length, o.hasMore, o.rows[0].balance], [200, true, 8095]);
    const after: any = await w.office.entries('CTL', { limit: 100, cursor: o.nextCursor } as any);
    assert.deepStrictEqual(after.items.slice(0, 2).map((r: Row) => r.balance), [8295, 8296]);
    assert.strictEqual(after.items.at(-1).balance, 10000);
  });

  await check('D2-47: settings come from the snapshot only (last known good); refused there is 503 SETTINGS_UNAVAILABLE, never a constant, display too', async () => {
    const values = { companyId: 'CTL', companyName: 'X', companyPhone: '', companyStateCode: '32', businessTimeZone: 'Asia/Kolkata', creditWarnPct: 70, overdueGraceDays: 5, ewayThreshold: '0.00', nearExpiryDays: 30, rateAlertPct: 12, changeFloat: '3000.00', poApprovalLimit: '50000.00', creditNoteLimit: '100.50', pettyCashLimit: '250.00', officeCashLedger: 'OFFICE', mdCashLedger: 'MD' };
    let answer: () => Promise<any> = async () => ({ version: 7, settings: values });
    const reader = new ComplianceSettingsReaderService({ get: (_: string, d?: string) => d } as any, { current: () => answer() } as any);
    (reader as any).pool = { query: async () => { throw new Error('compliance is never read for settings'); }, end: async () => undefined };
    const live = await reader.getSettings('CTL');
    assert.ok(live.pettyCashLimit.equals(250));
    assert.ok(live.creditNoteLimit.equals('100.50'));
    assert.deepStrictEqual([live.officeCashLedger, live.companyStateCode, live.settingsVersion, await reader.rateAlertPct('CTL')], ['OFFICE', '32', 7, 12]);
    assert.deepStrictEqual(await reader.creditRulesForDisplay('CTL'), { warnPct: 70, overdueGraceDays: 5 });
    const refused = new ServiceUnavailableException({ error: 'SETTINGS_UNAVAILABLE', message: 'not confirmed for 12 hours' });
    answer = async () => { throw refused; };
    for (const call of [() => reader.getSettings('CTL'), () => reader.creditRulesForDisplay('CTL'), () => reader.rateAlertPct('CTL')]) {
      await assert.rejects(call(), (e: any) => e === refused);
    }
  });

  // ----------------------------------------------------------------
  // Credit notes: the invoice's date and the place of supply (0.2.0 D2-48)
  // ----------------------------------------------------------------
  await check('Credit note rules (D2-48): a note names its invoice with that invoice\'s business date, none is 409; a note without reference is a value with no GST (D2-52)', async () => {
    const { buildNote, invoiceDateOf } = await import('../src/modules/credit-notes/credit-note.rules');
    // Midnight IST starting 2 Apr 2026 is 18:30 UTC on 1 Apr: the note holds the business date, never the UTC one
    const late = new Date('2026-04-01T18:30:00.000Z');
    assert.strictEqual(businessDateOf(late), '2026-04-02');
    assert.strictEqual(invoiceDateOf({ invoiceNo: 'CW-00001/26-27', invoicedAt: late }).toISOString(), toDbDate('2026-04-02').toISOString());
    await refuses(() => invoiceDateOf({ invoiceNo: 'CW-00001/26-27', invoicedAt: null }), 409, ERROR_CODES.ORIGINAL_INVOICE_DATE_MISSING, /CW-00001\/26-27 has no invoice date in the app/);

    const line = { lineId: 'l1', itemId: 'i1', sku: 'MILK', itemName: 'UHT Milk', uom: 'Nos', hsnCode: '0401', godownId: null, batchId: null, qty: dec(10), unitPrice: dec(100), gstRate: dec(5), taxableAmount: dec(1000) };
    const order: any = {
      orderId: 'o1', orderNo: 'ORD-1', invoiceNo: 'CW-00001/26-27', invoicedAt: late, companyId: 'CTL', customerId: 'c1', customerName: 'c1', status: 'DELIVERED', creditable: true,
      placeOfSupply: '32', isInterState: false, subtotal: dec(1000), discountAmount: ZERO, grandTotal: dec(1050), creditAmount: dec(1050), lines: [line],
    };
    const earlier = { byLine: new Map(), total: ZERO, refunds: ZERO };
    const facts = (over: Record<string, unknown> = {}): any => ({ creditNoteLimit: dec(5000), companyStateCode: '32', customerStateCode: '32', customerId: 'c1', order, earlier, cashReceived: ZERO, ...over });
    const goods: any = { kind: 'GOODS_RETURN', orderId: 'o1', reason: 'GOODS_RETURNED', lines: [{ orderItemId: 'l1', qty: 1 }] };
    assert.strictEqual(buildNote(goods, facts()).invoiceDate?.toISOString(), toDbDate('2026-04-02').toISOString());
    await refuses(() => buildNote(goods, facts({ order: { ...order, invoicedAt: null } })), 409, ERROR_CODES.ORIGINAL_INVOICE_DATE_MISSING);

    // A note without reference (0.2.0 D2-52): the value alone, no lines, no GST; the customer's state kept for the record, never refused
    const plain: any = { kind: 'ON_ACCOUNT', customerId: 'c1', reason: 'SCHEME', amount: 100.1 };
    const across = buildNote(plain, facts({ order: null, customerStateCode: '29' }));
    assert.deepStrictEqual(
      [across.placeOfSupply, across.isInterState, across.invoiceDate, across.lines.length, across.hasGoods],
      ['29', true, null, 0, false],
    );
    assert.deepStrictEqual(
      [across.totals.subtotal, across.totals.cgstAmount, across.totals.sgstAmount, across.totals.igstAmount, across.totals.roundOff, across.totals.grandTotal].map(Number),
      [100.1, 0, 0, 0, 0, 100.1],
    );
    for (const customerStateCode of ['', '  ', undefined]) assert.strictEqual(buildNote(plain, facts({ order: null, customerStateCode })).placeOfSupply, null);
    await refuses(() => buildNote({ ...plain, lines: [{ value: 100 }] }, facts({ order: null })), 409, ERROR_CODES.GOODS_NEED_INVOICE, /must name the invoice/);
    await refuses(() => buildNote({ ...plain, amount: 0 }, facts({ order: null })), 400, ERROR_CODES.VALUE_REQUIRED);
    await refuses(() => buildNote({ ...plain, refundCash: true }, facts({ order: null })), 400, ERROR_CODES.REFUND_INVOICE);
    assert.deepStrictEqual(buildNote({ ...plain, amount: 6000 }, facts({ order: null })).approvalReasons, ["Above billing's ₹5,000.00 limit"]);
    // With reference: unchanged, GST on the invoice line
    const back = buildNote(goods, facts());
    assert.deepStrictEqual([back.totals.subtotal, back.totals.cgstAmount, back.totals.sgstAmount, back.totals.grandTotal].map(Number), [100, 2.5, 2.5, 105]);
    await refuses(() => buildNote({ ...goods, lines: [] }, facts()), 400, ERROR_CODES.LINE_REQUIRED);
  });

  // ----------------------------------------------------------------
  // Source rules
  // ----------------------------------------------------------------
  await check('source rules: no Unsafe SQL, no raw permission strings, no Redis key outside its file, the old names gone', async () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
      });
    const files = walk(join(process.cwd(), 'src'));
    const unsafe = ['$queryRaw', 'Unsafe'].join('');
    const unsafeExec = ['$executeRaw', 'Unsafe'].join('');
    const oldName = ['cashHanded', 'ToMd'].join('');
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      // The house job runner is the same file in every service: raw statements with bound values, and no Prisma model
      if (file.endsWith('job-runner.ts')) continue;
      assert.ok(!text.includes(unsafe) && !text.includes(unsafeExec), `${file} uses Unsafe SQL`);
      assert.ok(!/RequirePermissions\([^)]*['"]/.test(text), `${file} has a raw permission string`);
      assert.ok(!text.includes(oldName), `${file} still has the old column name`);
      if (!file.endsWith('redis-keys.constant.ts')) assert.ok(!/choice:\$\{/.test(text), `${file} builds a Redis key`);
    }
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8');
    assert.ok(views.includes('v_analytics_office_cash_entries') && views.includes('v_analytics_petty_vouchers'));
    assert.ok(!views.includes(oldName));
    const migration = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    assert.match(migration, /CHECK \("balance" >= 0\)/);
  });

  // ----------------------------------------------------------------
  await check('data access: the credit note list by issuedAt has a NULLS LAST index; open-bill reads say pending > 0 literally', async () => {
    // The one migration (18 Nov 2026): the hand-kept keyset index is at the end of init, with no plain one ending at the date beside it.
    // The one ending with id (24 Nov 2026) is the list oldest first, read backwards
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    assert.doesNotMatch(sql, /CREATE INDEX "credit_notes_companyId_issuedAt_idx"/);
    assert.match(sql, /CREATE INDEX "credit_notes_companyId_issuedAt_nulls_last_id_idx" ON "credit_notes"\("companyId", "issuedAt" DESC NULLS LAST, "id" DESC\);/);
    // The partial open-bill indexes stay, with no full ("companyId", "dueDate") index restored beside them
    assert.doesNotMatch(sql, /CREATE INDEX "customer_bills_companyId_dueDate_idx"/);
    // Nor one ending at the date beside the one with the id (P6): it would be chosen, at times, for the overdue page
    assert.strictEqual((sql.match(/ON "customer_bills"\("companyId", "dueDate"/g) ?? []).length, 1);
    const schema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8');
    assert.doesNotMatch(schema, /@@index\(\[companyId, issuedAt\(sort: Desc\)\]\)/);
    // A generic plan cannot prove "pending" > $n against the partial index's WHERE "pending" > 0: the literal can
    const overview = readFileSync(join(process.cwd(), 'src', 'modules', 'receivables', 'receivables.service.ts'), 'utf8');
    assert.match(overview, /FROM customer_bills\s+WHERE "companyId" = \$\{companyId\} AND pending > 0/);
    assert.doesNotMatch(overview, /customerBill\.aggregate/);
    const standing = readFileSync(join(process.cwd(), 'src', 'modules', 'customers', 'credit-standing.service.ts'), 'utf8');
    // 0.2.0 A4: the most overdue bills of a customer by due date; the ledger's oldest by bill date; the figures of all of them summed (A1)
    assert.match(standing, /WHERE "customerId" >= c\.id AND "customerId" <= c\.id AND pending > 0 ORDER BY "customerId", "dueDate", id LIMIT/);
    assert.match(standing, /WHERE "customerId" >= \$\{customerId\}::uuid AND "customerId" <= \$\{customerId\}::uuid AND pending > 0\s+ORDER BY "customerId", "billDate", id LIMIT/);
    assert.match(standing, /WHERE "customerId" = ANY\(\$\{ids\}::uuid\[\]\) AND pending > 0/);
  });

  await check('views: each v_tally_* view with tally_master_id appends tally_brought_in_by after it, no column moved', async () => {
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8');
    for (const [view, alias, table] of [['v_tally_receipts', 'r', 'receipts'], ['v_tally_credit_notes', 'n', 'credit_notes'], ['v_tally_md_vouchers', 'v', 'md_cash_vouchers'], ['v_tally_contra_vouchers', 'v', 'contra_vouchers'], ['v_tally_petty_vouchers', 'v', 'petty_vouchers']]) {
      const body = new RegExp(`CREATE OR REPLACE VIEW ${view} AS([\\s\\S]*?);`).exec(views)![1];
      assert.match(body, new RegExp(`${alias}\\."tallyMasterId"\\s+AS tally_master_id,\\s+${alias}\\."tallyBroughtInBy"\\s+AS tally_brought_in_by,(?:\\s*--[^\\n]*)?\\s+${alias}\\."tallyChangedAt"\\s+AS changed_at,${coreTail(alias)}\\s+FROM ${table} ${alias}$`), view);
    }
  });

  // ---------------------------------------------------------------- the customer master (18 Nov 2026)
  await check('customer master routes: add, edit, export and import need customer:manage; reading needs customer:read', () => {
    const meta = (name: string) => Reflect.getMetadata(PERMISSIONS_KEY, (CustomersController.prototype as any)[name]);
    for (const name of ['createCustomer', 'updateCustomer', 'exportCustomers', 'sampleCustomers', 'previewCustomerImport', 'importCustomers']) {
      assert.deepStrictEqual(meta(name), [PERMISSIONS.CUSTOMER_MANAGE], name);
    }
    assert.deepStrictEqual(meta('searchCustomers'), [PERMISSIONS.CUSTOMER_READ]);
    // The static paths come before :id, so "export.csv" or "import" is never read as a customer id
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'customers', 'customers.controller.ts'), 'utf8');
    for (const path of ["@Get('export.csv')", "@Get('sample.csv')", "@Post('import/preview')", "@Post('import')"]) assert.ok(source.indexOf(path) < source.indexOf("@Get(':id')"), path);
  });

  await check('a GSTIN must come from the customer\'s state; a CSV row reads like the form, a blank cell keeps the value', () => {
    assert.strictEqual(gstinMatchesState('32ABCDE1234F1Z5', '32'), true);
    assert.strictEqual(gstinMatchesState('29ABCDE1234F1Z5', '32'), false);
    assert.strictEqual(gstinMatchesState(null, '32'), true);
    const cells = (values: Partial<Record<string, string>>) => (column: string) => values[column] ?? '';
    const LEVELS = [{ levelId: 'lvl-cc', code: 'CASH_AND_CARRY', name: 'Cash & Carry', active: true }, { levelId: 'lvl-old', code: 'OLD', name: 'Old', active: false }];
    const fresh = readCustomerRow(cells({ code: 'C-9', name: 'Hotel  Sea   Pearl', customer_type: 'horeca', address: 'Beach Rd', area: 'Kovalam', pincode: '695527', state_code: '32', phone: '+91 98470 12345', credit_limit: '₹50,000', credit_days: '15', price_level: 'Cash & Carry' }), null, LEVELS);
    assert.ok(fresh.ok, !fresh.ok ? fresh.error : '');
    assert.deepStrictEqual(fresh.ok && [fresh.fields.name, fresh.fields.customerType, fresh.fields.creditLimit, fresh.fields.priceLevelId, fresh.fields.priceLevelCode, fresh.fields.distanceKm], ['Hotel Sea Pearl', 'HORECA', 50000, 'lvl-cc', 'CASH_AND_CARRY', 0]);
    assert.ok(!readCustomerRow(cells({ code: 'C-9', price_level: 'Hotels' }), null, LEVELS).ok, 'not a level of the book');
    const missing = readCustomerRow(cells({ code: 'C-9', name: 'Hotel Sea Pearl' }), null, LEVELS);
    assert.ok(!missing.ok && /needs customer_type, address, area, pincode, state_code, phone$/.test(missing.error));
    // 0.1.0 (D-C2): blank credit cells on a new customer make a cash customer, limit 0 and 0 days
    const cash = readCustomerRow(cells({ code: 'C-9', name: 'Hotel Sea Pearl', customer_type: 'horeca', address: 'Beach Rd', area: 'Kovalam', pincode: '695527', state_code: '32', phone: '+91 98470 12345' }), null, LEVELS);
    assert.deepStrictEqual(cash.ok && [cash.fields.creditLimit, cash.fields.creditDays], [0, 0]);
    const existing = {
      name: 'Hotel Sea Pearl', tallyName: null, customerType: 'HORECA' as const, gstin: null, address: 'Beach Rd', area: 'Kovalam', pincode: '695527', stateCode: '32',
      distanceKm: 12, phone: '+91 98470 12345', email: null, creditLimit: 50000, creditDays: 15, priceLevelId: 'lvl-cc', priceLevelCode: 'CASH_AND_CARRY',
    };
    const kept = readCustomerRow(cells({ code: 'C-9', credit_days: '30' }), existing, LEVELS);
    assert.ok(kept.ok);
    const changes = kept.ok ? changesOf(existing, kept.fields) : [];
    assert.strictEqual(describeChanges(changes), 'Credit days 15 → 30');
    assert.ok(!readCustomerRow(cells({ code: 'C-9', pincode: '012345' }), existing, LEVELS).ok, 'a PIN code cannot start with 0');
    assert.ok(!readCustomerRow(cells({ code: 'C-9', customer_type: 'hotel' }), existing, LEVELS).ok, 'not a type');
    assert.ok(!readCustomerRow(cells({ code: 'C-9', credit_days: '400' }), existing, LEVELS).ok, 'over a year of credit');
    // The export writes each customer as a row the import reads back unchanged
    const row = csvRowOf('C-9', existing);
    const back = readCustomerRow((column) => String(row[CUSTOMER_CSV_COLUMNS.indexOf(column as never)] ?? ''), existing, LEVELS);
    assert.ok(back.ok && changesOf(existing, back.fields).length === 0);
  });

  await check('tally_group says where Tally holds a ledger: it gives an owner to a customer with none, never moves one, and reads back unchanged as exported', () => {
    const lekha = { name: 'Lekha', tallyGroup: 'LEKHA' };
    const at = (tallyGroup: string | null, owner: typeof lekha | null = null, tallyGroupPending: string | null = null) => ({ tallyGroup, owner, tallyGroupPending });
    const step = (cell: string, place: Parameters<typeof groupStep>[1]) => { const s = groupStep(cell, place); return typeof s === 'object' ? 'REFUSED' : s; };
    // A new customer, and one with no owner
    assert.deepStrictEqual([step('', null), step('Sundry Debtors', null), step('LEKHA', null)], ['KEEP', 'KEEP', 'TAKE']);
    assert.deepStrictEqual([step('', at(null)), step('sundry  debtors', at(null)), step('LEKHA', at(null)), step('LEKHA', at('Sundry Debtors'))], ['KEEP', 'KEEP', 'TAKE', 'TAKE']);
    // Its own group: nothing to do once Tally's place is known, else that place is filled in
    assert.deepStrictEqual([step('Lekha', at('LEKHA', lekha)), step('LEKHA', at(null, lekha))], ['KEEP', 'TAKE']);
    // Another group: refused, a file never moves a customer
    assert.deepStrictEqual([step('BIJU', at('LEKHA', lekha)), step('Sundry Debtors', at('LEKHA', lekha))], ['REFUSED', 'REFUSED']);
    // A move waiting for Tally: as exported is no change, anything else waits
    assert.deepStrictEqual([step('LEKHA', at('LEKHA', null, 'Sundry Debtors')), step('BIJU', at('LEKHA', null, 'Sundry Debtors'))], ['KEEP', 'REFUSED']);
  });

  await check('a customer edit is audited field by field: e-mail and credit terms on their own lines, the rest on CUSTOMER_EDITED', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'customers', 'customers.service.ts'), 'utf8');
    assert.match(source, /CUSTOMER_AUDIT_ACTIONS\.CUSTOMER_EMAIL_CHANGED/);
    assert.match(source, /CUSTOMER_AUDIT_ACTIONS\.CREDIT_TERMS_CHANGED/);
    assert.match(source, /CUSTOMER_AUDIT_ACTIONS\.CUSTOMER_EDITED/);
    assert.match(source, /CUSTOMER_AUDIT_ACTIONS\.CUSTOMER_CREATED/);
    assert.match(source, /if \(!gstinMatchesState\(after\.gstin, after\.stateCode\)\)/);
    const importer = readFileSync(join(process.cwd(), 'src', 'modules', 'customers', 'customer-import.service.ts'), 'utf8');
    assert.match(importer, /this\.customers\.insertCustomer\(tx, user, companyId, c\.code, c\.fields/);
    assert.match(importer, /this\.customers\.auditChanges\(tx, user, companyId, u\.customer, u\.changes/);
    assert.match(importer, /CUSTOMER_AUDIT_ACTIONS\.CUSTOMERS_IMPORTED/);
  });

  // Every GST rate the business uses (the owner, 18 Nov 2026; 3% added 2 Dec 2026, D2-52), worked out by hand on one ₹10.10 line (credit notes and
  // counter sales split tax with this util)
  await check('every GST rate, 0, 3, 5, 12, 18, 28 and 40%, splits into CGST and SGST or IGST to the paisa', () => {
    const expected: Record<number, { half: string; igst: string }> = {
      0: { half: '0.00', igst: '0.00' },
      3: { half: '0.15', igst: '0.30' },
      5: { half: '0.25', igst: '0.51' },
      12: { half: '0.61', igst: '1.21' },
      18: { half: '0.91', igst: '1.82' },
      28: { half: '1.41', igst: '2.83' },
      40: { half: '2.02', igst: '4.04' },
    };
    for (const rate of [0, 3, 5, 12, 18, 28, 40]) {
      const within = lineAmounts(1, '10.10', rate, false);
      assert.deepStrictEqual([within.cgstAmount.toFixed(2), within.sgstAmount.toFixed(2), within.igstAmount.toFixed(2)], [expected[rate].half, expected[rate].half, '0.00'], `${rate}% within the state`);
      const across = lineAmounts(1, '10.10', rate, true);
      assert.deepStrictEqual([across.cgstAmount.toFixed(2), across.sgstAmount.toFixed(2), across.igstAmount.toFixed(2)], ['0.00', '0.00', expected[rate].igst], `${rate}% across states`);
    }
  });

  await check('an edit refuses null for every field that cannot be cleared (400, before any read); tallyName, gstin and email may be cleared', async () => {
    // Found by the API test (18 Nov 2026): { name: null } passed PartialType's IsOptional and reached the NOT NULL column as a 500
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const svc = Object.create(CustomersService.prototype) as any;
    let reads = 0;
    svc.findOrThrow = async () => {
      reads += 1;
      throw new Error('read the customer before refusing the nulls');
    };
    const user = { id: 'usr-arun', roleCode: 'ADMIN', permissions: ['*'] } as unknown as RequestUser;
    for (const field of ['name', 'customerType', 'address', 'area', 'pincode', 'distanceKm', 'phone', 'stateCode', 'creditLimit', 'creditDays']) {
      const dto = await pipe.transform({ [field]: null }, { type: 'body', metatype: UpdateCustomerDto });
      await refuses(() => svc.updateCustomer(user, 'CTL', 'cust-001', dto), 400, 'Bad Request', new RegExp(`${field} cannot be empty`));
    }
    assert.strictEqual(reads, 0);
    assert.deepStrictEqual(nullFieldsOf({ name: null, gstin: null, tallyName: null, email: null, area: 'Kakkanad' }), ['name']);
    assert.deepStrictEqual(nullFieldsOf({ gstin: null, tallyName: null, email: null }), []);
  });

  await check('the customer export holds the whole book, the sister ledger and inactive customers included (P6 M3): no filter but the book', async () => {
    const svc = Object.create(CustomerImportService.prototype) as any;
    const wheres: any[] = [];
    svc.prisma = {
      customer: {
        count: async ({ where, take }: any) => {
          wheres.push(where);
          assert.strictEqual(take, 50_001, 'counted no further than a file holds');
          return 0;
        },
        findMany: async ({ where }: any) => {
          wheres.push(where);
          return [];
        },
      },
    };
    await svc.exportCsv('CTL');
    assert.strictEqual(wheres.length, 2);
    for (const where of wheres) assert.deepStrictEqual(where, { companyId: 'CTL' });
  });

  // ---------------------------------------------------------------- The web client review of 19 Nov 2026
  // The SQL itself (A1 flag, B14 summary, B6 overview, B7 ledger newest first, B8 receipt by id) is proved on a real PostgreSQL
  // in test/credit-notes-exercise.ts; these are the parts that run without one.

  /** Trips, receipts and handovers for GET /counter/my-cash: Ravi drives, Sunil collects some trips, Anjali is the counter. */
  function cashWorld() {
    const w = world();
    const hours = (n: number) => new Date(Date.now() - n * 3600000);
    const closedAt = hours(4);
    const trip = (id: string, status: string, collectorId: string | null, closed: Date | null) => ({ id, companyId: 'CTL', tripNumber: `TRP-${id}`, status, routeName: 'Route A', vehicleReg: 'KL-01-1', driverId: 'usr-ravi', collectorId, closedAt: closed });
    const trips: Record<string, any> = {
      't-1': trip('t-1', 'TRIP_CLOSED', null, closedAt),
      't-2': trip('t-2', 'TRIP_CLOSED', 'usr-sunil', closedAt),
      't-3': trip('t-3', 'OUT_FOR_DELIVERY', 'usr-sunil', null),
      't-4': trip('t-4', 'TRIP_CLOSED', null, closedAt),
      't-5': trip('t-5', 'TRIP_CLOSED', null, hours(24 * 20)),
      't-8': trip('t-8', 'TRIP_CLOSED', 'usr-sunil', closedAt),
      // t-6 and t-7: the logistics view no longer finds them
    };
    // t-8 answers once only: a second read of the same trips would miss it (the old toReceive carried null)
    let t8Reads = 0;
    w.logistics.tripsOf = async (_companyId: string, ids: string[]) =>
      new Map(ids.filter((id) => trips[id] && (id !== 't-8' || ++t8Reads === 1)).map((id) => [id, trips[id]]));
    let n = 0;
    const receipt = (tripId: string, createdBy: string, cash: number, custody: string, at: Date, components: Row[] = [{ mode: 'CASH', amount: dec(cash) }]) =>
      w.db.rows('receipt').push({ id: `rct-${++n}`, receiptNo: `RCT-${n}`, companyId: 'CTL', orderId: `ord-${n}`, tripId, customerId: 'cust-1', context: 'DELIVERY', createdBy, cashAmount: dec(cash), cashCustody: custody, createdAt: at, components });
    receipt('t-1', 'usr-ravi', 500, 'HANDED_OVER', hours(5));
    receipt('t-1', 'usr-ravi', 0, 'HANDED_OVER', hours(5), [{ mode: 'CHEQUE', amount: dec(1000), reference: 'CHQ-1', bankName: 'Demo Bank', chequeDate: null, photoUrl: null }]);
    receipt('t-1', 'usr-other', 900, 'HANDED_OVER', hours(5));
    receipt('t-2', 'usr-ravi', 300, 'HANDED_OVER', hours(3));
    receipt('t-3', 'usr-ravi', 200, 'HELD', hours(1));
    receipt('t-4', 'usr-ravi', 0, 'HELD', hours(2), [{ mode: 'UPI', amount: dec(400) }]);
    receipt('t-5', 'usr-ravi', 250, 'HANDED_OVER', hours(24 * 20));
    receipt('t-6', 'usr-ravi', 100, 'HELD', hours(24 * 20 - 1));
    receipt('t-8', 'usr-kumar', 50, 'HELD', hours(2));
    const handover = (id: string, tripId: string, collectorId: string | null, receivedBy: string, amount: number, billingAt: Date | null) =>
      w.db.rows('cashHandover').push({ id, companyId: 'CTL', sourceType: 'DRIVER_TRIP', tripId, tripNumber: `TRP-${tripId}`, driverId: 'usr-ravi', collectorId, expected: dec(amount), amount: dec(amount), note: null, receivedBy, receivedAt: hours(2), billingAmount: billingAt ? dec(amount) : null, billingNote: null, billingReceivedBy: billingAt ? 'usr-anjali' : null, billingAt, receiptIds: null });
    handover('h-1', 't-1', null, 'usr-anjali', 500, hours(2));
    handover('h-2', 't-2', 'usr-sunil', 'usr-sunil', 300, null);
    handover('h-5', 't-5', null, 'usr-anjali', 250, hours(24 * 19));
    handover('h-7', 't-7', 'usr-sunil', 'usr-sunil', 80, null);
    // The fake ignores select: give the driver's read only the components its where asks for, as Prisma would
    const find = w.prisma.receipt.findMany;
    w.prisma.receipt.findMany = async (args: any) => {
      const rows = await find(args);
      const mode = args?.select?.components?.where?.mode;
      return mode ? rows.map((r: Row) => ({ ...r, components: (r.components ?? []).filter((c: Row) => c.mode === mode) })) : rows;
    };
    return { ...w, closedAt };
  }

  await check('GET /counter/my-cash (P8): every trip in toReceive, onRoad and holding is a whole object with closedAt, never null', async () => {
    const w = cashWorld();
    const mine: any = await w.counter.getMyCash('CTL', 'usr-sunil');
    assert.deepStrictEqual(mine.toReceive.map((t: any) => [t.id, t.status, t.closedAt]), [['t-8', 'TRIP_CLOSED', w.closedAt.toISOString()]]);
    assert.deepStrictEqual(mine.onRoad.map((t: any) => [t.id, t.status, t.closedAt]), [['t-3', 'OUT_FOR_DELIVERY', null]]);
    const held = new Map(mine.holding.map((h: any) => [h.tripId, h.trip]));
    assert.deepStrictEqual([...held.keys()].sort(), ['t-2', 't-7']);
    const known: any = held.get('t-2');
    assert.deepStrictEqual([known.tripNumber, known.status, known.closedAt, known.routeName, known.cashCollected, known.driver.fullName], ['TRP-t-2', 'TRIP_CLOSED', w.closedAt.toISOString(), 'Route A', 300, 'usr-ravi (Role)']);
    // A trip the logistics view no longer finds is still a whole trip, from its handover; what is not known is null
    const gone: any = held.get('t-7');
    assert.deepStrictEqual([gone.id, gone.tripNumber, gone.status, gone.closedAt, gone.routeName, gone.vehicle.regNumber, gone.driverId, gone.collectorId, gone.cashCollected], ['t-7', 'TRP-t-7', 'TRIP_CLOSED', null, null, null, 'usr-ravi', 'usr-sunil', 0]);
    const fields = ['id', 'tripNumber', 'status', 'closedAt', 'routeName', 'vehicle', 'driverId', 'driver', 'collectorId', 'collector', 'cashCollected', 'cheques', 'chequeTotal'];
    for (const t of [...mine.toReceive, ...mine.onRoad, ...held.values()]) {
      assert.ok(t && typeof t === 'object', 'no null trip');
      assert.deepStrictEqual(Object.keys(t).sort(), [...fields].sort());
      assert.strictEqual(typeof t.status, 'string');
    }
  });

  await check('GET /counter/my-cash driverTrips (P8): per trip of the driver, handed over or not, when and to whom; held cash however old', async () => {
    const w = cashWorld();
    const ravi: any = await w.counter.getMyCash('CTL', 'usr-ravi');
    // Newest first; the UPI-only trip has nothing to hand over; a trip handed over 20 days ago is past the window, one still held is not
    assert.deepStrictEqual(ravi.driverTrips.map((t: any) => t.tripId), ['t-3', 't-2', 't-1', 't-6']);
    const [onRoad, withCollector, atCounter, lost] = ravi.driverTrips;
    assert.deepStrictEqual(onRoad, { tripId: 't-3', tripNumber: 'TRP-t-3', status: 'OUT_FOR_DELIVERY', closedAt: null, cashCollected: 200, cashHeld: 200, chequeCount: 0, chequeTotal: 0, handedOver: false, handover: null });
    assert.deepStrictEqual([withCollector.handedOver, withCollector.cashCollected, withCollector.cashHeld, withCollector.closedAt], [true, 300, 0, w.closedAt.toISOString()]);
    assert.deepStrictEqual(withCollector.handover, {
      id: 'h-2',
      receivedAt: withCollector.handover.receivedAt,
      receivedBy: { id: 'usr-sunil', fullName: 'usr-sunil (Role)' },
      amount: 300,
      toCollector: true,
      billingAt: null,
      billingReceivedBy: null,
    });
    // Only Ravi's own receipts count: another driver's 900 on the same trip is not his
    assert.deepStrictEqual([atCounter.cashCollected, atCounter.cashHeld, atCounter.chequeCount, atCounter.chequeTotal], [500, 0, 1, 1000]);
    assert.deepStrictEqual([atCounter.handover.toCollector, atCounter.handover.receivedBy.id, atCounter.handover.billingReceivedBy.id, typeof atCounter.handover.billingAt], [false, 'usr-anjali', 'usr-anjali', 'string']);
    // Not found in logistics and never handed over: the number and status are not known, so null
    assert.deepStrictEqual([lost.tripNumber, lost.status, lost.closedAt, lost.cashHeld, lost.handedOver, lost.handover], [null, null, null, 100, false, null]);
    assert.deepStrictEqual([ravi.unhandedAmount, ravi.receiptCount], [300, 2]);
    assert.deepStrictEqual((await w.counter.getMyCash('CTL', 'usr-nobody') as any).driverTrips, []);
    assert.deepStrictEqual((await w.counter.getMyCash('FS', 'usr-ravi') as any).driverTrips, [], 'another book');
  });

  await check('B6 age buckets: each bucket\'s due-date range is what ageBucket(daysOverdue()) gives, for every due date as a DATE', () => {
    // 0.1.0: "dueDate" is a DATE, so a bucket is a range of business dates; the DATE column reads back as UTC midnight
    for (const now of [new Date(), new Date('2026-11-22T18:29:59Z'), new Date('2026-11-22T18:30:00Z')]) {
      const bounds = bucketBounds(businessDateOf(now));
      for (let days = -3; days <= 45; days += 1) {
        const due = addDays(businessDateOf(now), -days);
        const inRange = AGE_BUCKETS.filter(({ key }) => {
          const { gte, lt } = bounds[key];
          return (!gte || due >= gte) && (!lt || due < lt);
        }).map((b) => b.key);
        assert.deepStrictEqual(inRange, [ageBucket(daysOverdue(toDbDate(due), now))], `${days} days ago`);
        assert.strictEqual(daysOverdue(toDbDate(due), now), Math.max(days, 0), `${days} days ago`);
      }
    }
  });

  await check('A1 flag filter and the new query parameters: OPEN is NOT_RECEIVED with no acknowledgement; bad values are refused (400)', async () => {
    assert.deepStrictEqual(flagWhere('OPEN'), { hasGoods: true, inspectedAt: { not: null }, notReceivedQty: { gt: 0 }, status: 'ISSUED', flagAckAt: null });
    assert.deepStrictEqual(flagWhere('ACKNOWLEDGED'), { hasGoods: true, inspectedAt: { not: null }, notReceivedQty: { gt: 0 }, flagAckAt: { not: null } });
    assert.strictEqual(((await validates(ListCreditNotesQueryDto, { flag: 'OPEN' })) as Row).flag, 'OPEN');
    await invalid(ListCreditNotesQueryDto, { flag: 'PENDING' });
    const overview = (await validates(ReceivablesOverviewQueryDto, { bucket: 'CURRENT,D30_PLUS', overdue: 'false' })) as Row;
    assert.deepStrictEqual([overview.bucket, overview.overdue], [['CURRENT', 'D30_PLUS'], false]);
    await invalid(ReceivablesOverviewQueryDto, { bucket: 'D45_PLUS' });
    await invalid(ReceivablesOverviewQueryDto, { overdue: '1' });
    assert.strictEqual(((await validates(CustomerLedgerQueryDto, { entriesOrder: 'desc' })) as Row).entriesOrder, 'desc');
    await invalid(CustomerLedgerQueryDto, { entriesOrder: 'DESC' });
  });

  await check('B8 GET /receivables/receipts/:id: the receipt list\'s permissions, its id through SafeIdPipe', () => {
    const meta = (name: 'getReceipt' | 'listReceipts') => Reflect.getMetadata(PERMISSIONS_KEY, (ReceivablesController.prototype as any)[name]);
    assert.deepStrictEqual(meta('getReceipt'), meta('listReceipts'));
    assert.deepStrictEqual(meta('getReceipt'), [PERMISSIONS.CUSTOMER_LEDGER_VIEW, PERMISSIONS.RECEIVABLES_COLLECT]);
    assert.strictEqual(Reflect.getMetadata('path', ReceivablesController.prototype.getReceipt), 'receipts/:id');
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'receivables', 'receivables.controller.ts'), 'utf8');
    assert.match(source, /@Param\('id', SafeIdPipe\) id: string\) \{\s+return this\.receivablesService\.getReceipt/);
  });

  await check('data access (19 Nov 2026): the flag queue and a driver\'s receipts have their indexes, declared and in the one init migration', () => {
    const migrations = readdirSync(join(process.cwd(), 'prisma', 'migrations')).filter((name) => statSync(join(process.cwd(), 'prisma', 'migrations', name)).isDirectory());
    assert.deepStrictEqual(migrations, ['20261105000000_init'], 'one migration');
    const schema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8');
    assert.match(schema, /@@index\(\[companyId, status, flagAckAt, notReceivedQty\]\)/);
    assert.match(schema, /@@index\(\[createdBy, createdAt\(sort: Desc\)\]\)/);
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    assert.match(sql, /CREATE INDEX "credit_notes_companyId_status_flagAckAt_notReceivedQty_idx" ON "credit_notes"\("companyId", "status", "flagAckAt", "notReceivedQty"\);/);
    assert.match(sql, /CREATE INDEX "receipts_createdBy_createdAt_idx" ON "receipts"\("createdBy", "createdAt" DESC\);/);
    // The hand-kept part still closes the file, after everything Prisma generates
    assert.ok(sql.indexOf('-- Hand-kept:') > sql.indexOf('receipts_createdBy_createdAt_idx'), 'hand-kept part last');
  });

  await check('S3 7.6: the credit-note sweeps\' partial indexes ("issuedAt", id) WHERE issued and ("reversedAt", id) WHERE reversed, in the init\'s hand-kept part with their queries; the view exposes both orders', () => {
    const root = process.cwd();
    const sql = readFileSync(join(root, 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r/g, '');
    const ddl = 'CREATE INDEX "credit_notes_issuedAt_id_issued_idx" ON "credit_notes"("issuedAt", "id") WHERE "issuedAt" IS NOT NULL;';
    assert.strictEqual(sql.split(ddl).length, 2, 'the index, once');
    assert.ok(sql.indexOf(ddl) > sql.indexOf('-- Hand-kept:'), 'in the hand-kept part');
    // Its comment names the query it serves
    const before = sql.slice(0, sql.indexOf(ddl)).split('\n').slice(-3, -1).join('\n');
    assert.match(before, /^-- analytics' sale_line_facts sweep \(S3 7\.6\): v_analytics_credit_notes WHERE \(issued_at, credit_note_id\) > \(\$1, \$2\) AND issued_at IS\n-- NOT NULL ORDER BY issued_at, credit_note_id LIMIT 100\./);
    assert.match(readFileSync(join(root, 'prisma', 'schema.prisma'), 'utf8'), /credit_notes_issuedAt_id_issued_idx\)\. Prisma 5 cannot declare a partial index/);
    // The reversed-note sweep's index beside it, with its query
    const reversed = 'CREATE INDEX "credit_notes_reversedAt_id_reversed_idx" ON "credit_notes"("reversedAt", "id") WHERE "reversedAt" IS NOT NULL;';
    assert.strictEqual(sql.split(reversed).length, 2, 'the reversed index, once');
    assert.ok(sql.indexOf(reversed) > sql.indexOf(ddl), 'next to the issued one, in the hand-kept part');
    const reversedComment = sql.slice(0, sql.indexOf(reversed)).split('\n').slice(-4, -1).join('\n');
    assert.match(reversedComment, /^-- analytics' NOTES_REVERSED sweep \(sale_line_facts, S3 7\.6\): v_analytics_credit_notes WHERE reversed_at IS NOT NULL AND \(reversed_at,\n-- credit_note_id\) > \(\$1, \$2\) \[AND \(reversed_at, credit_note_id\) <= \(\$3, \$4\)\] ORDER BY reversed_at, credit_note_id LIMIT 100\.\n-- Partial on reversed notes\.$/);
    // The order the sweep reads: issued_at and credit_note_id are columns of the view analytics reads, and the view says how to read it
    const views = readFileSync(join(root, 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
    const view = /CREATE OR REPLACE VIEW v_analytics_credit_notes AS\nSELECT\n([\s\S]*?)\nFROM credit_notes n\n/.exec(views)![1];
    assert.match(view, /^\s+n\.id\s+AS credit_note_id,$/m);
    assert.match(view, /^\s+n\."issuedAt"\s+AS issued_at,$/m);
    assert.match(view, /^\s+n\."reversedAt"\s+AS reversed_at,$/m);
    assert.ok(views.includes('--   WHERE (issued_at, credit_note_id) > ($1, $2) AND issued_at IS NOT NULL ORDER BY issued_at, credit_note_id LIMIT 100\n'));
    // Its plan check is in the database suite, a script of its own, outside the in-process zone runs
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.scripts['test:index-plans-db'], 'ts-node test/index-plans-db.ts');
    assert.ok(!readFileSync(join(root, 'test', 'run-zones.js'), 'utf8').includes("'test/index-plans-db.ts'"));
  });

  await check('Issue 28 and Issue 3: the real version everywhere', () => {
    assert.strictEqual(SERVICE_METADATA.version, process.env.APP_VERSION?.trim() || 'dev');
    const main = readFileSync(join(process.cwd(), 'src', 'main.ts'), 'utf8');
    assert.match(main, /\.setVersion\(SERVICE_METADATA\.version\)/);
    assert.doesNotMatch(main, /0\.0\.1/);
    const docker = readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8');
    assert.match(docker, /USER node\r?\nARG APP_VERSION=dev\r?\nENV APP_VERSION=\$\{APP_VERSION\}/);
    const workflow = readFileSync(join(process.cwd(), '.github', 'workflows', 'publish-image.yml'), 'utf8');
    assert.match(workflow, /build-args: \|\r?\n\s+APP_VERSION=\$\{\{ steps\.meta\.outputs\.version \}\}/);
  });

  await check('issue 3: the reader password script changes nothing when the role already signs in, and never prints the password', () => {
    // pg and dotenv replaced in the child process: the reader signs in only with the expected password, as the server would.
    // STUB_ASKS=0 is a server that trusts the address (the local postgres image and localhost): no password is asked
    const stubDir = mkdtempSync(join(tmpdir(), 'reader-password-'));
    const stub = join(stubDir, 'pg-stub.js');
    writeFileSync(
      stub,
      `const Module = require('module');
const { EventEmitter } = require('events');
const load = Module._load;
class Client {
  constructor(config) {
    const u = new URL(config.connectionString);
    this.user = decodeURIComponent(u.username);
    this.password = decodeURIComponent(u.password);
    this.queryUser = u.searchParams.get('user');
    this.connection = new EventEmitter();
  }
  async connect() {
    if (this.user.endsWith('_reader')) {
      if (process.env.STUB_ASKS !== '0') this.connection.emit('authenticationSASL', { mechanisms: ['SCRAM-SHA-256'] });
      if (process.env.STUB_SIGNS_IN !== '1') throw Object.assign(new Error('password authentication failed'), { code: '28P01' });
      if (this.password !== process.env.STUB_EXPECT || this.queryUser) throw Object.assign(new Error('mismatch'), { code: 'STUB_MISMATCH' });
    }
    process.stderr.write('STUB connect ' + (this.user || '(none)') + '\\n');
  }
  async query(sql) {
    process.stderr.write('STUB query ' + sql.split(' ').slice(0, 2).join(' ') + '\\n');
    return { rows: [] };
  }
  on() { return this; }
  async end() {}
  escapeIdentifier(s) { return '"' + s + '"'; }
  escapeLiteral(s) { return "'" + s.replace(/'/g, "''") + "'"; }
}
Module._load = function (request, ...rest) {
  if (request === 'pg') return { Client };
  if (request === 'dotenv') return { config: () => ({}) };
  return load.call(this, request, ...rest);
};
`,
    );
    const password = 'Reader%41:pass@/#-2026-xyz';
    const run = (env: Record<string, string>, args: string[] = []) => {
      const out = spawnSync(process.execPath, ['-r', stub, join(process.cwd(), 'scripts', 'set-reader-password.js'), ...args], {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', CUSTOMER_DATABASE_URL: 'postgresql://owner:owner-pw@db.internal:5432/choice_customer_db?schema=public&user=owner', READER_ROLE_PASSWORD: password, STUB_EXPECT: password, ...env },
      });
      return { status: out.status, stdout: out.stdout, stderr: out.stderr, all: out.stdout + out.stderr };
    };
    // The stub goes when the check ends, passed or not
    const cleanUp = () => rmSync(stubDir, { recursive: true, force: true });
    process.once('exit', cleanUp);

    const same = run({ STUB_SIGNS_IN: '1' });
    assert.strictEqual(same.status, 0, same.all);
    assert.strictEqual(same.stdout.trim(), 'choice_customer_reader already signs in with this password: nothing to change.');
    assert.match(same.stderr, /STUB connect choice_customer_reader\nSTUB query SELECT 1\n/);
    assert.doesNotMatch(same.all, /ALTER ROLE|STUB connect owner/, 'no owner connection, no ALTER');

    const changed = run({ STUB_SIGNS_IN: '0' });
    assert.strictEqual(changed.status, 0, changed.all);
    assert.deepStrictEqual(changed.stdout.trim().split(/\r?\n/), [
      'Could not confirm that choice_customer_reader signs in with this password (28P01): setting it.',
      'Password set for choice_customer_reader.',
    ]);
    assert.match(changed.stderr, /STUB connect owner\nSTUB query ALTER ROLE\n/);

    // Let in without being asked for a password (trust): that proves nothing, so the password is set as before
    const trusted = run({ STUB_SIGNS_IN: '1', STUB_ASKS: '0' });
    assert.strictEqual(trusted.status, 0, trusted.all);
    assert.deepStrictEqual(trusted.stdout.trim().split(/\r?\n/), [
      'Could not confirm that choice_customer_reader signs in with this password (NO_PASSWORD_ASKED): setting it.',
      'Password set for choice_customer_reader.',
    ]);
    assert.doesNotMatch(trusted.stderr, /STUB query SELECT 1/, 'nothing is run on a sign-in that proved nothing');
    assert.match(trusted.stderr, /STUB connect owner\nSTUB query ALTER ROLE\n/);
    for (const r of [same, changed, trusted]) {
      assert.ok(!r.all.includes(password) && !r.all.includes(encodeURIComponent(password)), 'the password is never printed');
    }

    // No host in the owner URL (a socket in the query): never tries as someone else, sets the password as before
    const socket = run({ STUB_SIGNS_IN: '1', CUSTOMER_DATABASE_URL: 'postgresql:///choice_customer_db?host=/var/run/postgresql' });
    assert.match(socket.stdout, /\(NO_HOST\): setting it\.\nPassword set for choice_customer_reader\./);

    // --local still works on this machine's database with the sample password, and is still refused anywhere else
    const local = run({ STUB_SIGNS_IN: '1', READER_ROLE_PASSWORD: '', STUB_EXPECT: 'change-me-customer-reader', CUSTOMER_DATABASE_URL: 'postgresql://owner:pw@localhost:5432/choice_customer_db' }, ['--local']);
    assert.strictEqual(local.stdout.trim(), 'choice_customer_reader already signs in with this password: nothing to change.', local.all);
    const remote = run({ READER_ROLE_PASSWORD: '' }, ['--local']);
    assert.strictEqual(remote.status, 1);
    assert.match(remote.stderr, /Refusing --local on db\.internal/);
    const weak = run({ READER_ROLE_PASSWORD: 'short' });
    assert.strictEqual(weak.status, 1);
    assert.match(weak.stderr, /READER_ROLE_PASSWORD must be set/);
    process.removeListener('exit', cleanUp);
    cleanUp();
  });

  await check('contract views: every one is granted to the reader role, and to it alone; no table is', () => {
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/^\s*--.*$/gm, '');
    const made = [...views.matchAll(/CREATE OR REPLACE VIEW (\w+) AS/g)].map((m) => m[1]);
    const granted = [...views.matchAll(/GRANT SELECT ON ([\w,\s]+?) TO (\w+);/g)].flatMap((m) => m[1].split(',').map((v) => [v.trim(), m[2]]));
    assert.ok(made.length > 40, `${made.length} views`);
    assert.strictEqual(new Set(made).size, made.length, 'no view is made twice');
    assert.deepStrictEqual(granted.map(([v]) => v).sort(), [...made].sort(), 'each view granted once, and nothing else');
    assert.deepStrictEqual([...new Set(granted.map(([, role]) => role))], ['choice_customer_reader']);
    assert.match(views, /REVOKE ALL ON ALL TABLES IN SCHEMA public FROM choice_customer_reader;/);
    // Beside a text-cast enum a consumer filters on without an id or a date range, the raw enum as <column>_key, appended last
    for (const [view, column] of [['v_customer_contact', 'customer_type_key'], ['v_credit_notes', 'status_key'], ['v_analytics_petty_vouchers', 'status_key'], ['v_analytics_customers', 'channel_key'], ['v_analytics_office_cash_lines', 'kind_key']]) {
      const body = new RegExp(`CREATE OR REPLACE VIEW ${view} AS\\s+SELECT([\\s\\S]*?)\\sFROM \\w+ \\w\\b`).exec(views)![1].trim();
      assert.match(body, new RegExp(`\\w\\."?\\w+"?\\s+AS ${column}$`), `${view}.${column}`);
    }
  });

  // ---------------------------------------------------------------- the paging audit (24 Nov 2026)
  // Which index each list reads is proved on PostgreSQL in test/index-plans-db.ts; these are the parts that need none.

  /** A table the services list: every findMany, count and aggregate they send is kept, and `rows` answers each findMany. */
  function listed(rows: (args: any) => any[] = () => []) {
    const calls: { op: string; args: any }[] = [];
    const op = (name: string, answer: (args: any) => any) => async (args: any) => {
      calls.push({ op: name, args });
      return answer(args);
    };
    return {
      calls,
      table: {
        findMany: op('findMany', rows),
        count: op('count', ({ take }) => take),
        aggregate: op('aggregate', ({ take }) => ({ _count: { _all: take }, _sum: { total: dec(take) } })),
      },
    };
  }
  const page = (type: new () => object, over: object): any => Object.assign(new type(), over);
  const standingStub: any = { loadOpenBills: async () => new Map(), rules: async () => ({ warnPct: 80, overdueGraceDays: 30 }), displayRules: async () => ({ warnPct: 80, overdueGraceDays: 30 }) };
  const noNames: any = { namesOf: async () => new Map(), ordersOf: async () => new Map(), creditNoteDocuments: async () => new Map() };
  const noteRow = (n: number) => ({ id: `cn-${n}`, customerId: 'cust-1', customer: {}, lines: [], allocations: [], requestedAllocations: [], status: 'ISSUED', kind: 'GOODS_RETURN', reason: 'OTHER', createdAt: new Date(Date.UTC(2026, 0, 1) - n * 1000), createdBy: 'u', onAccount: ZERO, cashRefunded: ZERO, subtotal: ZERO, cgstAmount: ZERO, sgstAmount: ZERO, igstAmount: ZERO, discountAmount: ZERO, roundOff: ZERO, total: dec(10), notReceivedQty: ZERO, cnNo: null });
  const notesOver = (rows: (args: any) => any[] = () => []) => {
    const { calls, table } = listed(rows);
    const prisma: any = { creditNote: table, $queryRaw: async () => [] };
    return { calls, notes: new CreditNotesService(prisma, {} as any, {} as any, noNames, {} as any, {} as any, noNames, {} as any) };
  };
  const receiptsOver = (rows: (args: any) => any[] = () => []) => {
    const { calls, table } = listed(rows);
    return { calls, receivables: new ReceivablesService({ receipt: table } as any, new ReceiptLedgerService({} as any), standingStub, {} as any, noNames, noNames) };
  };
  const customersOver = (rows: (args: any) => any[] = () => []) => {
    const { calls, table } = listed(rows);
    return { calls, customers: new CustomersService({ customer: table } as any, standingStub, {} as any, {} as any) };
  };

  await check('paging: a cursor whose date is not a date, whose amount is not a number or whose name is not a text is 400 INVALID_CURSOR through the real lists, before any read', async () => {
    const { calls, notes } = notesOver();
    const bad = (value: any, sortBy: string) => encodeCursor({ value, id: 'x' }, sortBy, 'desc');
    for (const value of ['tomorrow', '', 5, null]) await refuses(() => notes.list('CTL', page(ListCreditNotesQueryDto, { cursor: bad(value, 'createdAt') })), 400, 'INVALID_CURSOR');
    for (const value of ['abc', '1e5', '', null]) await refuses(() => notes.list('CTL', page(ListCreditNotesQueryDto, { sortBy: 'total', cursor: bad(value, 'total') })), 400, 'INVALID_CURSOR');
    await refuses(() => notes.list('CTL', page(ListCreditNotesQueryDto, { cursor: bad('2026-01-01T00:00:00.000Z', 'issuedAt') })), 400, 'INVALID_CURSOR');
    const r = receiptsOver();
    await refuses(() => r.receivables.listReceipts('CTL', page(ListReceiptsQueryDto, { cursor: bad('tomorrow', 'createdAt') })), 400, 'INVALID_CURSOR');
    await refuses(() => r.receivables.listReceipts('CTL', page(ListReceiptsQueryDto, { sortBy: 'receiptNo', cursor: bad(5, 'receiptNo') })), 400, 'INVALID_CURSOR');
    const c = customersOver();
    await refuses(() => c.customers.searchCustomers('CTL', page(SearchCustomersQueryDto, { cursor: encodeCursor({ value: 5, id: 'x' }, 'name', 'asc') })), 400, 'INVALID_CURSOR');
    await refuses(() => c.customers.searchCustomers('CTL', page(SearchCustomersQueryDto, { sortBy: 'createdAt', cursor: bad('noon', 'createdAt') })), 400, 'INVALID_CURSOR');
    await refuses(() => r.receivables.getOverview('CTL', page(ReceivablesOverviewQueryDto, { cursor: bad('lots', 'currentOutstanding') })), 400, 'INVALID_CURSOR');
    const orders = new OrderReaderService({ get: (_: string, d?: string) => d } as any);
    await refuses(() => orders.creditableInvoices('CTL', null, { page: 1, skip: 0, limit: 5, cursor: bad('noon', 'invoicedAt') }), 400, 'INVALID_CURSOR');
    assert.deepStrictEqual([...calls, ...r.calls, ...c.calls], []);
    await invalid(SearchCustomersQueryDto, { cursor: 'x', page: '2' });
    await invalid(CustomerLedgerQueryDto, { billsCursor: 'not a cursor!' });
  });

  await check('paging: one status, kind or context is sent as itself, not as a list; several are read one at a time, each a range', async () => {
    const one = notesOver();
    await one.notes.list('CTL', page(ListCreditNotesQueryDto, { status: ['ISSUED'] }));
    assert.deepStrictEqual(one.calls.map((c) => [c.op, c.args.where]), [['findMany', { companyId: 'CTL', status: 'ISSUED' }]]);
    await one.notes.list('CTL', page(ListCreditNotesQueryDto, { status: ['ISSUED', 'ISSUED'], kind: ['ON_ACCOUNT'] }));
    assert.deepStrictEqual(one.calls[1].args.where, { companyId: 'CTL', status: 'ISSUED', kind: 'ON_ACCOUNT' });
    const two = notesOver();
    await two.notes.list('CTL', page(ListCreditNotesQueryDto, { status: ['ISSUED', 'REVERSED'], kind: ['ON_ACCOUNT', 'PRICE_CORRECTION'] }));
    assert.deepStrictEqual(two.calls.map((c) => c.args.where.AND[1]), [{ status: 'ISSUED', kind: 'ON_ACCOUNT' }, { status: 'ISSUED', kind: 'PRICE_CORRECTION' }, { status: 'REVERSED', kind: 'ON_ACCOUNT' }, { status: 'REVERSED', kind: 'PRICE_CORRECTION' }]);
    assert.ok(two.calls.every((c) => !JSON.stringify(c.args.where).includes('"in"')), 'no IN');
    // One customer's notes are few: read once, the statuses checked on each
    await two.notes.list('CTL', page(ListCreditNotesQueryDto, { status: ['ISSUED', 'REVERSED'], customerId: 'cust-1' }));
    assert.deepStrictEqual(two.calls[4].args.where, { companyId: 'CTL', status: { in: ['ISSUED', 'REVERSED'] }, customerId: 'cust-1' });
    const r = receiptsOver();
    await r.receivables.listReceipts('CTL', page(ListReceiptsQueryDto, { context: ['COUNTER'] }));
    assert.deepStrictEqual(r.calls[0].args.where, { companyId: 'CTL', context: 'COUNTER' });
    await r.receivables.listReceipts('CTL', page(ListReceiptsQueryDto, { context: ['COUNTER', 'DELIVERY'], customerId: 'cust-1' }));
    assert.deepStrictEqual(r.calls.slice(1).map((c) => c.args.where.AND), [[{ companyId: 'CTL', customerId: 'cust-1' }, { context: 'COUNTER' }], [{ companyId: 'CTL', customerId: 'cust-1' }, { context: 'DELIVERY' }]]);
  });

  await check('paging: a cursor page is exact ranges, each stating where it starts; the null block comes last, and a page past the first 1,000 rows is 400 USE_CURSOR', async () => {
    const { calls, notes } = notesOver();
    const at = '2026-01-01T00:00:00.000Z';
    await notes.list('CTL', page(ListCreditNotesQueryDto, { sortBy: 'issuedAt', sortOrder: 'asc', cursor: encodeCursor({ value: at, id: 'cn-5' }, 'issuedAt', 'asc') }));
    assert.deepStrictEqual(calls.map((c) => c.args.where.AND[1]), [{ issuedAt: new Date(at), id: { gt: 'cn-5' } }, { issuedAt: { gt: new Date(at) } }, { issuedAt: null }]);
    assert.ok(calls.every((c) => c.args.skip === undefined && !JSON.stringify(c.args.where).includes('"OR"')));
    for (const [run, name] of [
      [(over: object) => notes.list('CTL', page(ListCreditNotesQueryDto, over)), 'credit notes'],
      [(over: object) => receiptsOver().receivables.listReceipts('CTL', page(ListReceiptsQueryDto, over)), 'receipts'],
      [(over: object) => customersOver().customers.searchCustomers('CTL', page(SearchCustomersQueryDto, over)), 'customers'],
      [(over: object) => receiptsOver().receivables.getOverview('CTL', page(ReceivablesOverviewQueryDto, over)), 'the overview'],
    ] as [(over: object) => Promise<any>, string][]) {
      await refuses(() => run({ page: 42, limit: 25 }), 400, 'USE_CURSOR');
      await refuses(() => run({ page: 12, limit: 100 }), 400, 'USE_CURSOR');
      assert.ok(name);
    }
    await notes.list('CTL', page(ListCreditNotesQueryDto, { page: 41, limit: 25 }));
    await receiptsOver().receivables.listReceipts('CTL', page(ListReceiptsQueryDto, { page: 11, limit: 100 }));
  });

  await check('paging: the first page counts to 1,001 and says at least 1,000 (totalCapped); a later page and the cursor path count nothing; the summary is the same read, capped', async () => {
    const { calls, notes } = notesOver(({ take }) => Array.from({ length: Math.min(take, 26) }, (_, n) => noteRow(n)));
    const first: any = await notes.list('CTL', page(ListCreditNotesQueryDto, { limit: 25 }));
    assert.deepStrictEqual([first.pagination.totalItems, first.pagination.totalCapped, first.pagination.totalPages, first.items.length], [1000, true, 40, 25]);
    assert.deepStrictEqual(calls.filter((c) => c.op === 'aggregate').map((c) => [c.args.take, c.args.orderBy]), [[1001, [{ createdAt: 'desc' }, { id: 'desc' }]], [1000, [{ createdAt: 'desc' }, { id: 'desc' }]]]);
    assert.deepStrictEqual(first.summary, { count: 1000, total: 1000, capped: true });
    calls.length = 0;
    const second: any = await notes.list('CTL', page(ListCreditNotesQueryDto, { limit: 25, page: 2 }));
    assert.deepStrictEqual([second.pagination.totalItems, second.pagination.totalCapped, second.summary], [51, true, null]);
    const next: any = await notes.list('CTL', page(ListCreditNotesQueryDto, { limit: 25, cursor: first.nextCursor }));
    assert.deepStrictEqual([next.pagination, next.summary], [{ limit: 25, totalItems: null }, null]);
    assert.deepStrictEqual(calls.filter((c) => c.op !== 'findMany'), []);
    // A page that shows the end has its total, and its summary, without a count
    const few = notesOver(() => [noteRow(1), noteRow(2)]);
    const only: any = await few.notes.list('CTL', page(ListCreditNotesQueryDto, { limit: 25 }));
    assert.deepStrictEqual([only.pagination.totalItems, only.pagination.totalCapped, only.summary], [2, false, { count: 2, total: 20, capped: false }]);
    assert.deepStrictEqual(few.calls.map((c) => c.op), ['findMany']);
    const r = receiptsOver(({ take }) => Array.from({ length: Math.min(take, 26) }, (_, n) => ({ id: `r-${n}`, createdAt: new Date(0), total: ZERO, change: ZERO, components: [], allocations: [], createdBy: 'u' })));
    const receipts: any = await r.receivables.listReceipts('CTL', page(ListReceiptsQueryDto, { limit: 25, context: ['COUNTER'] }));
    assert.deepStrictEqual([receipts.pagination.totalItems, receipts.pagination.totalCapped, r.calls.filter((c) => c.op === 'count').map((c) => c.args.take)], [1000, true, [1001]]);
  });

  await check('paging: a sort a filter has no index for is 400 SORT_NOT_SUPPORTED, with the sorts it has; everything the web asks for passes', async () => {
    const { notes } = notesOver();
    for (const over of [{ sortBy: 'total', status: ['ISSUED'] }, { sortBy: 'issuedAt', kind: ['ON_ACCOUNT'] }, { sortBy: 'issuedAt', customerId: 'c' }, { sortBy: 'total', flag: 'OPEN' }, { sortBy: 'total', from: '2026-01-01' }]) {
      await refuses(() => notes.list('CTL', page(ListCreditNotesQueryDto, over)), 400, 'SORT_NOT_SUPPORTED');
    }
    for (const over of [{}, { status: ['ISSUED'] }, { flag: 'OPEN' }, { flag: 'ACKNOWLEDGED' }, { sortBy: 'total', search: 'CN' }, { sortBy: 'issuedAt', orderId: 'o' }]) await notes.list('CTL', page(ListCreditNotesQueryDto, over));
    const { receivables } = receiptsOver();
    for (const over of [{ customerId: 'c' }, { context: ['COUNTER'] }, { to: '2026-01-01' }]) await refuses(() => receivables.listReceipts('CTL', page(ListReceiptsQueryDto, { sortBy: 'receiptNo', ...over })), 400, 'SORT_NOT_SUPPORTED');
    for (const over of [{ sortBy: 'receiptNo' }, { sortBy: 'receiptNo', orderId: 'o' }, { context: ['COUNTER'], from: '2026-01-01', sortBy: 'createdAt', sortOrder: 'desc' }]) await receivables.listReceipts('CTL', page(ListReceiptsQueryDto, over));
    const { customers } = customersOver();
    for (const over of [{ customerType: 'HORECA' }, { channel: 'LULU' }, { ownerId: 'UNASSIGNED' }]) {
      for (const sortBy of ['code', 'currentOutstanding', 'createdAt']) await refuses(() => customers.searchCustomers('CTL', page(SearchCustomersQueryDto, { sortBy, ...over })), 400, 'SORT_NOT_SUPPORTED');
      await customers.searchCustomers('CTL', page(SearchCustomersQueryDto, over));
    }
    await customers.searchCustomers('CTL', page(SearchCustomersQueryDto, { sortBy: 'currentOutstanding', sisterCompany: 'FS' }));
  });

  await check('paging: a customer with more open bills than are kept has the figures of all of them, and how many there are', () => {
    const bill = (n: number, daysAgo: number, pending: number): any => ({ id: `b-${n}`, customerId: 'c', ref: `CW-${n}`, billDate: toDbDate(addDays(businessToday(), -daysAgo - 10)), dueDate: toDbDate(addDays(businessToday(), -daysAgo)), amount: dec(pending), pending: dec(pending), orderId: null });
    const bills = [bill(1, 40, 100), bill(2, 5, 50), bill(3, -3, 25.5)];
    const whole = agedOpen(bills).totals;
    assert.deepStrictEqual([whole.count, whole.overdueAmount.toFixed(2), whole.oldestOverdue, whole.riskScore], [3, '150.00', { ref: 'CW-1', days: 40 }, 4250]);
    const customer: any = { creditLimit: dec(1000), currentOutstanding: dec(175.5) };
    const rules: any = { warnPct: 80, overdueGraceDays: 30 };
    const shown = assessCredit(customer, { bills: [bills[1]], totals: whole }, rules, ZERO, 'CREDIT');
    const full = assessCredit(customer, bills, rules, ZERO, 'CREDIT');
    assert.deepStrictEqual({ ...shown, bills: [] }, { ...full, bills: [] });
    assert.deepStrictEqual([shown.bills.length, shown.billsTotal, shown.stage], [1, 3, 'BLOCK']);
  });

  await check('a delivery with cash or a cheque is HELD by the driver; one of UPI and cards alone has nothing to hand over, and is never open work', async () => {
    for (const [modes, custody] of [[['CASH'], 'HELD'], [['CHEQUE'], 'HELD'], [['UPI', 'CASH'], 'HELD'], [['UPI'], 'DESK'], [['UPI', 'CARD'], 'DESK']] as [string[], string][]) {
      const made: any[] = [];
      const tx: any = { $queryRaw: async () => [{ issued: 1 }], customer: { findUnique: async () => ({ code: 'C1', name: 'Customer' }) }, receipt: { create: async ({ data }: any) => (made.push(data), { ...data, id: 'r', components: [], allocations: [], createdAt: new Date() }) } };
      const svc = new ReceivablesService({ receipt: { findFirst: async () => null }, $transaction: async (run: any) => run(tx) } as any, new ReceiptLedgerService({ add: async () => undefined } as any), standingStub, {} as any, { ordersOf: async () => new Map([['o', { orderId: 'o', companyId: 'CTL', customerId: 'c' }]]) } as any, noNames);
      await svc.handleDelivered({ tripId: 't', orderId: 'o', deliveredByDriverId: 'd', collection: modes.map((mode) => ({ mode, amount: 10, reference: 'x' })) as any });
      assert.deepStrictEqual(made.map((m) => m.cashCustody), [custody], modes.join());
    }
  });

  await check("S1-17: a brought-in receipt or office cash voucher keeps Tally's number; only the book's own series moves, never backwards; no number in Tally stays none (step 4-4)", async () => {
    assert.deepStrictEqual(onYearlySeries('RCT', ' rct-7/26-27 '), { value: 7, fy: '26-27' });
    assert.strictEqual(onYearlySeries('RCT', 'R-12'), null);
    assert.strictEqual(onYearlySeries('CMD', 'CTR-00001/26-27'), null);
    assert.deepStrictEqual(onCreditNoteSeries('CTL', 'ctl/cn-0281/26-27'), { value: 281, fy: '26-27' });
    assert.strictEqual(onCreditNoteSeries('CTL', 'FS/CN-281/26-27'), null, "another company's prefix is another format");
    assert.strictEqual(onCreditNoteSeries('CTL', 'TCN-90000'), null, "Tally's own prefix never moves the CN series");
    const seen: unknown[][] = [];
    const tx: any = { $executeRaw: (_s: TemplateStringsArray, ...values: unknown[]) => (seen.push(values), Promise.resolve(1)) };
    const dto = (voucherNo: string | null) => ({ dryRun: false, sourceRequestId: 'tally-bring-in:d:receipt', tallyOrigin: { masterId: 7, voucherNo, voucherDate: '2026-11-08' } });
    const doc = { series: 'RCT', companyId: 'CTL', label: 'receipt' };
    const none = async () => null;
    // On the series the receipt holds the series' own spelling: Tally's text stays in tallyVoucherNo
    assert.deepStrictEqual(await broughtInNo(tx, dto(`rct-7/26-27`), doc, none), { no: 'RCT-00007/26-27', note: "Tally's number kept, the RCT series moved past it" });
    assert.deepStrictEqual(seen, [['RCT:CTL:26-27', 7, 7]]);
    assert.deepStrictEqual(await broughtInNo(tx, dto('R-12'), doc, none), { no: 'R-12', note: "Tally's number kept as issued (not on the RCT series)" });
    // No number in Tally (0.2.0 step 4-4): kept without one, never minted (there is no mint to call), the series untouched
    assert.deepStrictEqual(await broughtInNo(tx, dto(null), doc, none), { no: null, note: 'Tally gave it no number: kept without one' });
    // Its text says so (not "pending", never "null"), and every brought-in document is origin TALLY (D2-40)
    assert.deepStrictEqual([receiptText(null, 'TALLY'), voucherText(null, 'TALLY'), voucherText(null, 'CHOICE_ERP'), voucherText('CMD-00001/26-27', 'TALLY')], ['Receipt (no number in Tally)', 'Voucher (no number in Tally)', 'Voucher (number pending from Tally)', 'CMD-00001/26-27']);
    assert.deepStrictEqual(originColumns(dto(null) as any, { id: 'u-1' } as any, new Date(0)), { tallyMasterId: 7, tallyVoucherNo: null, tallyBroughtInAt: new Date(0), tallyBroughtInBy: 'u-1', origin: 'TALLY' });
    assert.strictEqual(seen.length, 1, 'neither another format nor a missing number touches the series by keeping');
    // The same number padded or cased otherwise is one exact look-up of the series' spelling, and refused
    const asked: string[] = [];
    await assert.rejects(
      broughtInNo(tx, dto('Rct-0007/26-27'), doc, async (s) => (asked.push(s), { no: 'RCT-00007/26-27', tallyMasterId: 9 })),
      (err: any) => err.getStatus() === 409 && err.getResponse().details.reason === NUMBER_USED && /already has receipt Rct-0007\/26-27 \(as RCT-00007\/26-27\)\./.test(err.getResponse().message),
    );
    assert.deepStrictEqual(asked, ['RCT-00007/26-27']);
  });

  // ----------------------------------------------------------------
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? `\n      ${r.error}` : ''}`);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main();
