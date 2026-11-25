/**
 * The paging audit on PostgreSQL itself (24 Nov 2026): every list of this service over 500,000 bills, receipts, credit notes and office
 * cash lines of two companies and 100,000 customers, with whole days, one imported moment and one imported date of equal values, and
 * values that are rare or lie at one end. Ids are in time order, as the rows lie (uuid v7). The tables are analysed and never vacuumed.
 *
 * The real services are called, every SELECT Prisma sends is captured and EXPLAINed with its own parameters, and what each one reads
 * (the rows its scans give, the rows they filter away and their index entries, times the loops) stays at about one page, whatever the
 * sort, the direction, the filter and the depth: the first page, page 41, the middle, inside the equal values, at the last of them, the
 * last page; as a custom plan and as a prepared statement's generic one. A total is counted to 1,001, on the first page only. A full
 * walk by cursor gives exactly the table. The contract views' pages are read as other services read them, as the reader role. What
 * cannot be exact (search, a range on another column, two filters at once, a balance's sum, whole-book figures) is measured and printed.
 *
 * Throwaway databases only: it fills the database it is given, so it refuses port 5432, a name that does not say it is throwaway, and a
 * database that already has this service's tables. For example, on both 16 and 18:
 *
 *   docker network create paging-test
 *   docker run -d --name paging-pg --network paging-test -e POSTGRES_PASSWORD=test -e PGPORT=5433 postgres:18-alpine -c max_wal_size=2GB
 *   docker exec paging-pg psql -p 5433 -U postgres -c "CREATE DATABASE scratch_paging"
 *   docker run --rm --network paging-test -v <repo>:/app -v <node_modules volume>:/app/node_modules -w /app \
 *     -e PAGING_TEST_DATABASE_URL=postgresql://postgres:test@paging-pg:5433/scratch_paging choice-node26-openssl \
 *     sh -c "npx prisma generate && npm run test:paging-db"
 *   docker rm -f paging-pg && docker network rm paging-test
 *
 * PAGING_ONLY=<regular expression> runs the checks whose name matches.
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { CreditNoteKind, CreditNoteStatus, CustomerChannel, CustomerType, Prisma, PrismaClient } from '@prisma/client';
import { COMPANIES, RECEIPT_CONTEXT, UNASSIGNED_OWNER } from '../src/common/constants/business.constants';
import { COUNT_CAP, MAX_BINDS, MAX_SKIP } from '../src/common/dto/bounded-list';
import { encodeCursor } from '../src/common/dto/cursor';
import { PaginationQueryDto } from '../src/common/dto/pagination.dto';
import { addDays, BUSINESS_ZONE, businessToday, startOfBusinessDay } from '../src/common/utils/date.util';
import { OutboxRelayService } from '../src/infrastructure/messaging/outbox-relay.service';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { CounterService } from '../src/modules/counter/counter.service';
import { CreditNotesService } from '../src/modules/credit-notes/credit-notes.service';
import { CreditableInvoicesQueryDto, ListCreditNotesQueryDto } from '../src/modules/credit-notes/dto/credit-note.dto';
import { CreditStandingService, MAX_BILLS_IN_LIST, MAX_BILLS_OF_ONE } from '../src/modules/customers/credit-standing.service';
import { CustomerImportService } from '../src/modules/customers/customer-import.service';
import { CustomerPricesService } from '../src/modules/customers/customer-prices.service';
import { CustomersService } from '../src/modules/customers/customers.service';
import { CustomerLedgerQueryDto, ListOwnersQueryDto, SearchCustomersQueryDto } from '../src/modules/customers/dto/customer.dto';
import { ListCustomerPricesQueryDto } from '../src/modules/customers/dto/customer-price.dto';
import { OwnersService } from '../src/modules/customers/owners.service';
import { OfficeCashService } from '../src/modules/office-cash/office-cash.service';
import { OpeningService } from '../src/modules/opening/opening.service';
import { ListReceiptsQueryDto, ReceivablesOverviewQueryDto } from '../src/modules/receivables/dto/receivables.dto';
import { ReceiptLedgerService } from '../src/modules/receivables/receipt-ledger.service';
import { ReceivablesService } from '../src/modules/receivables/receivables.service';

Logger.overrideLogger(false);

const url = process.env.PAGING_TEST_DATABASE_URL;
const ONLY = process.env.PAGING_ONLY ? new RegExp(process.env.PAGING_ONLY) : null;
const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;
const N = Number(process.env.PAGING_ROWS ?? 500_000);
const CUSTOMERS = 100_000;
const OPENING = 20_000; // Opening bills: the oldest, one date
const LIMIT = 25;
// A page is limit + 1 rows; an incremental sort behind a unique number fetches a group of rows ahead
const PAGE_BUDGET = LIMIT + 1 + 40;
const COUNT_BUDGET = COUNT_CAP + 1 + 40;
const [BOOK, OTHER] = COMPANIES;
const READER = 'choice_customer_reader';
const BIG = 'cu-050003'; // A tenth of every document
const RARE = 'cu-060007';
const WALKIN = 'cu-070001'; // Two fifths of the receipts, never a collection but three
const TIED_DAY = '2025-03-31'; // One date on 50,000 bills, as an import gives
const T0 = `TIMESTAMPTZ '2024-11-24 00:00:00+00'`;
// The rows of one imported block: ids in the middle of the table, one moment
const [TIED_FROM, TIED_TO] = [100_000, 150_000];

const results: [string, boolean][] = [];
async function check(name: string, run: () => Promise<unknown>) {
  if (ONLY && !ONLY.test(name)) return;
  let error = '';
  try {
    await run();
  } catch (err: any) {
    error = String(err?.message ?? err).slice(0, 3_000);
  }
  results.push([name, !error]);
  console.log(error ? `FAIL  ${name}\n      ${error}` : `PASS  ${name}`);
}
const measured: string[] = [];

interface Statement {
  sql: string;
  params: unknown[];
}
interface Read extends Statement {
  rows: number;
  count: boolean;
  plan: string;
}
const nodesOf = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
const shape = (plan: any): string =>
  nodesOf(plan)
    .filter((n) => n['Relation Name'] || n['Index Name'] || /Sort/.test(n['Node Type']))
    .map((n) => (/Sort/.test(n['Node Type']) ? n['Node Type'] : (n['Index Name'] ?? `${n['Node Type']} ${n['Relation Name']}`)))
    .join(' ');
/** What a plan read: what its scans gave and filtered away; of a bitmap scan, its index entries when they are more. */
function rowsRead(plan: any): number {
  const own = (n: any) => (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Index Recheck'] ?? 0)) * n['Actual Loops'];
  if (plan['Node Type'] === 'Bitmap Heap Scan') {
    const entries = nodesOf(plan).filter((n) => n['Node Type'] === 'Bitmap Index Scan').reduce((sum, n) => sum + n['Actual Rows'] * n['Actual Loops'], 0);
    return Math.max(own(plan), entries);
  }
  return (plan['Relation Name'] ? own(plan) : 0) + (plan.Plans ?? []).reduce((sum: number, p: any) => sum + rowsRead(p), 0);
}

async function main() {
  if (!url) {
    console.error('Set PAGING_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the comment at the top of this file).');
    process.exitCode = 2;
    return;
  }
  const target = new URL(url);
  const database = target.pathname.replace(/^\//, '');
  if (!THROWAWAY.test(database) || (target.port || '5432') === '5432') {
    console.error(`Refused: "${database}" on port ${target.port || '5432'} does not look like a throwaway database.`);
    process.exitCode = 2;
    return;
  }
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const { rows: existing } = await pg.query(`SELECT to_regclass('public.customer_bills') AS t`);
  if (existing[0].t !== null && process.env.PAGING_KEEP !== database) {
    console.error('Refused: this database already has tables. Give the test a throwaway database.');
    process.exitCode = 2;
    await pg.end();
    return;
  }
  const started = Date.now();
  if (existing[0].t === null) await load(pg, database);
  console.log(`loaded in ${Math.round((Date.now() - started) / 1000)} s: ${(await pg.query('SELECT version()')).rows[0].version.split(' on ')[0]}`);
  const { rows: vacuumed } = await pg.query(`SELECT count(*)::int AS n FROM pg_stat_user_tables WHERE (last_vacuum IS NOT NULL OR last_autovacuum IS NOT NULL) AND relname IN ('customers', 'customer_bills', 'receipts', 'credit_notes', 'office_cash_entries')`);
  assert.strictEqual(vacuumed[0].n, 0, 'the tables were vacuumed');

  // ------------------------------------------------------------------ the services, on a client whose statements are captured
  const sent: Statement[] = [];
  const prisma = new PrismaClient({ datasources: { db: { url: `${url}?connection_limit=20` } }, log: [{ emit: 'event', level: 'query' }] });
  // A jsonb parameter is logged as the JSON itself: sent again, it is its text
  const asSent = (p: unknown) => (p && typeof p === 'object' && (!Array.isArray(p) || p.some((x) => typeof x === 'object')) ? JSON.stringify(p) : p);
  (prisma as any).$on('query', (e: any) => {
    if (/^\s*(SELECT|WITH|UPDATE|DELETE)/i.test(e.query)) sent.push({ sql: e.query, params: JSON.parse(e.params).map(asSent) });
  });
  const rules = { warnPct: 80, overdueGraceDays: 30, changeFloat: new Prisma.Decimal(4000), creditNoteLimit: new Prisma.Decimal(5000), pettyCashLimit: new Prisma.Decimal(2000), officeCashLedger: 'CASH', mdCashLedger: 'MD', companyStateCode: '32' };
  const none: any = {};
  const settings: any = { getSettings: async () => rules, creditNoteDocuments: async () => new Map() };
  const staff: any = { namesOf: async () => new Map() };
  const inventory: any = { findCatalogItems: async () => new Map(), itemPrices: async () => new Map(), taxa: async () => new Map(), priceLevels: async () => new Map() };
  const logistics: any = { tripsOf: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, { id, companyId: BOOK, tripNumber: id, status: 'TRIP_CLOSED', routeName: 'R', vehicleReg: 'V', driverId: 'usr-1', collectorId: null, closedAt: null }])), countCollectorTrips: async () => 0 };
  const procurement: any = { counterPayments: async () => [] };
  const orders = new OrderReaderService({ get: (key: string, fallback?: string) => (key === 'ORDER_READ_DATABASE_URL' ? url : fallback) } as any);
  const pool = (orders as any).pool;
  const query = pool.query.bind(pool);
  pool.query = (sql: string, params: unknown[]) => {
    sent.push({ sql, params });
    return query(sql, params);
  };
  const standing = new CreditStandingService(prisma as any, none, settings);
  const customers = new CustomersService(prisma as any, standing, orders, inventory);
  const prices = new CustomerPricesService(prisma as any, inventory, none);
  const owners = new OwnersService(prisma as any, staff);
  const importer = new CustomerImportService(prisma as any, customers);
  const ledger = new ReceiptLedgerService(none);
  const receivables = new ReceivablesService(prisma as any, ledger, standing, customers, orders, staff);
  const notes = new CreditNotesService(prisma as any, none, none, settings, orders, none, staff, none);
  const office = new OfficeCashService(prisma as any, none, settings, staff, none);
  const counter = new CounterService(prisma as any, none, settings, logistics, orders, procurement, staff, { balance: async () => new Prisma.Decimal(0) } as any);
  const opening = new OpeningService(prisma as any, none);

  const literal = (p: unknown): string =>
    p === null ? 'NULL' : Array.isArray(p) ? pg.escapeLiteral(`{${p.map((x) => JSON.stringify(x)).join(',')}}`) : typeof p === 'number' || typeof p === 'boolean' ? String(p) : pg.escapeLiteral(String(p));
  /** The same statement as a prepared one's generic plan: the client's are named and kept, and PostgreSQL may take it after five. */
  const genericRead = async (s: Statement): Promise<{ rows: number; plan: string }> => {
    await pg.query('SET plan_cache_mode = force_generic_plan');
    try {
      await pg.query(`PREPARE generic_read AS ${s.sql}`);
      const { rows } = await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE generic_read${s.params.length ? `(${s.params.map(literal).join(', ')})` : ''}`);
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      return { rows: Math.round(rowsRead(plan)), plan: `generic plan: ${shape(plan)}` };
    } finally {
      await pg.query('DEALLOCATE generic_read').catch(() => undefined);
      await pg.query('RESET plan_cache_mode');
    }
  };

  /** Every statement a call sends, read with its own parameters: what each one reads (with `generic`, the worse of its two plans). */
  const readsOf = async (run: () => Promise<unknown>, generic = false, only?: RegExp): Promise<{ reads: Read[]; answer: any }> => {
    sent.length = 0;
    const answer = await run();
    await new Promise((r) => setTimeout(r, 5));
    const reads: Read[] = [];
    for (const s of sent.filter((x) => /^\s*(SELECT|WITH)/i.test(x.sql) && (!only || only.test(x.sql))).slice()) {
      const { rows } = await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${s.sql}`, s.params as any[]);
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      const read: Read = { ...s, rows: Math.round(rowsRead(plan)), count: /COUNT\(|SUM\(/i.test(s.sql) || s.params.includes(COUNT_CAP), plan: shape(plan) };
      if (generic && /\bLIMIT\b/.test(s.sql)) {
        const other = await genericRead(s);
        if (other.rows > read.rows) Object.assign(read, other);
      }
      reads.push(read);
    }
    return { reads, answer };
  };
  const describe = (r: Read) => `${r.rows} rows: ${r.plan}\n      ${r.sql.replace(/\s+/g, ' ').slice(0, 1_100)}\n      ${JSON.stringify(r.params).slice(0, 400)}`;
  /** Every statement within its budget. */
  const within = (reads: Read[], label: string, skip = 0) => {
    const over = reads.filter((r) => r.rows > (r.count ? Math.max(COUNT_BUDGET, PAGE_BUDGET + skip) : PAGE_BUDGET + skip));
    assert.ok(reads.length > 0, `${label}: sent nothing`);
    assert.deepStrictEqual(over.length, 0, `${label}\n   ${over.map(describe).join('\n   ')}`);
  };
  const dto = <T extends PaginationQueryDto>(type: new () => T, over: object): T => Object.assign(new type(), { limit: LIMIT }, over);
  const rowAt = async (sql: string, params: unknown[] = []) => (await pg.query(sql, params)).rows[0];
  const idsBy = async (sql: string, params: unknown[] = []): Promise<string[]> => (await pg.query(sql, params)).rows.map((r) => r.id);
  const refusedWith = (run: Promise<unknown>, code: string) => assert.rejects(run, (e: any) => e.getStatus?.() === 400 && e.getResponse().error === code);

  interface List {
    name: string;
    table: string;
    /** The rows the list shows, in SQL on alias t. */
    base: string;
    call: (companyId: string, over: object) => Promise<any>;
    /** The cursor's sort name when the call takes none (a list inside another answer). */
    sorts: Record<string, { column: string; type: 'instant' | 'date' | 'text' | 'number'; nullable?: boolean }>;
    /** Each with the sorts it takes; any other is 400 SORT_NOT_SUPPORTED. */
    filters: Record<string, { query: object; sql: string; sorts?: string[] }>;
    only?: RegExp;
    cursorField?: string;
    nextCursor?: string;
    /** The total is exact on every numbered page (the overview's). */
    exactTotal?: boolean;
    /** What a generic plan may read besides: it is made for the customers at large, and sorts the few rows it expects of one. */
    generic?: number;
  }
  const iso = (v: any, type: string) => (v === null ? null : type === 'instant' ? new Date(v).toISOString() : type === 'date' ? `${v}T00:00:00.000Z` : String(v));
  const created = { createdAt: { column: 'createdAt', type: 'instant' as const } };
  const named = ['name'];
  const CUSTOMER_FILTERS: List['filters'] = {
    'type HORECA': { query: { customerType: CustomerType.HORECA }, sql: `t."customerType" = 'HORECA'`, sorts: named },
    'type WALKIN, 5': { query: { customerType: CustomerType.WALKIN }, sql: `t."customerType" = 'WALKIN'`, sorts: named },
    'channel INSTITUTIONAL': { query: { channel: CustomerChannel.INSTITUTIONAL }, sql: `t.channel = 'INSTITUTIONAL'`, sorts: named },
    'channel LULU, 40': { query: { channel: CustomerChannel.LULU }, sql: `t.channel = 'LULU'`, sorts: named },
    'owner of a twentieth': { query: { ownerId: 'own-7' }, sql: `t."ownerId" = 'own-7'`, sorts: named },
    'owner of three': { query: { ownerId: 'own-rare' }, sql: `t."ownerId" = 'own-rare'`, sorts: named },
    unassigned: { query: { ownerId: UNASSIGNED_OWNER }, sql: `t."ownerId" IS NULL AND t."sisterCompany" IS NULL`, sorts: named },
  };
  const both = (filters: List['filters']): List['filters'] =>
    Object.fromEntries(Object.entries(filters).flatMap(([k, f]) => [[k, { ...f, sql: `t.active AND ${f.sql}` }], [`${k}, inactive ones too`, { ...f, query: { ...f.query, includeInactive: true } }]]));
  const openBig = Number((await rowAt(`SELECT count(*) AS n FROM customer_bills WHERE "customerId" = '${BIG}' AND pending > 0`)).n);
  const LISTS: List[] = [
    {
      name: 'GET /receivables/credit-notes',
      table: 'credit_notes',
      base: 'TRUE',
      call: (c, over) => notes.list(c, dto(ListCreditNotesQueryDto, over)),
      sorts: { ...created, issuedAt: { column: 'issuedAt', type: 'instant', nullable: true }, total: { column: 'total', type: 'number' } },
      filters: {
        none: { query: {}, sql: 'TRUE' },
        'status ISSUED': { query: { status: [CreditNoteStatus.ISSUED] }, sql: `t.status = 'ISSUED'`, sorts: ['createdAt'] },
        'status REVERSED': { query: { status: [CreditNoteStatus.REVERSED] }, sql: `t.status = 'REVERSED'`, sorts: ['createdAt'] },
        'status AWAITING_APPROVAL, all newest': { query: { status: [CreditNoteStatus.AWAITING_APPROVAL] }, sql: `t.status = 'AWAITING_APPROVAL'`, sorts: ['createdAt'] },
        'two statuses': { query: { status: [CreditNoteStatus.AWAITING_APPROVAL, CreditNoteStatus.REJECTED] }, sql: `t.status IN ('AWAITING_APPROVAL', 'REJECTED')`, sorts: ['createdAt'] },
        'every status': { query: { status: Object.values(CreditNoteStatus) }, sql: 'TRUE', sorts: ['createdAt'] },
        'kind GOODS_RETURN': { query: { kind: [CreditNoteKind.GOODS_RETURN] }, sql: `t.kind = 'GOODS_RETURN'`, sorts: ['createdAt'] },
        'kind ON_ACCOUNT, all oldest': { query: { kind: [CreditNoteKind.ON_ACCOUNT] }, sql: `t.kind = 'ON_ACCOUNT'`, sorts: ['createdAt'] },
        'two kinds': { query: { kind: [CreditNoteKind.ON_ACCOUNT, CreditNoteKind.PRICE_CORRECTION] }, sql: `t.kind IN ('ON_ACCOUNT', 'PRICE_CORRECTION')`, sorts: ['createdAt'] },
        'a status and a kind': { query: { status: [CreditNoteStatus.ISSUED], kind: [CreditNoteKind.ON_ACCOUNT] }, sql: `t.status = 'ISSUED' AND t.kind = 'ON_ACCOUNT'`, sorts: ['createdAt'] },
        'two statuses and two kinds': {
          query: { status: [CreditNoteStatus.REVERSED, CreditNoteStatus.REJECTED], kind: [CreditNoteKind.ON_ACCOUNT, CreditNoteKind.PRICE_CORRECTION] },
          sql: `t.status IN ('REVERSED', 'REJECTED') AND t.kind IN ('ON_ACCOUNT', 'PRICE_CORRECTION')`,
          sorts: ['createdAt'],
        },
        'customer big': { query: { customerId: BIG }, sql: `t."customerId" = '${BIG}'`, sorts: ['createdAt'] },
        'customer rare': { query: { customerId: RARE }, sql: `t."customerId" = '${RARE}'`, sorts: ['createdAt'] },
        'one order': { query: { orderId: 'or-0250002' }, sql: `t."orderId" = 'or-0250002'` },
        'flag OPEN': { query: { flag: 'OPEN' }, sql: `t."hasGoods" AND t."inspectedAt" IS NOT NULL AND t."notReceivedQty" > 0 AND t.status = 'ISSUED' AND t."flagAckAt" IS NULL`, sorts: ['createdAt'] },
        'flag ACKNOWLEDGED': { query: { flag: 'ACKNOWLEDGED' }, sql: `t."hasGoods" AND t."inspectedAt" IS NOT NULL AND t."notReceivedQty" > 0 AND t."flagAckAt" IS NOT NULL`, sorts: ['createdAt'] },
      },
    },
    {
      name: 'GET /receivables/receipts',
      table: 'receipts',
      base: 'TRUE',
      call: (c, over) => receivables.listReceipts(c, dto(ListReceiptsQueryDto, over)),
      sorts: { ...created, receiptNo: { column: 'receiptNo', type: 'text' } },
      filters: {
        none: { query: {}, sql: 'TRUE' },
        'context COUNTER': { query: { context: [RECEIPT_CONTEXT.COUNTER] }, sql: `t.context = 'COUNTER'`, sorts: ['createdAt'] },
        'context COLLECTION, all oldest': { query: { context: [RECEIPT_CONTEXT.COLLECTION] }, sql: `t.context = 'COLLECTION'`, sorts: ['createdAt'] },
        'two contexts': { query: { context: [RECEIPT_CONTEXT.COLLECTION, RECEIPT_CONTEXT.DELIVERY] }, sql: `t.context IN ('COLLECTION', 'DELIVERY')`, sorts: ['createdAt'] },
        'every context': { query: { context: Object.values(RECEIPT_CONTEXT) }, sql: 'TRUE', sorts: ['createdAt'] },
        'customer big': { query: { customerId: BIG }, sql: `t."customerId" = '${BIG}'`, sorts: ['createdAt'] },
        'customer rare': { query: { customerId: RARE }, sql: `t."customerId" = '${RARE}'`, sorts: ['createdAt'] },
        'the walk-in customer': { query: { customerId: WALKIN }, sql: `t."customerId" = '${WALKIN}'`, sorts: ['createdAt'] },
        "the walk-in customer's three collections": { query: { customerId: WALKIN, context: [RECEIPT_CONTEXT.COLLECTION] }, sql: `t."customerId" = '${WALKIN}' AND t.context = 'COLLECTION'`, sorts: ['createdAt'] },
        'a customer and two contexts': { query: { customerId: BIG, context: [RECEIPT_CONTEXT.COLLECTION, RECEIPT_CONTEXT.DELIVERY] }, sql: `t."customerId" = '${BIG}' AND t.context IN ('COLLECTION', 'DELIVERY')`, sorts: ['createdAt'] },
        'one trip': { query: { tripId: 'tr-4000' }, sql: `t."tripId" = 'tr-4000'` },
        'one order': { query: { orderId: 'or-0250002' }, sql: `t."orderId" = 'or-0250002'` },
      },
    },
    {
      name: 'GET /customers',
      table: 'customers',
      base: 'TRUE',
      call: (c, over) => customers.searchCustomers(c, dto(SearchCustomersQueryDto, over)),
      sorts: { name: { column: 'name', type: 'text' }, code: { column: 'code', type: 'text' }, currentOutstanding: { column: 'currentOutstanding', type: 'number' }, ...created },
      filters: { ...both({ none: { query: {}, sql: 'TRUE' }, ...CUSTOMER_FILTERS }), 'the sister ledger': { query: { sisterCompany: OTHER }, sql: `t.active AND t."sisterCompany" = '${OTHER}'` } },
      // The page's open bills are checked on their own
      only: /FROM (\(SELECT )?"public"\."customers"|"public"\."customers"\."id"/,
    },
    {
      name: 'GET /receivables',
      table: 'customers',
      base: 'TRUE',
      call: (c, over) => receivables.getOverview(c, dto(ReceivablesOverviewQueryDto, over)).then((r) => ({ ...r, items: r.items.map((i) => ({ ...i, id: i.customerId })) })),
      sorts: { currentOutstanding: { column: 'currentOutstanding', type: 'number' }, name: { column: 'name', type: 'text' } },
      filters: {
        none: { query: {}, sql: `(t.active OR t."currentOutstanding" > 0)` },
        'none, inactive ones too': { query: { includeInactive: true }, sql: 'TRUE' },
        ...Object.fromEntries(Object.entries(CUSTOMER_FILTERS).map(([k, f]) => [k, { query: f.query, sql: `(t.active OR t."currentOutstanding" > 0) AND ${f.sql}`, sorts: ['currentOutstanding'] }])),
      },
      // The page's keys; the figures beside them are measured
      only: /SELECT c\.id, .* FROM customers c\s+WHERE/,
      exactTotal: true,
    },
    {
      name: 'GET /customers/:id/ledger, the open bills',
      table: 'customer_bills',
      base: `t."customerId" = '${BIG}' AND t.pending > 0`,
      call: (_c, over) => (customers as any).openBillsPage(BIG, dto(CustomerLedgerQueryDto, over)).then((r: any) => ({ ...r, items: r.rows })),
      sorts: { dueDate: { column: 'dueDate', type: 'date' }, billDate: { column: 'billDate', type: 'date' } },
      filters: { none: { query: {}, sql: 'TRUE' } },
      cursorField: 'billsCursor',
      generic: openBig,
    },
    {
      name: 'GET /customers/:id/prices',
      table: 'customer_prices',
      base: `t."customerId" = '${BIG}'`,
      call: (c, over) => prices.list(c, BIG, dto(ListCustomerPricesQueryDto, over)),
      sorts: { updatedAt: { column: 'updatedAt', type: 'instant' }, itemId: { column: 'itemId', type: 'text' } },
      filters: { none: { query: {}, sql: 'TRUE' }, 'one item': { query: { itemId: 'item-00077' }, sql: `t."itemId" = 'item-00077'` } },
    },
  ];

  // A list's own count (a card's or a batch's COUNT is not one)
  const COUNTED = /^\s*SELECT COUNT\(\*\)(::int AS (n|total))?(, .*)? FROM \(/;
  /** The total a numbered page says: counted to 1,000 on the first; later the end it shows, or at least the rows seen so far. */
  const totalOf = (total: number, skip: number): [number, boolean] =>
    skip === 0 ? [Math.min(total, COUNT_CAP), total > COUNT_CAP] : total <= skip + LIMIT ? [total, false] : [skip + LIMIT + 1, true];

  const SQL_ORDER = (s: { column: string; nullable?: boolean }, order: string) => `t."${s.column}" ${order}${s.nullable ? ' NULLS LAST' : ''}, t.id ${order}`;
  const listSql = (l: List, filterSql: string) => `FROM ${l.table} t WHERE t."companyId" = '${BOOK}' AND ${l.base} AND ${filterSql}`;

  // ------------------------------------------------------------------ every list, sort, direction, filter and position
  for (const l of LISTS) {
    for (const [filterName, f] of Object.entries(l.filters)) {
      if (ONLY && !ONLY.test(l.name)) continue;
      const total = Number((await rowAt(`SELECT count(*) AS n ${listSql(l, f.sql)}`)).n);
      for (const [sortBy, s] of Object.entries(l.sorts)) {
        if (f.sorts && !f.sorts.includes(sortBy)) {
          await check(`${l.name} [${filterName}] by ${sortBy}: 400 SORT_NOT_SUPPORTED`, () => refusedWith(l.call(BOOK, { ...f.query, sortBy }), 'SORT_NOT_SUPPORTED'));
          continue;
        }
        for (const order of ['desc', 'asc'] as const) {
          const label = `${l.name} [${filterName}] by ${sortBy} ${order} (${total.toLocaleString('en-IN')})`;
          await check(label, async () => {
            const column = s.type === 'date' ? `t."${s.column}"::text` : `t."${s.column}"`;
            const meet = async (r: any) => {
              if (s.type === 'instant' && r.v && Object.keys(f.query).length > 0) moment = Math.max(moment, Number((await rowAt(`SELECT count(*) AS n FROM ${l.table} t WHERE t."companyId" = '${BOOK}' AND t."${s.column}" = $1`, [r.v])).n));
            };
            const cursorAt = (r: any) => ({ [l.cursorField ?? 'cursor']: encodeCursor({ value: iso(r.v, s.type), id: r.id }, sortBy, order) });
            const positionAt = async (offset: number) => {
              const r = await rowAt(`SELECT t.id, ${column} AS v ${listSql(l, f.sql)} ORDER BY ${SQL_ORDER(s, order)} OFFSET ${offset} LIMIT 1`);
              await meet(r);
              return cursorAt(r);
            };
            const pages: [string, object, number][] = [['first', {}, 0]];
            const tiedFrom = new Map<string, number>();
            // A page that starts at one moment, under a filter, may read that moment's rows of the book: an index under the filter is no
            // cheaper for the one row the planner expects there (bounded-list.ts reads the moment as a range of its own)
            let moment = 0;
            if (total > MAX_SKIP + LIMIT) pages.push([`page ${MAX_SKIP / LIMIT + 1}`, { page: MAX_SKIP / LIMIT + 1 }, MAX_SKIP]);
            if (total > 3) pages.push(['middle', await positionAt(Math.floor(total / 2)), 0]);
            if (total > LIMIT) pages.push(['last', await positionAt(total - 5), 0]);
            // The value most rows share: a page inside it, and one from its last row
            const [most] = total > 100 && sortBy !== 'code' ? (await pg.query(`SELECT ${column} AS v, count(*) AS n ${listSql(l, f.sql)} AND t."${s.column}" IS NOT NULL GROUP BY 1 HAVING count(*) > 30 ORDER BY 2 DESC LIMIT 1`)).rows : [];
            if (most) {
              const tied = `${listSql(l, f.sql)} AND t."${s.column}" = $1`;
              const inside = await rowAt(`SELECT t.id, ${column} AS v ${tied} ORDER BY t.id ${order} OFFSET ${Math.floor(Number(most.n) / 2)} LIMIT 1`, [most.v]);
              const end = await rowAt(`SELECT t.id, ${column} AS v ${tied} ORDER BY t.id ${order === 'asc' ? 'desc' : 'asc'} LIMIT 1`, [most.v]);
              for (const [position, r] of [[`inside the ${most.n} equal values`, inside], ['at the last of the equal values', end]] as [string, any][]) {
                // How many rows come up to this one, itself among them
                const [before, upTo] = order === 'desc' ? ['>', '>='] : ['<', '<='];
                await meet(r);
                tiedFrom.set(position, Number((await rowAt(`SELECT count(*) AS n ${listSql(l, f.sql)} AND (t."${s.column}" ${before} $1 OR (t."${s.column}" = $1 AND t.id ${upTo} $2))`, [r.v, r.id])).n));
                pages.push([position, cursorAt(r), 0]);
              }
            }
            for (const [position, over, skip] of pages) {
              const { reads, answer } = await readsOf(() => l.call(BOOK, { ...f.query, sortBy, sortOrder: order, ...over }), true, l.only);
              within(reads, `${label}, ${position}`, skip + moment + (l.generic ?? 0));
              // The page is the table's own rows, in the list's order
              const from = position === 'first' ? 0 : position === 'middle' ? Math.floor(total / 2) + 1 : position === 'last' ? total - 4 : skip || tiedFrom.get(position)!;
              const want = await idsBy(`SELECT t.id ${listSql(l, f.sql)} ORDER BY ${SQL_ORDER(s, order)} OFFSET ${from} LIMIT ${LIMIT}`);
              assert.deepStrictEqual(answer.items.map((i: any) => i.id), want, `${label}, ${position}: the rows`);
              assert.strictEqual(answer.nextCursor === null, from + LIMIT >= total, `${label}, ${position}: nextCursor`);
              if ((l.cursorField ?? 'cursor') in over) assert.strictEqual(answer.pagination.totalItems, null);
              else {
                const [items, capped] = l.exactTotal ? [total, false] : totalOf(total, skip);
                assert.strictEqual(answer.pagination.totalItems, items, `${label}, ${position}: totalItems`);
                assert.strictEqual(answer.pagination.totalCapped, capped, `${label}, ${position}: totalCapped`);
              }
              if (position !== 'first') assert.ok(!reads.some((r) => COUNTED.test(r.sql)), `${label}, ${position}: only the first page counts`);
            }
          });
        }
      }
    }
    await check(`${l.name}: a page past the first ${MAX_SKIP} rows is 400 USE_CURSOR, and the read is not sent`, async () => {
      sent.length = 0;
      await refusedWith(l.call(BOOK, { page: MAX_SKIP / LIMIT + 2 }), 'USE_CURSOR');
      assert.ok(!sent.some((x) => x.sql.includes(l.table) && /OFFSET/.test(x.sql) && x.params.includes(MAX_SKIP + LIMIT)));
    });
    await check(`${l.name}: a cursor of another sort, or whose value is not the sort's, is 400 INVALID_CURSOR`, async () => {
      for (const [sortBy, s] of Object.entries(l.sorts)) {
        const bad = s.type === 'text' ? [5, null] : s.type === 'number' ? ['abc', '1e5', null] : ['not a date', 5, ...(s.nullable ? [] : [null])];
        for (const value of bad) await refusedWith(l.call(BOOK, { sortBy, sortOrder: 'desc', [l.cursorField ?? 'cursor']: encodeCursor({ value: value as any, id: 'x' }, sortBy, 'desc') }), 'INVALID_CURSOR');
        await refusedWith(l.call(BOOK, { sortBy, sortOrder: 'desc', [l.cursorField ?? 'cursor']: encodeCursor({ value: '2026-01-01T00:00:00.000Z', id: 'x' }, 'other', 'desc') }), 'INVALID_CURSOR');
      }
    });
  }

  // ------------------------------------------------------------------ full walks: every row once, in the table's order
  /** Two long lists, compared without printing them. */
  const sameRows = (got: unknown[], want: unknown[], label = 'row') => {
    assert.strictEqual(got.length, want.length);
    const at = got.findIndex((g, i) => JSON.stringify(g) !== JSON.stringify(want[i]));
    assert.strictEqual(at, -1, `${label} ${at}: ${JSON.stringify(got[at])}, wanted ${JSON.stringify(want[at])}`);
  };
  const walk = async (call: (over: object) => Promise<any>, want: string[], limit = 100) => {
    const got: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await call({ limit, ...(cursor ? { cursor } : {}) });
      got.push(...page.items.map((i: any) => i.id));
      cursor = page.nextCursor;
    } while (cursor);
    sameRows(got, want);
    return want.length;
  };
  const listOf = (name: string) => LISTS.find((l) => l.name === name)!;
  const WALKS: [string, object, string, string][] = [
    ['GET /receivables/credit-notes', { sortBy: 'createdAt', sortOrder: 'desc' }, 'TRUE', 'createdAt'],
    ['GET /receivables/credit-notes', { sortBy: 'issuedAt', sortOrder: 'asc' }, 'TRUE', 'issuedAt'],
    ['GET /receivables/credit-notes', { sortBy: 'issuedAt', sortOrder: 'desc' }, 'TRUE', 'issuedAt'],
    ['GET /receivables/credit-notes', { sortBy: 'createdAt', sortOrder: 'asc', status: ['REJECTED', 'REVERSED'], kind: ['GOODS_RETURN', 'PRICE_CORRECTION'] }, `t.status IN ('REJECTED', 'REVERSED') AND t.kind IN ('GOODS_RETURN', 'PRICE_CORRECTION')`, 'createdAt'],
    ['GET /receivables/receipts', { sortBy: 'createdAt', sortOrder: 'desc' }, 'TRUE', 'createdAt'],
    ['GET /receivables/receipts', { sortBy: 'createdAt', sortOrder: 'asc', context: ['COLLECTION', 'DELIVERY'] }, `t.context IN ('COLLECTION', 'DELIVERY')`, 'createdAt'],
    ['GET /customers', { sortBy: 'name', sortOrder: 'asc' }, 't.active', 'name'],
    ['GET /customers', { sortBy: 'currentOutstanding', sortOrder: 'desc', includeInactive: true }, 'TRUE', 'currentOutstanding'],
    ['GET /receivables', { sortBy: 'currentOutstanding', sortOrder: 'desc' }, `(t.active OR t."currentOutstanding" > 0)`, 'currentOutstanding'],
    ['GET /receivables', { sortBy: 'name', sortOrder: 'asc' }, `(t.active OR t."currentOutstanding" > 0)`, 'name'],
  ];
  for (const [name, over, filterSql, column] of WALKS) {
    const l = listOf(name);
    const { sortOrder } = over as { sortOrder: string };
    await check(`a full walk by cursor of ${name} ${JSON.stringify(over)} gives exactly the table's rows`, async () => {
      const want = await idsBy(`SELECT t.id FROM ${l.table} t WHERE t."companyId" = '${OTHER}' AND ${l.base} AND ${filterSql} ORDER BY t."${column}" ${sortOrder}${column === 'issuedAt' ? ' NULLS LAST' : ''}, t.id ${sortOrder}`);
      measured.push(`walked ${(await walk((page) => l.call(OTHER, { ...over, ...page }), want)).toLocaleString('en-IN')} rows of ${name} ${JSON.stringify(over)}`);
    });
  }
  for (const sortBy of ['dueDate', 'billDate']) {
    await check(`a full walk by billsCursor of one customer's open bills by ${sortBy} gives exactly the table's rows`, async () => {
      const l = listOf('GET /customers/:id/ledger, the open bills');
      const want = await idsBy(`SELECT t.id FROM customer_bills t WHERE ${l.base} ORDER BY t."${sortBy}" ASC, t.id ASC`);
      await walk(({ cursor, ...rest }: any) => l.call(BOOK, { sortBy, sortOrder: 'asc', ...rest, ...(cursor ? { billsCursor: cursor } : {}) }), want);
    });
  }

  // ------------------------------------------------------------------ the credit-note summary
  await check('the credit-note summary: the first page only, exact to 1,000 notes, then of the newest 1,000 and capped; with one filter and several', async () => {
    const summary = async (over: object) => (await notes.list(BOOK, dto(ListCreditNotesQueryDto, over))).summary;
    const want = async (where: string, order = 'DESC') => {
      const r = await rowAt(`SELECT count(*)::int AS n, SUM(total)::float8 AS s FROM (SELECT total FROM credit_notes t WHERE "companyId" = $1 AND ${where} ORDER BY "createdAt" ${order}, id ${order} LIMIT ${COUNT_CAP}) x`, [BOOK]);
      const all = Number((await rowAt(`SELECT count(*) AS n FROM credit_notes t WHERE "companyId" = $1 AND ${where}`, [BOOK])).n);
      return { count: r.n, total: r.s ?? 0, capped: all > COUNT_CAP };
    };
    assert.deepStrictEqual(await summary({}), await want('TRUE'));
    assert.deepStrictEqual(await summary({ sortOrder: 'asc' }), await want('TRUE', 'ASC'));
    assert.deepStrictEqual(await summary({ status: ['ISSUED'] }), await want(`status = 'ISSUED'`));
    assert.deepStrictEqual(await summary({ status: ['REJECTED', 'REVERSED'] }), await want(`status IN ('REJECTED', 'REVERSED')`));
    assert.deepStrictEqual(await summary({ kind: ['ON_ACCOUNT'] }), await want(`kind = 'ON_ACCOUNT'`));
    assert.deepStrictEqual(await summary({ customerId: RARE }), await want(`"customerId" = '${RARE}'`));
    const open = `"hasGoods" AND "inspectedAt" IS NOT NULL AND "notReceivedQty" > 0 AND status = 'ISSUED' AND "flagAckAt" IS NULL`;
    assert.deepStrictEqual(await summary({ flag: 'OPEN' }), await want(open));
    assert.deepStrictEqual(await summary({ flag: 'OPEN', customerId: RARE }), { count: 0, total: 0, capped: false });
    assert.deepStrictEqual(await summary({ flag: 'OPEN', kind: ['PRICE_CORRECTION'] }), await want(`${open} AND kind = 'PRICE_CORRECTION'`));
    assert.strictEqual(await summary({ page: 2 }), null);
    const first = await notes.list(BOOK, dto(ListCreditNotesQueryDto, {}));
    assert.strictEqual(await summary({ cursor: first.nextCursor }), null);
  });

  // ------------------------------------------------------------------ the invoices that can take a note (order-sales' view, a stand-in here)
  await check('GET /receivables/credit-notes/invoices: a page is limit + 1 invoices and those passed over, at any depth; the total is counted to 1,001', async () => {
    const where = `company_id = '${BOOK}' AND creditable`;
    const order = 'invoiced_at DESC NULLS LAST, order_id DESC';
    const total = Number((await rowAt(`SELECT count(*) AS n FROM v_creditable_invoices WHERE ${where}`)).n);
    const at = async (offset: number) => {
      const r = await rowAt(`SELECT order_id, invoiced_at FROM v_creditable_invoices WHERE ${where} ORDER BY ${order} OFFSET ${offset} LIMIT 1`);
      return { cursor: encodeCursor({ value: r.invoiced_at?.toISOString() ?? null, id: r.order_id }, 'invoicedAt', 'desc') };
    };
    for (const [position, over, from] of [['first', {}, 0], ['page 41', { page: 41 }, MAX_SKIP], ['middle', await at(total >> 1), (total >> 1) + 1], ['seven tenths', await at(Math.floor(total * 0.7)), Math.floor(total * 0.7) + 1]] as [string, object, number][]) {
      const { reads, answer } = await readsOf(() => notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, over)), true, /v_creditable_invoices/);
      // One invoice in ten is on the road or cancelled: passed over
      const over10 = reads.filter((r) => r.rows > ((r.count ? COUNT_BUDGET : PAGE_BUDGET + from * Number(position === 'page 41')) * 10) / 8);
      assert.deepStrictEqual(over10.map(describe), [], position);
      assert.deepStrictEqual(answer.items.map((i: any) => i.id), (await pg.query(`SELECT order_id FROM v_creditable_invoices WHERE ${where} ORDER BY ${order} OFFSET ${from} LIMIT ${LIMIT}`)).rows.map((r) => r.order_id), position);
      const [items, capped] = totalOf(total, from);
      if ('cursor' in over) assert.strictEqual(answer.pagination.totalItems, null);
      else assert.deepStrictEqual([answer.pagination.totalItems, answer.pagination.totalCapped], [items, capped]);
    }
    await refusedWith(notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, { page: 42 })), 'USE_CURSOR');
    await refusedWith(notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, { cursor: encodeCursor({ value: 'tomorrow', id: 'x' }, 'invoicedAt', 'desc') })), 'INVALID_CURSOR');
    const tail = await readsOf(async () => notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, await at(total - 5))), false, /invoiced_at IS NULL/);
    measured.push(`creditable invoices, the last page: the undated range reads ${tail.reads.reduce((n, r) => n + r.rows, 0).toLocaleString('en-IN')} orders not invoiced yet (order-sales' to bound)`);
  });
  await check('GET /receivables/credit-notes/invoices by cursor, a whole book: every invoice once, the undated last', async () => {
    const want = (await pg.query(`SELECT order_id AS id FROM v_creditable_invoices WHERE company_id = $1 AND creditable ORDER BY invoiced_at DESC NULLS LAST, order_id DESC`, [OTHER])).rows.map((r) => r.id);
    await walk((page) => notes.invoices(OTHER, dto(CreditableInvoicesQueryDto, page)), want);
  });

  // ------------------------------------------------------------------ the running ledger
  const ledgerOf = (id: string, over: object): Promise<any> => customers.getLedger(BOOK, id, dto(CustomerLedgerQueryDto, over));
  /** The whole ledger as it is defined, one window over every move: `take` of its rows from `offset`, with how many there are. */
  const ledgerSql = async (id: string, order: 'asc' | 'desc' = 'asc', offset = 0, take = 1_000_000) =>
    (
      await pg.query(
        `WITH moves AS (
           SELECT COALESCE(b."billedAt", b."billDate"::timestamp AT TIME ZONE $2) AS at, 'OPENING_BILL' AS kind, b.id, b.amount FROM customer_bills b WHERE b."customerId" = $1 AND b."orderId" IS NULL
           UNION ALL SELECT r."createdAt", 'RECEIPT', r.id, -r.total FROM receipts r WHERE r."customerId" = $1
           UNION ALL SELECT n."issuedAt", 'CREDIT_NOTE', n.id, -n.total FROM credit_notes n WHERE n."customerId" = $1 AND n.status IN ('ISSUED', 'REVERSED')
           UNION ALL SELECT n."issuedAt", 'CASH_REFUND', n.id || ':refund', n.total FROM credit_notes n WHERE n."customerId" = $1 AND n.status IN ('ISSUED', 'REVERSED') AND n."refundCash"
           UNION ALL SELECT n."reversedAt", 'CREDIT_NOTE', n.id || ':reversal', n.total FROM credit_notes n WHERE n."customerId" = $1 AND n.status = 'REVERSED'
           UNION ALL SELECT n."reversedAt", 'CASH_REFUND', n.id || ':refund-reversal', -n.total FROM credit_notes n WHERE n."customerId" = $1 AND n.status = 'REVERSED' AND n."refundCash"
           UNION ALL SELECT o.invoiced_at, 'INVOICE', o.order_id, o.grand_total FROM v_customer_invoices o WHERE o.customer_id = $1 AND o.amount_received + o.credit_amount >= o.grand_total - 0.005)
         SELECT kind, id, at, SUM(amount) OVER (ORDER BY at, kind COLLATE "C", id COLLATE "C")::float8 AS balance, (COUNT(*) OVER ())::int AS entries FROM moves
          ORDER BY at ${order}, kind COLLATE "C" ${order}, id COLLATE "C" ${order} OFFSET ${offset} LIMIT ${take}`,
        [id, BUSINESS_ZONE],
      )
    ).rows as { kind: string; id: string; at: Date; balance: number; entries: number }[];
  const bare = (r: any) => ({ id: r.id, kind: r.kind, balance: r.balance });
  for (const order of ['asc', 'desc'] as const) {
    await check(`the running ledger of a tenth of the book, ${order}: the rows of a page are read exactly from each source, at any depth, with the balances of the whole`, async () => {
      const [{ entries }] = await ledgerSql(BIG, order, 0, 1);
      const openingBills = Number((await rowAt('SELECT count(*) AS n FROM customer_bills WHERE "customerId" = $1 AND "orderId" IS NULL', [BIG])).n);
      for (const [position, from] of [['first', 0], ['half way', entries >> 1], ['last', entries - 10]] as [string, number][]) {
        // The row before the page, and the page's own
        const slice = await ledgerSql(BIG, order, Math.max(0, from - 1), LIMIT + 1);
        const p = from > 0 ? slice.shift() : undefined;
        // As a custom plan: a generic one is made for the customers at large, and reads one side of this one's history, as the balance's sum does
        const { reads, answer } = await readsOf(() => ledgerOf(BIG, { entriesOrder: order, ...(p ? { cursor: encodeCursor({ value: p.at.toISOString(), id: `${p.kind}:${p.id}` }, 'ledger', order) } : {}) }), false, /m\.kind COLLATE|v_customer_invoices.*LIMIT/s);
        const page = reads.filter((r) => !/NOT \(amount_received/.test(r.sql));
        assert.strictEqual(page.length, 2, `${page.length} reads`);
        // Six sources; rows of one moment are met by each, and the customer's opening bills (few) are read whole: their moment is worked out
        for (const r of page) assert.ok(r.rows <= 8 * PAGE_BUDGET + openingBills, `${position}\n   ${describe(r)}`);
        assert.deepStrictEqual(answer.entries.map(bare), slice.slice(0, LIMIT).map(bare), position);
        const { reads: rest } = await readsOf(() => ledgerOf(BIG, { entriesOrder: order, ...(p ? { cursor: encodeCursor({ value: p.at.toISOString(), id: `${p.kind}:${p.id}` }, 'ledger', order) } : {}) }));
        const sums = rest.filter((r) => /SUM\(/.test(r.sql) && !/GROUP BY/.test(r.sql)).reduce((n, r) => n + r.rows, 0);
        const other = rest.filter((r) => !/SUM\(/.test(r.sql) && !/m\.kind COLLATE|v_customer_invoices/.test(r.sql));
        // The standing's bills: at most this customer's open ones, which its totals read too
        for (const r of other) assert.ok(r.rows <= openBig + 60, describe(r));
        const unsettled = rest.filter((r) => /NOT \(amount_received/.test(r.sql)).reduce((n, r) => n + r.rows, 0);
        measured.push(`ledger of ${entries.toLocaleString('en-IN')} entries, ${order}, ${position}: the balance sums ${sums.toLocaleString('en-IN')} rows; the unsettled invoices read ${unsettled.toLocaleString('en-IN')}`);
      }
    });
  }
  await check('the running ledger by cursor, both ways, through a whole customer: every entry once, with its balance', async () => {
    const { id } = await rowAt(`SELECT "customerId" AS id FROM credit_notes WHERE "companyId" = $1 AND status = 'REVERSED' AND "refundCash" AND "customerId" NOT IN ('${BIG}', '${RARE}', '${WALKIN}') ORDER BY id LIMIT 1`, [BOOK]);
    const whole = await ledgerSql(id);
    assert.ok(whole.length > 10, `${whole.length} entries`);
    for (const order of ['asc', 'desc'] as const) {
      const got: any[] = [];
      let cursor: string | null = null;
      do {
        const page: any = await ledgerOf(id, { entriesOrder: order, limit: 3, ...(cursor ? { cursor } : {}) });
        got.push(...page.entries.map(bare));
        cursor = page.nextCursor;
      } while (cursor);
      assert.deepStrictEqual(got, (order === 'asc' ? whole : [...whole].reverse()).map(bare));
    }
  });

  // ------------------------------------------------------------------ office cash
  const bookSql = async (companyId: string, offset = 0, take = 1_000_000) =>
    (await pg.query(`SELECT id, SUM("cashIn" - "cashOut") OVER (ORDER BY at, seq)::float8 AS balance, at, seq::text AS seq FROM office_cash_entries e WHERE "companyId" = $1 ORDER BY e.at DESC, e.seq DESC OFFSET ${offset} LIMIT ${take}`, [companyId])).rows as { id: string; balance: number; at: Date; seq: string }[];
  await check('GET /office-cash/entries: a page is its own lines at any depth, with the balances of the whole book, and no sum of the newer lines', async () => {
    const whole = await bookSql(BOOK, 0, 300);
    const lines = Number((await rowAt('SELECT count(*) AS n FROM office_cash_entries WHERE "companyId" = $1', [BOOK])).n);
    let page: any = await office.entries(BOOK, { limit: LIMIT } as any);
    assert.deepStrictEqual(page.items.map((i: any) => [i.id, i.balance]), whole.slice(0, LIMIT).map((r) => [r.id, r.balance]));
    const overview: any = await office.overview(BOOK);
    assert.deepStrictEqual(overview.rows.map((i: any) => [i.id, i.balance]), whole.slice(0, 200).map((r) => [r.id, r.balance]));
    page = await office.entries(BOOK, { limit: LIMIT, cursor: overview.nextCursor } as any);
    assert.deepStrictEqual(page.items.map((i: any) => [i.id, i.balance]), whole.slice(200, 200 + LIMIT).map((r) => [r.id, r.balance]));
    for (const from of [lines >> 1, Math.floor(lines * 0.7), lines - 10]) {
      const [last, ...after] = await bookSql(BOOK, from - 1, LIMIT + 1);
      const cursor = encodeCursor({ value: last.at.toISOString(), id: `${last.seq}:${after[0].balance.toFixed(2)}` }, 'at', 'desc');
      const { reads, answer } = await readsOf(() => office.entries(BOOK, { limit: LIMIT, cursor } as any), true);
      within(reads, `entries from ${from}`);
      assert.strictEqual(reads.length, 1);
      assert.deepStrictEqual(answer.items.map((i: any) => [i.id, i.balance]), after.map((r) => [r.id, r.balance]));
    }
    const at = whole[10].at.toISOString();
    for (const id of ['5', '5:', '5:1', '5:1.5', 'x:1.00', '9223372036854775808:1.00', '5:1.00;', `5:${'9'.repeat(13)}.00`]) await refusedWith(office.entries(BOOK, { limit: 5, cursor: encodeCursor({ value: at, id }, 'at', 'desc') } as any), 'INVALID_CURSOR');
    await refusedWith(office.entries(BOOK, { limit: 5, cursor: encodeCursor({ value: 'noon', id: '5:1.00' }, 'at', 'desc') } as any), 'INVALID_CURSOR');
  });
  await check('GET /office-cash/entries by cursor, a whole book: every line once, newest first, each with its balance', async () => {
    const whole = await bookSql(OTHER);
    const got: any[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await office.entries(OTHER, { limit: 100, ...(cursor ? { cursor } : {}) } as any);
      got.push(...page.items.map((i: any) => [i.id, i.balance]));
      cursor = page.nextCursor;
    } while (cursor);
    sameRows(got, whole.map((r) => [r.id, r.balance]));
  });
  await check("GET /office-cash: the overview reads its own lines and vouchers, and the day's", async () => {
    const { reads } = await readsOf(() => office.overview(BOOK), true);
    for (const r of reads) assert.ok(r.rows <= 260, describe(r));
  });

  // ------------------------------------------------------------------ the counter
  const day = (await rowAt(`SELECT (max("createdAt") AT TIME ZONE '${BUSINESS_ZONE}')::date::text AS d FROM receipts`)).d as string;
  await check('GET /counter/day: a day\'s receipts and handovers and the open work, each by its own index; a trip is read once for all', async () => {
    const perDay = Number((await rowAt(`SELECT count(*) AS n FROM receipts WHERE "companyId" = $1 AND ("createdAt" AT TIME ZONE '${BUSINESS_ZONE}')::date = $2::date`, [BOOK, day])).n);
    const held = Number((await rowAt(`SELECT count(*) AS n FROM receipts WHERE "companyId" = $1 AND "cashCustody" = 'HELD'`, [BOOK])).n);
    // A day's bounds: a generic plan takes them for a third of the book, is far dearer, and PostgreSQL keeps to custom ones
    const { reads } = await readsOf(() => counter.getDay(BOOK, day));
    for (const r of reads) {
      const takings = /"tripId" (=|IN)/.test(r.sql);
      assert.ok(r.rows <= (takings ? 4 * held + 200 : /payment_components|receiptId/.test(r.sql) ? 4 * held + 200 : /v_dispatch_orders|"customers"/.test(r.sql) ? perDay + 60 : perDay + 2 * held + 100), `${perDay} a day, ${held} held\n   ${describe(r)}`);
    }
    measured.push(`counter day: ${perDay} receipts of the day, ${held} held; the most a statement reads is ${Math.max(...reads.map((r) => r.rows)).toLocaleString('en-IN')} rows`);
    const trips = reads.filter((r) => /SELECT DISTINCT r\."tripId"/.test(r.sql));
    assert.strictEqual(trips.length, 1);
    assert.ok(trips[0].rows <= 2 * held + 10, describe(trips[0]));
  });
  await check("GET /counter/my-cash: a driver's last days and what is still held, not all they ever took", async () => {
    const { reads } = await readsOf(() => counter.getMyCash(BOOK, 'usr-1'));
    const held = Number((await rowAt(`SELECT count(*) AS n FROM receipts WHERE "companyId" = $1 AND "cashCustody" = 'HELD'`, [BOOK])).n);
    for (const r of reads) assert.ok(r.rows <= 4 * held + 2_000, describe(r));
  });

  // ------------------------------------------------------------------ open bills: the page's customers, one customer, payments
  await check(`open bills of a page of 100 customers: at most ${MAX_BILLS_IN_LIST} each are read and kept, and a customer with more is summed`, async () => {
    const ids = await idsBy(`SELECT id FROM customers WHERE "companyId" = $1 ORDER BY (id = '${BIG}') DESC, "currentOutstanding" DESC, id DESC LIMIT 100`, [BOOK]);
    const { reads, answer } = await readsOf(() => standing.loadOpenBills(ids), true);
    const own = Number((await rowAt(`SELECT COALESCE(SUM(LEAST(n, ${MAX_BILLS_IN_LIST + 1})), 0) AS n FROM (SELECT count(*) AS n FROM customer_bills WHERE "customerId" = ANY($1) AND pending > 0 GROUP BY "customerId") x`, [ids])).n);
    const all = Number((await rowAt(`SELECT count(*) AS n FROM customer_bills WHERE "customerId" = '${BIG}' AND pending > 0`)).n);
    assert.strictEqual(reads.length, 2);
    assert.ok(reads[0].rows <= own + 100, describe(reads[0]));
    assert.ok(reads[1].rows <= all + 10, describe(reads[1]));
    assert.strictEqual(answer.get(BIG).bills.length, MAX_BILLS_IN_LIST);
    assert.strictEqual(answer.get(BIG).totals.count, all);
  });
  await check('the figures of a customer with more open bills than are kept are those of all of them', async () => {
    const full = await pg.query(`SELECT id, "customerId", ref, "billDate", "dueDate", amount, pending, "orderId" FROM customer_bills WHERE "customerId" = $1 AND pending > 0`, [BIG]);
    const facts = full.rows.map((b) => ({ ...b, billDate: new Date(`${b.billDate}`.length === 10 ? `${b.billDate}T00:00:00Z` : b.billDate), dueDate: new Date(`${b.dueDate}`.length === 10 ? `${b.dueDate}T00:00:00Z` : b.dueDate), amount: new Prisma.Decimal(b.amount), pending: new Prisma.Decimal(b.pending) }));
    const { agedOpen } = await import('../src/modules/customers/credit-standing.service');
    const all = agedOpen(facts).totals;
    const capped = agedOpen((await standing.loadOpenBills([BIG])).get(BIG)).totals;
    assert.ok(all.count > MAX_BILLS_OF_ONE);
    assert.deepStrictEqual({ ...capped, overdueAmount: capped.overdueAmount.toFixed(2) }, { ...all, overdueAmount: all.overdueAmount.toFixed(2) });
    const bills = (await standing.loadOpenBills([BIG])).get(BIG)!.bills;
    assert.deepStrictEqual(bills.map((b) => b.id), await idsBy(`SELECT id FROM customer_bills WHERE "customerId" = $1 AND pending > 0 ORDER BY "billDate", id LIMIT ${MAX_BILLS_OF_ONE}`, [BIG]));
  });
  await check('a payment spread oldest first reads that customer\'s open bills once, and takes the bills it reaches; more than is owed takes them all and is refused', async () => {
    const plan = (await pg.query(`SELECT id, pending FROM customer_bills WHERE "customerId" = $1 AND pending > 0 ORDER BY "billDate", ref, id`, [BIG])).rows;
    const owed = plan.reduce((acc, b) => acc.plus(b.pending), new Prisma.Decimal(0));
    for (const n of [1, 2, 150, plan.length]) {
      const upTo = plan.slice(0, n).reduce((acc, b) => acc.plus(b.pending), new Prisma.Decimal(0));
      for (const amount of [upTo, upTo.minus('0.01')]) {
        const { reads, answer } = await readsOf(() => prisma.$transaction((tx) => (ledger as any).oldestBills(tx, BIG, amount)), true);
        assert.deepStrictEqual(answer.map((b: any) => b.id), plan.slice(0, n).map((b) => b.id));
        assert.deepStrictEqual(reads.filter((r) => r.rows > openBig + 5).map(describe), []);
      }
    }
    assert.strictEqual((await prisma.$transaction((tx) => (ledger as any).oldestBills(tx, BIG, owed.plus(1)) as Promise<any[]>)).length, plan.length);
    await assert.rejects(prisma.$transaction((tx) => ledger.allocate(tx, { customerId: BIG, amount: owed.plus('0.01') })), (e: any) => e.getResponse().error === 'OVERPAYMENT');
  });
  await check('GET /receivables: the cursor path reads its own rows only, and has no figures; a numbered page has them', async () => {
    const first: any = await receivables.getOverview(BOOK, dto(ReceivablesOverviewQueryDto, { limit: 100 }));
    const { reads, answer } = await readsOf(() => receivables.getOverview(BOOK, dto(ReceivablesOverviewQueryDto, { limit: 100, cursor: first.nextCursor })), true);
    assert.deepStrictEqual([answer.summary, answer.filtered, answer.pagination], [null, null, { limit: 100, totalItems: null }]);
    for (const r of reads) assert.ok(r.rows <= 101 * (MAX_BILLS_IN_LIST + 1) || /GROUP BY 1, 2/.test(r.sql), describe(r));
    const page = reads.filter((r) => /SELECT c\.id, .* FROM customers c/s.test(r.sql));
    assert.ok(page.length === 1 && page[0].rows <= 110, describe(page[0]));
    const receiptsRead = reads.filter((r) => /FROM receipts/.test(r.sql));
    assert.ok(receiptsRead.length === 1 && receiptsRead[0].rows <= 220, describe(receiptsRead[0]));
    const book = await readsOf(() => receivables.getOverview(BOOK, dto(ReceivablesOverviewQueryDto, {})));
    for (const r of book.reads.filter((x) => /SUM\(|COUNT\(/.test(x.sql))) measured.push(`GET /receivables, a figure of a numbered page: ${r.rows.toLocaleString('en-IN')} rows (${r.plan.slice(0, 120)})`);
    assert.strictEqual(book.answer.filtered.customers, book.answer.pagination.totalItems);
  });

  // ------------------------------------------------------------------ loops and imports
  await check('the customer export reads its batches in order, 1,000 at a time, and counts no further than a file holds', async () => {
    const { reads } = await readsOf(() => importer.exportCsv(OTHER));
    for (const r of reads) assert.ok(r.rows <= (r.count ? 50_010 : 1_040), describe(r));
  });
  await check(`an import names its codes ${MAX_BINDS.toLocaleString('en-IN')} a statement, and an opening file its customers`, async () => {
    const codes = await idsBy(`SELECT code AS id FROM customers WHERE "companyId" = $1 ORDER BY code LIMIT 2500`, [BOOK]);
    const csv = `code\n${codes.join('\n')}\n`;
    sent.length = 0;
    await importer.previewImport({ permissions: ['*'] } as any, BOOK, csv, dto(PaginationQueryDto, {}));
    await opening.previewBills(BOOK, `customer,bill_ref,bill_date,due_date,amount\n${codes.map((c, i) => `${c},OB-${i},2026-01-01,,10`).join('\n')}\n`, dto(PaginationQueryDto, {}));
    await new Promise((r) => setTimeout(r, 20));
    const most = Math.max(...sent.map((s) => s.params.filter((p) => !Array.isArray(p)).length));
    assert.ok(most <= MAX_BINDS + 5, `${most} binds`);
    assert.ok(sent.length >= 6);
  });
  await check('the outbox relay claims from the oldest unpublished event, and prunes in batches: neither reads the month behind it', async () => {
    const relay = new OutboxRelayService(prisma as any, { send: async () => undefined } as any, { get: (_k: string, d: string) => d } as any);
    await pg.query(`UPDATE outbox_events SET "publishedAt" = NULL, "nextAttemptAt" = now() + interval '1 day' WHERE seq > (SELECT max(seq) - 200 FROM outbox_events)`);
    await pg.query('ANALYZE outbox_events');
    sent.length = 0;
    await relay.runOnce();
    await new Promise((r) => setTimeout(r, 20));
    const claim = sent.find((s) => /UPDATE outbox_events/.test(s.sql))!;
    await pg.query(`UPDATE outbox_events SET "nextAttemptAt" = now() - interval '1 minute' WHERE "publishedAt" IS NULL`);
    await pg.query('BEGIN');
    const plan = (await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${claim.sql}`, claim.params as any[])).rows[0]['QUERY PLAN'][0].Plan;
    await pg.query('ROLLBACK');
    assert.ok(rowsRead(plan) <= 1_200, `${rowsRead(plan)} rows: ${shape(plan)}`);
    sent.length = 0;
    await relay.prune();
    await new Promise((r) => setTimeout(r, 20));
    const [prune] = sent.filter((s) => /DELETE FROM outbox_events/.test(s.sql));
    for (const before of [new Date('2099-01-01'), new Date('2000-01-01')]) {
      await pg.query('BEGIN');
      const pruned = (await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${prune.sql}`, [before, 1000])).rows[0]['QUERY PLAN'][0].Plan;
      await pg.query('ROLLBACK');
      assert.ok(rowsRead(pruned) <= 2_010, `before ${before.toISOString()}: ${rowsRead(pruned)} rows: ${shape(pruned)}`);
    }
  });

  // ------------------------------------------------------------------ the contract views, as other services read them
  const viewReads = async (sql: string, params: unknown[]) => {
    await pg.query(`SET ROLE ${READER}`);
    try {
      const { rows } = await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params as any[]);
      const answer = (await pg.query(sql, params as any[])).rows;
      return { read: Math.round(rowsRead(rows[0]['QUERY PLAN'][0].Plan)), ms: rows[0]['QUERY PLAN'][0]['Execution Time'] as number, plan: shape(rows[0]['QUERY PLAN'][0].Plan), answer };
    } finally {
      await pg.query('RESET ROLE');
    }
  };
  for (const view of ['v_tally_customers', 'v_tally_customer_balances']) {
    await check(`${view}: tally-sync's pages read 500 customers, from the first to the last, and walk the book`, async () => {
      const sql = `SELECT * FROM ${view} WHERE (company_id, customer_id) > ($1, $2) AND company_id <= $1 ORDER BY company_id, customer_id LIMIT 500`;
      let after = '';
      const got: string[] = [];
      for (;;) {
        const r = await viewReads(sql, [OTHER, after]);
        assert.ok(r.read <= 502, `after "${after}": ${r.read} rows: ${r.plan}`);
        got.push(...r.answer.map((x) => x.customer_id));
        if (r.answer.length < 500) break;
        after = got[got.length - 1];
      }
      assert.deepStrictEqual(got, await idsBy(`SELECT id FROM customers WHERE "companyId" = $1 ORDER BY id`, [OTHER]));
    });
  }
  for (const [view, id, extra] of [['v_tally_customers', 'customer_id', 1], ['v_tally_receipts', 'doc_id', 1], ['v_tally_credit_notes', 'doc_id', 1], ['v_tally_refunds', 'doc_id', 1], ['v_tally_petty_vouchers', 'doc_id', 1], ['v_tally_md_vouchers', 'doc_id', 1], ['v_tally_contra_vouchers', 'doc_id', 1]] as [string, string, number][]) {
    await check(`${view}: tally-sync's scan by (at, id) reads its 500 rows, at any depth, inside one import's moment too`, async () => {
      const tied = (await pg.query(`SELECT at, count(*) AS n FROM ${view} WHERE company_id = $1 AND at IS NOT NULL GROUP BY at ORDER BY 2 DESC LIMIT 1`, [BOOK])).rows[0].at as Date;
      for (const at of ['2020-01-01T00:00:00Z', tied.toISOString(), '2025-05-24T06:00:00Z', '2026-11-20T00:00:00Z']) {
        for (const after of ['', (await rowAt(`SELECT ${id} AS id FROM ${view} WHERE company_id = $1 AND at = $2 ORDER BY ${id} OFFSET 20 LIMIT 1`, [BOOK, tied]))?.id ?? 'm']) {
          const sql = `SELECT * FROM ${view} WHERE company_id = $1 AND at >= $2::timestamptz AND (at, ${id}) > ($3::timestamptz, $4::text) ORDER BY at, ${id} LIMIT 500`;
          const r = await viewReads(sql, [BOOK, '2020-01-01T00:00:00Z', at, after]);
          // A credit note's key counts its set-offs: a probe a row
          assert.ok(r.read <= 500 * extra * (view === 'v_tally_credit_notes' ? 2 : 1) + 10, `${at} ${after}: ${r.read} rows: ${r.plan}`);
        }
      }
    });
  }
  await check('v_activity_customer: the activity feed\'s pages by (at, entry_id) read their 500 entries', async () => {
    for (const at of ['2020-01-01T00:00:00Z', '2025-05-24T06:00:00Z']) {
      const r = await viewReads('SELECT * FROM v_activity_customer WHERE at >= $1::timestamptz AND (at, entry_id) > ($1::timestamptz, $2::text) ORDER BY at, entry_id LIMIT 500', [at, '']);
      assert.ok(r.read <= 1_010, `${at}: ${r.read} rows: ${r.plan}`);
    }
  });
  await check("v_customer_price_changes: inventory's pages of one item, newest first, at any depth", async () => {
    const mid = await rowAt(`SELECT id, changed_at FROM v_customer_price_changes WHERE company_id = $1 AND item_id = 'item-1' ORDER BY changed_at DESC, id DESC OFFSET 12000 LIMIT 1`, [BOOK]);
    for (const [where, params] of [['', []], [' AND (changed_at, id) < ($4::timestamptz, $5)', [mid.changed_at.toISOString(), mid.id]]] as [string, unknown[]][]) {
      const r = await viewReads(`SELECT * FROM v_customer_price_changes WHERE company_id = $1 AND item_id = $2${where} ORDER BY changed_at DESC, id DESC LIMIT $3`, [BOOK, 'item-1', 26, ...params]);
      assert.ok(r.read <= 40, `${r.read} rows: ${r.plan}`);
    }
  });
  const someIds = await idsBy(`SELECT id FROM customers WHERE "companyId" = $1 ORDER BY id OFFSET 30000 LIMIT 50`, [BOOK]);
  const VIEWS: [string, string, unknown[], number][] = [
    ['v_customer_credit_snapshot, one customer (order-sales)', 'SELECT * FROM v_customer_credit_snapshot WHERE customer_id = $1', [BIG], openBig + 10],
    ['v_customer_contact, the customers of one phone number (document-scan)', `SELECT customer_id FROM v_customer_contact WHERE company_id = $1 AND $2::text IS NOT NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 10) = $2 ORDER BY active DESC, customer_id LIMIT $3`, [BOOK, '9847050007', 50], 4],
    ['v_customer_open_bills, one customer, the oldest due (notification)', 'SELECT bill_id FROM v_customer_open_bills WHERE customer_id = $1 ORDER BY due_date, bill_ref LIMIT $2', [BIG, 50], openBig + 10],
    ['v_customer_open_bills, a book\'s overdue page (notification)', `SELECT bill_id FROM v_customer_open_bills WHERE (company_id, due_date, bill_id) > ($1, $3::date, $4) AND (company_id, due_date) < ($1, $2::date) ORDER BY company_id, due_date, bill_id LIMIT 500`, [BOOK, businessToday(), TIED_DAY, 'bl-0120000'], 510],
    ['v_customer_open_bills, one day\'s page inside an import\'s date (notification)', `SELECT bill_id FROM v_customer_open_bills WHERE (company_id, due_date, bill_id) > ($1, $2::date, $3) AND (company_id, due_date) <= ($1, $2::date) ORDER BY company_id, due_date, bill_id LIMIT 500`, [BOOK, TIED_DAY, 'bl-0120000'], 510],
    ['v_customer_open_bills, 50 customers due on a day (notification)', `SELECT c.id FROM unnest($1::text[]) AS c(id) CROSS JOIN LATERAL (SELECT json_agg(b.bill_id) AS bills FROM v_customer_open_bills b WHERE b.customer_id = c.id AND b.due_date = $2::date AND b.bill_date < b.due_date) AS d WHERE d.bills IS NOT NULL`, [[BIG, ...someIds], TIED_DAY], openBig + 900],
    ['v_customer_ledger_moves, one ordinary customer before a date (notification)', 'SELECT COALESCE(SUM(amount), 0) AS balance FROM v_customer_ledger_moves WHERE customer_id = $1 AND at < $2::timestamptz', [someIds[0], '2025-06-01T00:00:00Z'], 400],
    ['v_customer_prices, one customer and 50 items (order-sales)', 'SELECT item_id, unit_price FROM v_customer_prices WHERE company_id = $1 AND customer_id = $2 AND item_id = ANY($3::text[])', [BOOK, BIG, Array.from({ length: 50 }, (_, i) => `item-${String(i * 37).padStart(5, '0')}`)], 60],
    ['v_receipts, one order (order-sales)', 'SELECT receipt_id FROM v_receipts WHERE company_id = $1 AND order_id = $2 ORDER BY created_at, receipt_id', [BOOK, 'or-0250002'], 4],
    ['v_receipts, 50 deliveries (analytics)', `SELECT receipt_id FROM v_receipts WHERE context = 'DELIVERY' AND order_id = ANY($1::text[])`, [Array.from({ length: 50 }, (_, i) => `or-${String(300_000 + i).padStart(7, '0')}`)], 110],
    ['v_customer_bills, one number (order-sales)', 'SELECT bill_ref FROM v_customer_bills WHERE company_id = $1 AND bill_ref = $2 LIMIT 1', [BOOK, 'CW-0250002/26-27'], 4],
    ['v_customer_bills, the highest serial of a series (compliance, every mint)', 'SELECT MAX(ref_serial) AS highest FROM v_customer_bills WHERE company_id = $1 AND ref_prefix = $2 AND ref_fy = $3', [BOOK, 'CW', '26-27'], 4],
    ['v_customer_bills, one invoice (compliance)', 'SELECT bill_id FROM v_customer_bills WHERE company_id = $1 AND ((order_id IS NOT NULL AND order_id = $2) OR (bill_ref = $3 AND customer_id = $4)) ORDER BY bill_date, bill_id LIMIT 20', [BOOK, 'or-0250002', 'CW-0250002/26-27', BIG], 8],
    ['v_opening_imports, the latest 200 (inventory)', 'SELECT * FROM v_opening_imports WHERE company_id = $1 ORDER BY created_at DESC, id LIMIT $2', [BOOK, 200], 260],
    ['v_analytics_credit_notes, a sweep\'s chunk (analytics)', 'SELECT credit_note_id AS id FROM v_analytics_credit_notes WHERE issued_at IS NOT NULL AND (issued_at, credit_note_id) > ($1::timestamptz, $2::text) ORDER BY issued_at, credit_note_id LIMIT 100', ['2025-05-01T00:00:00Z', ''], 420],
    ['v_tally_credit_notes, the numbers between two (tally-sync)', 'SELECT series_no, doc_no FROM v_tally_credit_notes WHERE company_id = $1 AND fy = $2 AND series_no BETWEEN $3 AND $4 AND doc_no IS NOT NULL ORDER BY series_no LIMIT 2000', [BOOK, '26-27', 100, 200], 250],
  ];
  for (const [name, sql, params, budget] of VIEWS) {
    await check(`${name}: at most ${budget.toLocaleString('en-IN')} rows`, async () => {
      const r = await viewReads(sql, params);
      assert.ok(r.read <= budget, `${r.read} rows: ${r.plan}`);
    });
  }
  // What analytics should read in place of its sums over all time: as many rows as are open, or as the period has
  const open = async (sql: string) => Number((await rowAt(sql, [BOOK])).n);
  const waitingNotes = await open(`SELECT count(*) AS n FROM credit_notes WHERE "companyId" = $1 AND status = 'AWAITING_APPROVAL'`);
  const onAccount = await open(`SELECT count(*) AS n FROM credit_notes WHERE status = 'ISSUED' AND "onAccount" > 0 AND "companyId" = $1`);
  const waitingPetty = await open(`SELECT count(*) AS n FROM petty_vouchers WHERE "companyId" = $1 AND status = 'AWAITING_APPROVAL'`);
  const month10 = ['2025-10-01', '2025-10-31'];
  const inMonth = await open(`SELECT count(*) AS n FROM office_cash_entries WHERE "companyId" = $1 AND date >= '2025-10-01' AND date <= '2025-10-31'`);
  for (const [name, sql, params, budget] of [
    ['v_credit_notes, the waiting notes by status_key', `SELECT COUNT(*)::int AS awaiting, COALESCE(SUM(total), 0) AS awaiting_value FROM v_credit_notes WHERE company_id = $1 AND status_key = 'AWAITING_APPROVAL'`, [BOOK], waitingNotes + 10],
    ['v_credit_notes, the credit on account by status_key', `SELECT COALESCE(SUM(on_account), 0) AS on_account FROM v_credit_notes WHERE company_id = $1 AND status_key = 'ISSUED' AND on_account > 0`, [BOOK], onAccount + 10],
    ['v_analytics_petty_vouchers, the waiting ones by status_key', `SELECT COUNT(*)::int AS waiting FROM v_analytics_petty_vouchers WHERE company_id = $1 AND status_key = 'AWAITING_APPROVAL'`, [BOOK], 2 * waitingPetty + 10],
    ['v_analytics_office_cash_balance', 'SELECT balance FROM v_analytics_office_cash_balance WHERE company_id = $1', [BOOK], 2],
    ["v_analytics_office_cash_lines, a month's figures", `SELECT COALESCE(SUM(cash_in - cash_out) FILTER (WHERE kind = 'COUNTER_CLOSING'), 0) AS from_closings FROM v_analytics_office_cash_lines WHERE company_id = $1 AND date >= $2::date AND date <= $3::date`, [BOOK, ...month10], inMonth + 10],
  ] as [string, string, unknown[], number][]) {
    await check(`${name} (analytics): ${budget.toLocaleString('en-IN')} rows at most, whatever the history`, async () => {
      const r = await viewReads(sql, params);
      assert.ok(r.read <= budget, `${r.read} rows: ${r.plan}`);
    });
  }
  const OFFICE_CASH_REPORT = `
    WITH since AS (
      SELECT l.*, b.balance - COALESCE(SUM(l.cash_in - l.cash_out) OVER (ORDER BY l.at DESC, l.seq DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS balance
        FROM v_analytics_office_cash_lines l JOIN v_analytics_office_cash_balance b ON b.company_id = l.company_id
       WHERE l.company_id = $1 AND l.at >= $4::timestamptz)
    SELECT 'open' AS row_id, NULL::timestamptz AS at, NULL::bigint AS seq,
           COALESCE((SELECT s.balance FROM since s WHERE s.date < $2::date ORDER BY s.at DESC, s.seq DESC LIMIT 1),
                    (SELECT balance FROM v_analytics_office_cash_balance WHERE company_id = $1) - COALESCE((SELECT SUM(cash_in - cash_out) FROM since), 0)) AS balance
    UNION ALL
    SELECT s.entry_id, s.at, s.seq, s.balance FROM since s WHERE s.date >= $2::date AND s.date <= $3::date
    ORDER BY at NULLS FIRST, seq LIMIT 100`;
  await check("the office cash report by lines and balance: the same rows and balances as v_analytics_office_cash_entries gives, reading the lines posted since the period began", async () => {
    const entries = `
      SELECT 'open' AS row_id, NULL::timestamptz AS at, NULL::bigint AS seq, COALESCE((SELECT e.balance FROM v_analytics_office_cash_entries e WHERE e.company_id = $1 AND e.date < $2::date ORDER BY e.at DESC, e.seq DESC LIMIT 1), 0) AS balance
      UNION ALL SELECT entry_id, at, seq, balance FROM v_analytics_office_cash_entries WHERE company_id = $1 AND date >= $2::date AND date <= $3::date ORDER BY at NULLS FIRST, seq LIMIT 100`;
    // A line posted late: its date is of an earlier month
    await pg.query(`UPDATE office_cash_entries SET date = DATE '2025-09-20' WHERE id = 'oe-0440001'`);
    for (const [from, to] of [month10, ['2025-09-01', '2025-09-30'], ['2025-11-01', '2025-11-30'], ['2024-11-01', '2024-11-30']]) {
      const since = startOfBusinessDay(from).toISOString();
      const rowsOf = async (sql: string, params: unknown[]) => (await viewReads(sql, params)).answer.map((r) => ({ ...r, balance: Number(r.balance) }));
      assert.deepStrictEqual(await rowsOf(OFFICE_CASH_REPORT, [BOOK, from, to, since]), await rowsOf(entries, [BOOK, from, to]), from);
    }
    const posted = Number((await rowAt(`SELECT count(*) AS n FROM office_cash_entries WHERE "companyId" = $1 AND at >= '2025-11-01'`, [BOOK])).n);
    const r = await viewReads(OFFICE_CASH_REPORT, [BOOK, '2025-11-01', '2025-11-30', startOfBusinessDay('2025-11-01').toISOString()]);
    assert.ok(r.read <= posted + 400, `${posted} lines posted since: ${r.read} rows: ${r.plan}`);
  });

  // Read whole by nature, or over a range or a customer's history: measured
  for (const [name, sql, params] of [
    ['v_customer_ledger_moves, a tenth of the book before a date (notification)', 'SELECT COALESCE(SUM(amount), 0) AS balance FROM v_customer_ledger_moves WHERE customer_id = $1 AND at < $2::timestamptz', [BIG, '2025-06-01T00:00:00Z']],
    ['v_customer_credit_snapshot, the whole book (order-sales desk)', 'SELECT SUM(current_outstanding), SUM(overdue_amount), COUNT(*) FILTER (WHERE overdue_amount > 0) FROM v_customer_credit_snapshot WHERE company_id = $1', [BOOK]],
    ['v_receipt_components, a day by mode (order-sales desk)', 'SELECT mode, SUM(amount) FROM v_receipt_components WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz GROUP BY mode', [BOOK, `${day}T00:00:00Z`, `${addDays(day, 1)}T00:00:00Z`]],
    ['v_receipts, a month (analytics dashboard)', 'SELECT SUM(total) FROM v_receipts WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz', [BOOK, '2025-10-01T00:00:00Z', '2025-11-01T00:00:00Z']],
    ['v_analytics_open_bills, the book\'s ageing (analytics dashboard)', 'SELECT SUM(pending) FILTER (WHERE overdue_days > 0), COUNT(DISTINCT customer_id) FROM v_analytics_open_bills WHERE company_id = $1', [BOOK]],
    ['v_analytics_customers, the ageing report (analytics)', 'SELECT * FROM v_analytics_customers WHERE company_id = $1 AND (open_bills > 0 OR current_outstanding <> 0) ORDER BY overdue DESC LIMIT 50', [BOOK]],
    ['v_credit_notes, waiting and on account by status text (analytics dashboard today)', `SELECT COUNT(*) FILTER (WHERE status = 'AWAITING_APPROVAL'), SUM(on_account) FILTER (WHERE status = 'ISSUED') FROM v_credit_notes WHERE company_id = $1 AND status IN ('AWAITING_APPROVAL', 'ISSUED')`, [BOOK]],
    ['v_analytics_office_cash_entries, the balance (analytics dashboard today)', 'SELECT SUM(cash_in - cash_out) FROM v_analytics_office_cash_entries WHERE company_id = $1', [BOOK]],
    ['v_analytics_receipts, a month (analytics register)', 'SELECT * FROM v_analytics_receipts WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz ORDER BY created_at LIMIT 100', [BOOK, '2025-10-01T00:00:00Z', '2025-11-01T00:00:00Z']],
    ['v_analytics_credit_notes, a month (analytics register)', 'SELECT * FROM v_analytics_credit_notes WHERE company_id = $1 AND issued_at >= $2::timestamptz AND issued_at < $3::timestamptz ORDER BY issued_at LIMIT 100', [BOOK, '2025-10-01T00:00:00Z', '2025-11-01T00:00:00Z']],
    ['v_tally_credit_notes, the lowest number issued since a date (tally-sync)', 'SELECT MIN(series_no) FROM v_tally_credit_notes WHERE company_id = $1 AND fy = $2 AND at >= $3::timestamptz AND doc_no IS NOT NULL', [BOOK, '26-27', '2025-10-01T00:00:00Z']],
    ['v_opening_status (inventory)', 'SELECT * FROM v_opening_status WHERE company_id = $1', [BOOK]],
    ['v_customer_prices, customers with a price of their own per item (inventory)', `SELECT item_id, COUNT(*) FROM v_customer_prices WHERE company_id = $1 AND item_id = ANY($2::text[]) AND kind_key <> 'RULE' GROUP BY item_id`, [BOOK, ['item-00001', 'item-00002']]],
  ] as [string, string, unknown[]][]) {
    if (ONLY) break;
    try {
      const r = await viewReads(sql, params);
      measured.push(`${name}: ${r.read.toLocaleString('en-IN')} rows, ${r.ms.toFixed(0)} ms (${r.plan.slice(0, 160)})`);
    } catch (err: any) {
      measured.push(`${name}: ${err.message}`);
    }
  }

  // ------------------------------------------------------------------ what cannot be exact: measured
  const measure = async (label: string, run: () => Promise<unknown>, only?: RegExp) => {
    if (ONLY) return;
    const { reads } = await readsOf(run, true, only);
    const worst = reads.reduce((a, b) => (b.rows > a.rows ? b : a));
    const ms = Date.now();
    await run();
    measured.push(`${label}: worst statement ${worst.rows.toLocaleString('en-IN')} rows, ${Date.now() - ms} ms in all (${worst.plan.slice(0, 130)})`);
  };
  const cn = (over: object) => listOf('GET /receivables/credit-notes').call(BOOK, over);
  const rc = (over: object) => listOf('GET /receivables/receipts').call(BOOK, over);
  const cu = (over: object) => listOf('GET /customers').call(BOOK, over);
  const ov = (over: object) => listOf('GET /receivables').call(BOOK, over);
  const month = { from: '2025-06-01', to: '2025-06-30' };
  for (const [term, what] of [['CN-250002', 'one number'], ['CN-2500', 'some'], ['CN-', 'every note'], ['zzqq', 'nothing']]) {
    await measure(`search credit notes, ${what}`, () => cn({ search: term }));
    await measure(`search credit notes by total, ${what}`, () => cn({ search: term, sortBy: 'total' }));
  }
  await measure('credit notes of a month', () => cn(month));
  await measure('credit notes of a month, one status', () => cn({ ...month, status: ['REVERSED'] }));
  await measure('credit notes of a customer and a status', () => cn({ customerId: BIG, status: ['REJECTED'] }));
  await measure('credit notes of a customer and a kind', () => cn({ customerId: BIG, kind: ['ON_ACCOUNT'] }));
  await measure('open flags of one customer', () => cn({ flag: 'OPEN', customerId: BIG }));
  await measure('acknowledged flags of a month', () => cn({ flag: 'ACKNOWLEDGED', ...month }));
  await measure('receipts of a month', () => rc(month));
  await measure('receipts of a month, two contexts', () => rc({ ...month, context: ['COUNTER', 'DELIVERY'] }));
  await measure('receipts of a customer in a month', () => rc({ ...month, customerId: BIG }));
  for (const [term, what] of [['Trader 012345', 'one customer'], ['Trader 01', 'some'], ['Trader', 'every customer'], ['zzqq', 'nothing'], ['98470 Trader', 'two words']]) await measure(`search customers, ${what}`, () => cu({ search: term }), listOf('GET /customers').only);
  await measure('customers of a type and a channel', () => cu({ customerType: 'SUPERMARKET', channel: 'LULU' }), listOf('GET /customers').only);
  await measure('customers of an owner and a type', () => cu({ ownerId: 'own-7', customerType: 'SUPERMARKET' }), listOf('GET /customers').only);
  const page = listOf('GET /receivables').only;
  await measure('the overview of a type and a channel, its keys', () => ov({ customerType: 'SUPERMARKET', channel: 'LULU' }), page);
  await measure('the overview with a bill in an age bucket, its keys', () => ov({ bucket: ['D30_PLUS'] }), page);
  await measure('the overview with a bill not due, its keys', () => ov({ bucket: ['CURRENT'] }), page);
  await measure('the overview overdue, its keys', () => ov({ overdue: true }), page);
  await measure('the overview not overdue, by name, its keys', () => ov({ overdue: false, sortBy: 'name' }), page);
  await measure('the overview searched, its keys', () => ov({ search: 'Trader 0123' }), page);
  await measure('the overview of a type, inactive ones too, its keys', () => ov({ customerType: 'WALKIN', includeInactive: true }), page);
  await measure('the overview of an owner, inactive ones too, its keys', () => ov({ ownerId: 'own-rare', includeInactive: true }), page);
  await measure('the overview searched, the whole answer', () => ov({ search: 'Trader 0123' }));
  const bills = listOf('GET /customers/:id/ledger, the open bills');
  await measure('open bills of one customer, overdue, by due date', () => bills.call(BOOK, { overdue: true }));
  await measure('open bills of one customer, overdue, by bill date', () => bills.call(BOOK, { overdue: true, sortBy: 'billDate' }));
  await measure('open bills of one customer, of a month', () => bills.call(BOOK, month));
  await measure('open bills of one customer, searched', () => bills.call(BOOK, { search: '0250' }));
  await measure('GET /owners, a page (the figures of its owners: every customer of theirs)', () => owners.listOwners(BOOK, dto(ListOwnersQueryDto, {})));
  await measure('creditable invoices, searched', () => notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, { search: '0250002' })));

  await prisma.$disconnect();
  await orders.onModuleDestroy();
  await pg.end();
  console.log(`\nMeasured (nothing asserted):\n${measured.map((m) => `  ${m}`).join('\n')}\n`);
  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}

/** The whole volume, in place before the indexes are made; analysed, never vacuumed. */
async function load(pg: Client, database: string) {
  const init = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r\n/g, '\n');
  const indexes = init.indexOf('\n-- CreateIndex');
  await pg.query(init.slice(0, indexes));
  const tables = ['collection_owners', 'customers', 'customer_bills', 'receipts', 'payment_components', 'bill_allocations', 'credit_notes', 'credit_note_lines', 'credit_note_allocations', 'office_cash_entries', 'office_cash_books', 'customer_prices', 'customer_price_changes', 'customer_audit_logs', 'cash_handovers', 'md_cash_vouchers', 'contra_vouchers', 'petty_vouchers', 'outbox_events', 'opening_import_logs'];
  for (const t of tables) await pg.query(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
  await pg.query(`SET maintenance_work_mem = '96MB'`);
  await pg.query(`SET work_mem = '48MB'`);
  const pad = (expression: string, n: number) => `lpad((${expression})::text, ${n}, '0')`;

  await pg.query(`INSERT INTO collection_owners (id, "companyId", name, "nameKey", "tallyGroup") SELECT CASE g WHEN 21 THEN 'own-rare' ELSE 'own-' || g END, $1, 'Owner ' || g, 'owner ' || g, 'GROUP ' || g FROM generate_series(1, 21) g`, [BOOK]);
  // Customers: 10,000 of the other book, imported first, then 90,000 of this one. The first 3,000 of this book are closed accounts
  // (inactive, nothing owed, one moment), one in fourteen of the rest inactive; 20,000 one import's moment; four in five owe nothing
  await pg.query(
    `INSERT INTO customers (id, "companyId", code, name, "customerType", channel, "sisterCompany", gstin, address, area, pincode, "distanceKm", phone, "stateCode", "creditLimit", "currentOutstanding", "creditDays", active, email, "ownerId", "createdAt")
     SELECT 'cu-' || ${pad('g', 6)}, CASE WHEN g <= 10000 THEN $2 ELSE $1 END, 'C' || ${pad('(g::bigint * 611) % 100003', 6)}, CASE WHEN g % 200 = 5 THEN 'Same name' ELSE 'Trader ' || ${pad('(g::bigint * 7919) % 100003', 6)} END,
            (CASE WHEN g BETWEEN 80001 AND 80005 THEN 'WALKIN' WHEN g % 20 = 1 THEN 'SUPERMARKET' WHEN g % 10 < 3 THEN 'RETAIL' ELSE 'HORECA' END)::"CustomerType",
            (CASE WHEN g BETWEEN 85001 AND 85040 THEN 'LULU' WHEN g % 5 = 0 THEN 'RETAIL' ELSE 'INSTITUTIONAL' END)::"CustomerChannel", CASE g WHEN 99999 THEN $2 END, 'G' || ${pad('g', 14)}, 'Road', 'Area ' || (g % 50), '695001', 1, '9847' || ${pad('g', 6)}, '32',
            CASE WHEN g % 3 = 0 THEN 50000 ELSE 0 END,
            CASE WHEN g BETWEEN 10001 AND 13000 THEN 0 WHEN g % 10 = 1 THEN ((g * 7) % 200) * 250 WHEN g % 10 = 2 THEN 250 WHEN g % 100 = 3 THEN -100 ELSE 0 END, 15,
            NOT (g BETWEEN 10001 AND 13000 OR g % 14 = 0), CASE WHEN g % 3 = 0 THEN 'c@x.in' END,
            CASE WHEN g <= 10000 OR g = 99999 THEN NULL WHEN g IN (30001, 60011, 90021) THEN 'own-rare' WHEN g % 10 < 3 THEN NULL ELSE 'own-' || (1 + g % 20) END,
            CASE WHEN g BETWEEN 10001 AND 13000 THEN ${T0} - interval '20 days' WHEN g BETWEEN 40001 AND 60000 THEN ${T0} + interval '100 days' ELSE ${T0} + g * interval '5 minutes' END
       FROM generate_series(1, ${CUSTOMERS}) g`,
    [BOOK, OTHER],
  );
  // The document's number, its key (ids in time order, as the rows lie), company, customer, moment (a quarter of them midnight, and one
  // imported block), business date and amount, for every table
  await pg.query(
    `CREATE UNLOGGED TABLE gen AS
     SELECT g, ${pad('g', 7)} AS k, CASE WHEN g % 5 = 0 THEN $2 ELSE $1 END AS c,
            CASE WHEN g % 5 = 0 THEN 'cu-' || ${pad('1 + (g::bigint * 31) % 10000', 6)} WHEN g % 10 = 3 THEN '${BIG}' WHEN g IN (41, 81, 121) THEN '${RARE}' ELSE 'cu-' || ${pad('14001 + (g::bigint * 7919) % 30011', 6)} END AS s,
            CASE WHEN g BETWEEN ${TIED_FROM} AND ${TIED_FROM + 2000} THEN ${T0} + interval '72 days' WHEN g % 4 = 0 THEN date_trunc('day', ${T0} + g * interval '63 seconds') ELSE ${T0} + g * interval '63 seconds' END AS t,
            CASE WHEN g BETWEEN ${TIED_FROM} AND ${TIED_TO} THEN DATE '${TIED_DAY}' ELSE (${T0} + g * interval '63 seconds')::date END AS d, 100 + (g % 2000) * 10 AS amount
       FROM generate_series(1, ${N}) g`,
    [BOOK, OTHER],
  );
  await pg.query('ANALYZE gen');

  await pg.query(`
    INSERT INTO customer_bills (id, "companyId", "customerId", ref, opening, "billDate", "billedAt", "dueDate", amount, pending, "orderId", "createdAt")
    SELECT 'bl-' || k, c, s, CASE WHEN g <= ${OPENING} THEN 'OB-' || k ELSE 'CW-' || k || '/26-27' END, g <= ${OPENING}, CASE WHEN g <= ${OPENING} THEN DATE '2024-11-01' ELSE d END, CASE WHEN g > ${OPENING} THEN t END,
           CASE WHEN g <= ${OPENING} THEN DATE '2024-11-30' WHEN g BETWEEN ${TIED_FROM} AND ${TIED_TO} THEN DATE '${TIED_DAY}' ELSE d + (30 + g % 3) END, amount,
           CASE WHEN g > ${N} - 30000 THEN amount WHEN g <= ${OPENING} AND g % 20 = 0 THEN amount WHEN g BETWEEN ${TIED_FROM} AND ${TIED_TO} AND g % 7 = 0 THEN amount WHEN g % 701 = 0 THEN amount / 2 ELSE 0 END,
           CASE WHEN g > ${OPENING} THEN 'or-' || k END, t
      FROM gen ORDER BY g`);
  // Collections are the oldest receipts; the walk-in customer has two fifths of the counter's, and three collections
  await pg.query(`
    INSERT INTO receipts (id, "companyId", "receiptNo", "orderId", "tripId", "customerId", total, "cashAmount", context, "cashCustody", "createdBy", "createdAt")
    SELECT 'rc-' || k, c, 'RCT-' || k || '/26-27', CASE WHEN x <> 'COLLECTION' THEN 'or-' || k END, CASE WHEN x = 'DELIVERY' THEN 'tr-' || (g / 60) END,
           CASE WHEN c = $1 AND (x = 'COUNTER' AND g % 5 IN (1, 2) OR g IN (101, 201, 301)) THEN '${WALKIN}' ELSE s END, amount, CASE WHEN g % 4 = 0 THEN 0 ELSE amount END, x,
           CASE WHEN x = 'DELIVERY' AND g > ${N} - 1500 AND g % 4 <> 0 THEN 'HELD' WHEN x = 'DELIVERY' AND g % 4 <> 0 THEN 'HANDED_OVER' ELSE 'DESK' END, 'usr-' || (g % 20), t
      FROM (SELECT *, CASE WHEN g <= 50000 THEN 'COLLECTION' WHEN g % 3 = 0 THEN 'DELIVERY' ELSE 'COUNTER' END AS x FROM gen) y ORDER BY g`, [BOOK]);
  await pg.query(`INSERT INTO payment_components (id, "receiptId", mode, amount) SELECT 'pc-' || k, 'rc-' || k, (CASE WHEN g % 4 = 0 THEN 'UPI' ELSE 'CASH' END)::"TenderMode", amount FROM gen WHERE g > ${N} - 100000 ORDER BY g`);
  await pg.query(`INSERT INTO bill_allocations (id, "receiptId", "billId", ref, amount) SELECT 'ba-' || k, 'rc-' || k, 'bl-' || k, 'CW-' || k, 1 FROM gen WHERE g <= 50000 ORDER BY g`);
  // Waiting notes are the newest, on-account ones the oldest; one in a hundred is a flag, the older ones acknowledged
  await pg.query(`
    INSERT INTO credit_notes (id, "companyId", "cnNo", kind, status, "customerId", "orderId", "orderNo", "invoiceNo", reason, "isInterState", subtotal, "cgstAmount", "sgstAmount", "igstAmount", total, "onAccount", "refundCash", "cashRefunded", "approvalReasons", "hasGoods",
                              "inspectedAt", "notReceivedQty", "flagAckAt", "sourceRequestId", "createdBy", "createdAt", "issuedAt", "reversedAt")
    SELECT 'cn-' || k, c, CASE WHEN st IN ('ISSUED', 'REVERSED') THEN c || '/CN-' || g || '/26-27' END, x::"CreditNoteKind", st::"CreditNoteStatus", s, CASE WHEN x <> 'ON_ACCOUNT' THEN 'or-' || k END, 'ORD-' || k, CASE WHEN x <> 'ON_ACCOUNT' THEN 'CW-' || k || '/26-27' END, 'OTHER', FALSE,
           amount, 0, 0, 0, amount, CASE WHEN st = 'ISSUED' AND g % 5000 = 3 THEN 50 ELSE 0 END, g % 97 = 1, CASE WHEN g % 97 = 1 THEN amount ELSE 0 END, '[]', x = 'GOODS_RETURN',
           CASE WHEN x = 'GOODS_RETURN' AND st IN ('ISSUED', 'REVERSED') THEN t + interval '2 hours' END, CASE WHEN flagged THEN 1 ELSE 0 END, CASE WHEN flagged AND g <= 300000 AND g % 400 <> 7 THEN t + interval '1 day' END,
           'key-' || g, 'usr', t, CASE WHEN st IN ('ISSUED', 'REVERSED') THEN t + interval '1 hour' END, CASE WHEN st = 'REVERSED' THEN t + interval '2 days' END
      FROM (SELECT *, x = 'GOODS_RETURN' AND st IN ('ISSUED', 'REVERSED') AND g % 100 = 7 AS flagged
              FROM (SELECT *, CASE WHEN g <= 1500 AND g % 3 = 0 THEN 'ON_ACCOUNT' WHEN g % 10 < 3 THEN 'PRICE_CORRECTION' ELSE 'GOODS_RETURN' END AS x,
                              CASE WHEN g > ${N} - 3000 THEN 'AWAITING_APPROVAL' WHEN g % 50 = 9 THEN 'REJECTED' WHEN g % 50 = 3 OR g % 97 = 1 THEN 'REVERSED' ELSE 'ISSUED' END AS st FROM gen) a) b ORDER BY g`);
  await pg.query(`INSERT INTO credit_note_lines (id, "creditNoteId", "lineNo", "itemId", sku, "itemName", uom, qty, "gstRate", "taxableAmount", "cgstAmount", "sgstAmount", "igstAmount", "lineTotal") SELECT 'cl-' || k, 'cn-' || k, 1, 'item-1', 's', 'Item', 'Nos', 1, 5, amount, 0, 0, 0, amount FROM gen ORDER BY g`);
  await pg.query(`INSERT INTO office_cash_entries (id, "companyId", at, date, kind, ref, "cashIn", "cashOut", narration, "actorId") SELECT 'oe-' || k, c, t, (t AT TIME ZONE 'UTC')::date, (CASE WHEN g % 2 = 0 THEN 'COUNTER_CLOSING' ELSE 'PETTY_CASH' END)::"OfficeCashKind", 'R' || g, CASE WHEN g % 2 = 0 THEN 100 + g % 50 ELSE 0 END, CASE WHEN g % 2 = 1 THEN 40.25 ELSE 0 END, 'x', 'usr' FROM gen ORDER BY g`);
  await pg.query(`INSERT INTO office_cash_books ("companyId", balance) SELECT "companyId", SUM("cashIn" - "cashOut") FROM office_cash_entries GROUP BY 1`);
  // Prices: 20,000 of one customer, a quarter of them one import's moment; changes: 30,000 of one item
  await pg.query(`INSERT INTO customer_prices (id, "companyId", "customerId", "itemId", "unitPrice", source, "effectiveFrom", "updatedAt") SELECT 'cp-' || ${pad('g', 6)}, $1, CASE WHEN g <= 20000 THEN '${BIG}' ELSE 'cu-' || ${pad('14001 + (g / 20000) * 5000 + g % 5000', 6)} END, 'item-' || ${pad('g % 20000', 5)}, 10, 'SEED', DATE '2025-01-01', CASE WHEN g % 4 = 0 THEN ${T0} ELSE ${T0} + g * interval '1 minute' END FROM generate_series(1, 60000) g`, [BOOK]);
  await pg.query(`INSERT INTO customer_price_changes (id, "companyId", "customerId", "customerName", "itemId", "newPrice", "effectiveFrom", reason, source, "changedBy", "changedAt") SELECT 'ch-' || ${pad('g', 6)}, $1, 'cu-014001', 'T', CASE WHEN g % 3 = 0 THEN 'item-1' ELSE 'item-' || (g % 5000) END, 10, DATE '2025-01-01', 'x', 'MANUAL', 'usr', ${T0} + (g / 50) * interval '1 hour' FROM generate_series(1, 90000) g`, [BOOK]);
  await pg.query(`INSERT INTO customer_audit_logs (id, "companyId", action, "customerId", detail, "actorId", "actorRole", "createdAt") SELECT 'al-' || k, c, 'COLLECTION', s, 'x', 'usr', 'R', t FROM gen WHERE g <= 200000 ORDER BY g`);
  await pg.query(`INSERT INTO cash_handovers (id, "companyId", "sourceType", "tripId", "tripNumber", "driverId", "collectorId", expected, amount, "receivedBy", "receivedAt", "billingAmount", "billingAt") SELECT 'ch-' || g, $1, 'DRIVER_TRIP', 'tr-' || g, 'TRP-' || g, 'usr-1', CASE WHEN g % 10 = 0 THEN 'usr-2' END, 10, 10, 'usr', ${T0} + g * interval '63 minutes', CASE WHEN g <= 7950 THEN 10 END, CASE WHEN g <= 7950 THEN ${T0} + g * interval '63 minutes' END FROM generate_series(1, 8000) g`, [BOOK]);
  for (const [table, columns, values] of [
    ['md_cash_vouchers', '"debitLedger", "creditLedger"', `'a', 'b'`],
    ['contra_vouchers', 'type', `'DEPOSIT'::"ContraType"`],
    ['petty_vouchers', '"headId", "paidTo", status, "paidAt"', `'head-1', 'x', (CASE WHEN g > 59900 THEN 'AWAITING_APPROVAL' ELSE 'PAID' END)::"PettyVoucherStatus", CASE WHEN g <= 59900 THEN ${T0} + (g / 20) * interval '1 hour' END`],
  ]) {
    if (table === 'petty_vouchers') await pg.query(`INSERT INTO expense_heads (id, "companyId", name) VALUES ('head-1', $1, 'Loading')`, [BOOK]);
    await pg.query(`INSERT INTO ${table} (id, "companyId", "voucherNo", amount, "sourceRequestId", "createdBy", "createdAt", ${columns}) SELECT 'v-' || ${pad('g', 6)}, $1, 'V-' || g, 10, 'k-' || g, 'usr', ${T0} + (g / 20) * interval '1 hour', ${values} FROM generate_series(1, 60000) g`, [BOOK]);
  }
  await pg.query(`INSERT INTO opening_import_logs (id, "companyId", kind, "rowCount", total, "createdBy", "createdAt") SELECT 'ol-' || g, $1, 'CUSTOMER_BILLS', 1, 1, 'usr', ${T0} + (g / 10) * interval '1 hour' FROM generate_series(1, 5000) g`, [BOOK]);
  await pg.query(`INSERT INTO outbox_events (id, topic, key, value, attempts, "nextAttemptAt", "publishedAt", "createdAt") SELECT 'ev-' || ${pad('g', 6)}, 't', 'k-' || (g / 3), '{}', 1, now(), now() - interval '29 days' + g * interval '10 seconds', now() FROM generate_series(1, 200000) g`);

  // order-sales' views, as a stand-in: the same columns over a table with such indexes as it has. One order in ten is on the road or
  // cancelled, the newest 20,000 have no invoice yet, and five have an invoice and no date
  await pg.query(`
    CREATE TABLE sales_orders_stand_in AS
    SELECT 'or-' || k AS id, 'ORD-' || k AS no, CASE WHEN g <= ${N} - 20000 THEN 'CW-' || k || '/26-27' END AS invoice_no, CASE WHEN g <= ${N} - 20000 AND g NOT IN (7, 17, 27, 37, 47) THEN t END AS invoiced_at, c, s,
           CASE WHEN g % 10 = 4 THEN 'OUT_FOR_DELIVERY' WHEN g % 100 = 8 THEN 'CANCELLED' WHEN g % 3 = 0 THEN 'DELIVERED' ELSE 'COMPLETED_COUNTER' END AS status, amount, CASE WHEN g % 211 = 3 THEN 0 ELSE amount END AS received
      FROM gen ORDER BY g`);
  await pg.query('ALTER TABLE sales_orders_stand_in SET (autovacuum_enabled = false)');
  await pg.query('CREATE UNIQUE INDEX ON sales_orders_stand_in (id)');
  await pg.query('CREATE INDEX ON sales_orders_stand_in (c, invoiced_at DESC NULLS LAST, id DESC)');
  await pg.query('CREATE INDEX ON sales_orders_stand_in (c, s, invoiced_at DESC)');
  await pg.query(`CREATE VIEW v_creditable_invoices AS SELECT c AS company_id, id AS order_id, no AS order_no, invoice_no, invoiced_at, s AS customer_id, 'Customer' AS customer_name, status, status IN ('DELIVERED', 'COMPLETED_COUNTER') AS creditable, NULL::text AS place_of_supply, FALSE AS is_inter_state, amount::numeric AS subtotal, 0::numeric AS discount_amount, amount::numeric AS grand_total, amount::numeric AS credit_amount FROM sales_orders_stand_in WHERE invoice_no IS NOT NULL AND status <> 'CANCELLED'`);
  await pg.query(`CREATE VIEW v_creditable_invoice_lines AS SELECT v.*, 'ln-' || order_id AS line_id, 'item-1'::text AS item_id, 's'::text AS sku, 'Item'::text AS item_name, 'Nos'::text AS uom, NULL::text AS hsn_code, NULL::text AS godown_id, NULL::text AS batch_id, 1::numeric AS qty, 1::numeric AS unit_price, 5::numeric AS gst_rate, 1::numeric AS taxable_amount FROM v_creditable_invoices v`);
  await pg.query(`CREATE VIEW v_customer_invoices AS SELECT c AS company_id, s AS customer_id, id AS order_id, no AS order_no, invoice_no, invoiced_at, amount::numeric AS grand_total, received::numeric AS amount_received, 0::numeric AS credit_amount, TRUE AS delivery_required, status FROM sales_orders_stand_in WHERE invoice_no IS NOT NULL AND invoiced_at IS NOT NULL AND status <> 'CANCELLED'`);
  await pg.query(`CREATE VIEW v_dispatch_orders AS SELECT id AS order_id, no AS order_no, invoice_no, c AS company_id, s AS customer_id, amount::numeric AS grand_total FROM sales_orders_stand_in`);

  // One statement each: no transaction, so what is loaded stays if an index fails
  for (const statement of init.slice(indexes).split(/;\s*\n/).filter((s) => s.replace(/^\s*--.*$/gm, '').trim())) await pg.query(statement);
  await pg.query(readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').split('choice_customer_db').join(database));
  // What scripts/set-business-zone.js does
  await pg.query(`CREATE OR REPLACE FUNCTION business_time_zone() RETURNS text LANGUAGE sql STABLE AS $fn$ SELECT '${BUSINESS_ZONE}'::text $fn$`);
  await pg.query('DROP TABLE gen');
  await pg.query('ANALYZE');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
