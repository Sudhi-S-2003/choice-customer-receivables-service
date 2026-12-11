/**
 * The index plans of this service's reads, and the database behaviour the old volume suites held, on a few rows of a real
 * PostgreSQL (the 0.2.0 clean-up, owner 1 Dec 2026: the fixed-size volume and paging suites are gone, "keep the proof small").
 * It replaces test/credit-note-sweep-volume.ts, test/master-data-db.ts and test/paging-volume.ts.
 *
 * About ten rows a table, analysed. Each statement is captured as the service really sends it (Prisma's query events while the
 * real service runs, or the src SQL builder); a read another service sends is copied from that service's src and says so. It is
 * EXPLAINed (FORMAT JSON) inside a transaction that is rolled back, with SET LOCAL enable_seqscan = off, and the plan must name
 * the index meant for it, with an Index Cond on it (a cast on the column, a column order or a missing tie-breaker loses it), no
 * Seq Scan, and no Sort where the index gives the order. Where a page's read was bounded to about a page, bitmap scans are off
 * too, so the order must come from the index.
 *
 * At ten rows every index that holds the company costs about the same, so the planner's choice between them is noise: inside
 * that rolled-back transaction a list's table keeps only the index meant for the statement (its other indexes, the primary key
 * too, are dropped). A statement that cannot use that index still fails: what this does not prove is which index the planner
 * picks at real size. A view read keeps the primary keys of its tables (a view may depend on one).
 *
 * Then what the old suites held that is not about size, on these few rows: the pages are the table's rows in order, with
 * nextCursor and totals, walks by cursor give every row once, the 400s, the keyset sweep neither repeats nor skips a row, the
 * notification and tally pages walk a book, the reader role reads the views and no table, and the collection owner, sister
 * mark, channel and CSV rules with their races (8 at once, as before).
 *
 * Left out, as they are about size only: the time and rows-read budgets and the "measured" figures, the table states (never
 * vacuumed, updated, vacuumed), the total capped at COUNT_CAP, the cap of MAX_BILLS_OF_ONE open bills on the ledger's first page, the MAX_BINDS chunks of an
 * import, the export's batches of 1,000, and the ANALYZE after a customer CSV of ANALYZE_FROM_ROWS (1,000) rows.
 *
 * Throwaway databases only: it refuses port 5432 and a database whose name does not say scratch, throwaway, tmp, temp or test.
 * The migration and the contract views must be applied first (run-db-suite.sh does), and the URL's user must be able to SET ROLE
 * to the reader role:
 *
 *   INDEX_PLANS_TEST_DATABASE_URL=<url> npm run test:index-plans-db     (DATABASE_URL when that is not set)
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { CustomerChannel, CustomerType, Prisma, PrismaClient } from '@prisma/client';
import { COMPANIES, RECEIPT_CONTEXT, UNASSIGNED_OWNER } from '../src/common/constants/business.constants';
import { COUNT_CAP, MAX_SKIP } from '../src/common/dto/bounded-list';
import { encodeCursor } from '../src/common/dto/cursor';
import { PaginationQueryDto } from '../src/common/dto/pagination.dto';
import { BUSINESS_ZONE, startOfBusinessDay } from '../src/common/utils/date.util';
import { nameKeyOf } from '../src/common/utils/name-key.util';
import { parseCsv, toCsv } from '../src/common/utils/csv.util';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { OutboxRelayService } from '../src/infrastructure/messaging/outbox-relay.service';
import { TallyNumbersService } from '../src/modules/tally-outcomes/tally-numbers.service';
import { catchUpScanSql } from '../src/modules/tally-outcomes/tally-number-catch-up';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { CounterService } from '../src/modules/counter/counter.service';
import { CreditNotesService } from '../src/modules/credit-notes/credit-notes.service';
import { CreditableInvoicesQueryDto, ListCreditNotesQueryDto } from '../src/modules/credit-notes/dto/credit-note.dto';
import { agedOpen, CreditStandingService } from '../src/modules/customers/credit-standing.service';
import { CustomerImportService } from '../src/modules/customers/customer-import.service';
import { CustomerGroupsService } from '../src/modules/customers/customer-groups.service';
import { CustomerGroupFromFiltersDto, ListCustomerGroupMembersQueryDto, ListCustomerGroupsQueryDto } from '../src/modules/customers/dto/customer-group.dto';
import { CUSTOMER_CSV_COLUMNS } from '../src/modules/customers/customer-master.rules';
import { CustomerPricesService } from '../src/modules/customers/customer-prices.service';
import { CustomersService } from '../src/modules/customers/customers.service';
import { CustomerHistoryQueryDto, CustomerLedgerQueryDto, CustomerOpenBillsQueryDto, SearchCustomersQueryDto } from '../src/modules/customers/dto/customer.dto';
import { CustomerHistoryService } from '../src/modules/customers/customer-history.service';
import { ListCustomerPricesQueryDto } from '../src/modules/customers/dto/customer-price.dto';
import { OwnersService } from '../src/modules/customers/owners.service';
import { OfficeCashService } from '../src/modules/office-cash/office-cash.service';
import { TallyReceiptService } from '../src/modules/receivables/tally-receipt.service';
import { ListReceiptsQueryDto, ReceivablesOverviewQueryDto } from '../src/modules/receivables/dto/receivables.dto';
import { ReceiptLedgerService } from '../src/modules/receivables/receipt-ledger.service';
import { ReceivablesService } from '../src/modules/receivables/receivables.service';
import { seedId } from '../prisma/seed-ids';
import { financialYearOf } from '../src/common/utils/financial-year.util';
import { COUNT_CAP as METRICS_COUNT_CAP, DB_GAUGES, gaugeStatement } from '../src/modules/health/metric-gauges';

// Who numbers each series (0.2.0 step 4-3): the ERP, so receipts, credit notes and office cash vouchers are minted as before
const ERP_NUMBERING: any = { numberedBy: async () => 'ERP' };

Logger.overrideLogger(false);

/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:${name}`);

const url = process.env.INDEX_PLANS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;
const READER = 'choice_customer_reader';
const [BOOK, OTHER] = COMPANIES;
const LIMIT = 3; // A small page, so ten rows make several
const T0 = Date.parse('2026-06-01T00:00:00Z');
/** An instant `m` minutes after T0. */
const at = (m: number) => new Date(T0 + m * 60_000);
const day = (d: string) => new Date(`${d}T00:00:00Z`);
const NIL = '00000000-0000-0000-0000-000000000000';

// ------------------------------------------------------------------ the checks
const results: [string, boolean][] = [];
let indexChecks = 0;
async function check(name: string, run: () => Promise<unknown>, kind: 'index' | 'behaviour' = 'behaviour') {
  if (kind === 'index') indexChecks += 1;
  let error = '';
  try {
    await run();
  } catch (err: any) {
    error = String(err?.stack && !(err instanceof assert.AssertionError) ? err.stack : (err?.message ?? err)).slice(0, 4_000);
  }
  results.push([name, !error]);
  console.log(error ? `FAIL  ${name}\n      ${error.replace(/\n/g, '\n      ')}` : `PASS  ${name}`);
}
const indexCheck = (name: string, run: () => Promise<unknown>) => check(`index: ${name}`, run, 'index');

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Scan Direction'?: string;
  Filter?: string;
  Plans?: PlanNode[];
}
const nodesOf = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
const describe = (plan: PlanNode, depth = 0): string =>
  [
    `${'  '.repeat(depth)}${plan['Node Type']}${plan['Index Name'] ? ` using ${plan['Index Name']}` : ''}${plan['Relation Name'] ? ` on ${plan['Relation Name']}` : ''}${plan['Index Cond'] ? ` [cond ${plan['Index Cond']}]` : ''}${plan.Filter ? ` [filter ${plan.Filter}]` : ''}`,
    ...(plan.Plans ?? []).map((p) => describe(p, depth + 1)),
  ].join('\n');

interface Expect {
  /** Every one of these indexes is read, each with an Index Cond (unless cond is false). */
  index: string | string[];
  /** 'none' (the default): no sort at all; 'incremental': an Incremental Sort behind a unique key is allowed; 'any': a sort is fine. */
  sort?: 'none' | 'incremental' | 'any';
  cond?: boolean;
  /** Relations a Seq Scan is allowed on, each for a reason given where it is set. */
  seqOk?: string[];
}
function assertPlan(plan: PlanNode, e: Expect, label = '') {
  const nodes = nodesOf(plan);
  const text = `${label ? `${label}\n` : ''}${describe(plan)}`;
  for (const index of [e.index].flat()) {
    const hit = nodes.filter((n) => n['Index Name'] === index);
    assert.ok(hit.length > 0, `the plan does not read ${index}:\n${text}`);
    if (e.cond !== false) assert.ok(hit.some((n) => !!n['Index Cond']), `${index} is read with no Index Cond (the statement does not fit it):\n${text}`);
  }
  assert.ok(!nodes.some((n) => n['Node Type'] === 'Seq Scan' && !(e.seqOk ?? []).includes(n['Relation Name'] ?? '')), `a Seq Scan:\n${text}`);
  const sort = e.sort ?? 'none';
  if (sort === 'none') assert.ok(!nodes.some((n) => /Sort/.test(n['Node Type'])), `a sort, where the index gives the order:\n${text}`);
  if (sort === 'incremental') assert.ok(!nodes.some((n) => n['Node Type'] === 'Sort'), `a full sort, where the index gives the order:\n${text}`);
}

async function main() {
  if (!url) {
    console.error('Set INDEX_PLANS_TEST_DATABASE_URL (or DATABASE_URL) to a throwaway PostgreSQL database.');
    process.exit(2);
  }
  const target = new URL(url);
  const database = target.pathname.replace(/^\//, '');
  if ((target.port || '5432') === '5432' || !THROWAWAY.test(database)) {
    console.error(`Refused: "${database}" on port ${target.port || '5432'} does not look like a throwaway database (never port 5432; name it with scratch, throwaway, tmp, temp or test).`);
    process.exit(2);
  }
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const { rows: ready } = await pg.query(`SELECT to_regclass('public.customers') AS t, to_regclass('public.v_customer_contact') AS v, (SELECT count(*)::int FROM customers) AS n`);
  if (!ready[0].t || !ready[0].v) throw new Error('Apply the migration and the contract views first (run-db-suite.sh does).');
  if (ready[0].n > 0) throw new Error('This database already has customers: give the test an empty throwaway database.');
  // What scripts/set-business-zone.js does (run-db-suite.sh runs it; again here, harmless)
  await pg.query(`CREATE OR REPLACE FUNCTION business_time_zone() RETURNS text LANGUAGE sql STABLE AS $fn$ SELECT '${BUSINESS_ZONE}'::text $fn$`);

  // ------------------------------------------------------------------ plans
  const literal = (p: unknown): string =>
    p === null || p === undefined ? 'NULL' : Array.isArray(p) ? pg.escapeLiteral(`{${p.map((x) => JSON.stringify(x)).join(',')}}`) : typeof p === 'number' || typeof p === 'boolean' ? String(p) : pg.escapeLiteral(String(p));
  const { rows: allIndexes } = await pg.query(`SELECT t.relname AS tbl, i.relname AS name FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace s ON s.oid = t.relnamespace WHERE s.nspname = 'public'`);
  const indexTable = new Map<string, string>(allIndexes.map((r) => [r.name as string, r.tbl as string]));
  /** Inside the plan's transaction: the table keeps only `keep` (each must exist on it). */
  const keepOnly = async (table: string, keep: string[]) => {
    for (const k of keep) assert.strictEqual(indexTable.get(k), table, `no index ${k} on ${table}`);
    const { rows } = await pg.query(
      `SELECT i.relname AS name, c.conname AS con FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace s ON s.oid = t.relnamespace
         LEFT JOIN pg_constraint c ON c.conindid = x.indexrelid AND c.conrelid = t.oid AND c.contype IN ('p', 'u', 'x') WHERE s.nspname = 'public' AND t.relname = $1`,
      [table],
    );
    for (const r of rows) if (!keep.includes(r.name)) await pg.query(r.con ? `ALTER TABLE "${table}" DROP CONSTRAINT "${r.con}" CASCADE` : `DROP INDEX "${r.name}" CASCADE`);
  };
  interface PlanOpts {
    /** Per table, the indexes it keeps for this plan (the others are dropped inside the rolled-back transaction). */
    keep?: Record<string, string[]>;
    role?: string;
    /** false: no bitmap scans, so the order must come from an index scan. */
    bitmap?: boolean;
    generic?: boolean;
    settings?: string[];
  }
  const planOf = async (sql: string, params: unknown[], o: PlanOpts = {}): Promise<PlanNode> => {
    await pg.query('BEGIN');
    try {
      await pg.query('SET LOCAL enable_seqscan = off');
      if (o.bitmap === false) await pg.query('SET LOCAL enable_bitmapscan = off');
      for (const s of o.settings ?? []) await pg.query(`SET LOCAL ${s}`);
      for (const [table, keep] of Object.entries(o.keep ?? {})) await keepOnly(table, keep);
      if (o.role) await pg.query(`SET LOCAL ROLE ${o.role}`);
      if (!o.generic) return (await pg.query(`EXPLAIN (FORMAT JSON) ${sql}`, params as any[])).rows[0]['QUERY PLAN'][0].Plan;
      await pg.query('SET LOCAL plan_cache_mode = force_generic_plan');
      await pg.query(`PREPARE plan_check AS ${sql}`);
      return (await pg.query(`EXPLAIN (FORMAT JSON) EXECUTE plan_check${params.length ? `(${params.map(literal).join(', ')})` : ''}`)).rows[0]['QUERY PLAN'][0].Plan;
    } finally {
      await pg.query('ROLLBACK');
      if (o.generic) await pg.query('DEALLOCATE ALL');
    }
  };
  /** A statement's plan, custom and (with generic) generic, each meeting the expectation. */
  const expectPlan = async (sql: string, params: unknown[], e: Expect, o: PlanOpts = {}, generic = false) => {
    assertPlan(await planOf(sql, params, o), e, sql.replace(/\s+/g, ' ').slice(0, 600));
    if (generic) assertPlan(await planOf(sql, params, { ...o, generic: true }), e, `generic plan: ${sql.replace(/\s+/g, ' ').slice(0, 600)}`);
  };
  /** The table of an index, keeping that index only. */
  const only = (...indexes: string[]): Record<string, string[]> => {
    const keep: Record<string, string[]> = {};
    for (const i of indexes) (keep[indexTable.get(i) ?? `(no table for ${i})`] ??= []).push(i);
    return keep;
  };
  /** A view read: the table keeps its primary key and the index meant. */
  const viewKeep = (table: string, ...indexes: string[]): Record<string, string[]> => ({ [table]: [`${table}_pkey`, ...indexes] });

  // ------------------------------------------------------------------ the services, on a client whose statements are captured
  interface Statement {
    sql: string;
    params: unknown[];
  }
  const sent: Statement[] = [];
  const prisma = new PrismaClient({ datasources: { db: { url: `${url}${url.includes('?') ? '&' : '?'}connection_limit=20` } }, log: [{ emit: 'event', level: 'query' }] });
  // A jsonb parameter is logged as the JSON itself: sent again, it is its text
  const asSent = (p: unknown) => (p && typeof p === 'object' && (!Array.isArray(p) || p.some((x) => typeof x === 'object')) ? JSON.stringify(p) : p);
  (prisma as any).$on('query', (e: any) => {
    if (/^\s*(SELECT|WITH|UPDATE|DELETE)/i.test(e.query)) sent.push({ sql: e.query, params: JSON.parse(e.params).map(asSent) });
  });
  const rules = { warnPct: 80, overdueGraceDays: 30, changeFloat: new Prisma.Decimal(4000), creditNoteLimit: new Prisma.Decimal(5000), pettyCashLimit: new Prisma.Decimal(2000), officeCashLedger: 'CASH', mdCashLedger: 'MD', companyStateCode: '32' };
  const none: any = {};
  const settings: any = { getSettings: async () => rules, creditRulesForDisplay: async () => rules, creditNoteDocuments: async () => new Map(), creditNoteDocument: async () => null };
  const staff: any = { namesOf: async (ids: string[]) => new Map((ids ?? []).filter(Boolean).map((id) => [id, `Staff ${id}`])) };
  const inventory: any = {
    findCatalogItems: async (ids: string[]) => new Map((ids ?? []).map((id) => [id, { id, name: `Item ${id}`, mrp: new Prisma.Decimal(0), brandId: null, categoryId: null, dormant: false }])),
    itemPrices: async () => new Map(),
    taxa: async () => new Map(),
    priceLevels: async () => new Map(),
  };
  const logistics: any = {
    tripsOf: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, { id, companyId: BOOK, tripNumber: id, status: 'TRIP_CLOSED', routeName: 'R', vehicleReg: 'V', driverId: tid('usr-1'), collectorId: null, closedAt: null }])),
    countCollectorTrips: async () => ({ count: 0, capped: false }),
  };
  const procurement: any = { counterPayments: async () => [] };
  const orders = new OrderReaderService({ get: (key: string, fallback?: string) => (key === 'ORDER_READ_DATABASE_URL' ? url : fallback) } as any);
  const pool = (orders as any).pool;
  const poolQuery = pool.query.bind(pool);
  pool.query = (sql: string, params: unknown[]) => {
    sent.push({ sql, params });
    return poolQuery(sql, params);
  };
  const standing = new CreditStandingService(prisma as any, none, settings);
  const customers = new CustomersService(prisma as any, standing, orders, inventory);
  const prices = new CustomerPricesService(prisma as any, inventory, staff);
  const owners = new OwnersService(prisma as any, staff);
  const importer = new CustomerImportService(prisma as any, customers);
  const ledger = new ReceiptLedgerService(none);
  const receivables = new ReceivablesService(prisma as any, ledger, standing, customers, orders, staff, ERP_NUMBERING);
  const notes = new CreditNotesService(prisma as any, none, none, settings, orders, none, staff, none, undefined, ERP_NUMBERING);
  const office = new OfficeCashService(prisma as any, none, settings, staff, none, undefined, ERP_NUMBERING);
  const counter = new CounterService(prisma as any, none, settings, logistics, orders, procurement, staff, { balance: async () => new Prisma.Decimal(0) } as any);

  /** Every statement a call sends. */
  const sentBy = async (run: () => Promise<unknown>): Promise<{ statements: Statement[]; answer: any }> => {
    sent.length = 0;
    const answer = await run();
    await new Promise((r) => setTimeout(r, 5));
    return { statements: sent.filter((s) => /^\s*(SELECT|WITH)/i.test(s.sql)), answer };
  };
  const rowAt = async (sql: string, params: unknown[] = []) => (await pg.query(sql, params)).rows[0];
  const idsBy = async (sql: string, params: unknown[] = []): Promise<string[]> => (await pg.query(sql, params)).rows.map((r) => r.id);
  const refusedWith = (run: Promise<unknown>, code: string, status = 400) =>
    assert.rejects(run, (e: any) => {
      assert.strictEqual(e.getStatus?.(), status, JSON.stringify(e.getResponse?.() ?? e.message));
      assert.strictEqual(e.getResponse().error, code, JSON.stringify(e.getResponse()));
      return true;
    });
  const dto = <T extends PaginationQueryDto>(type: new () => T, over: object): T => Object.assign(new type(), { limit: LIMIT }, over);

  try {
    // ================================================================== the rows: about ten a table, two books
    const id = (name: string) => tid(name);
    const OWN = { seven: id('own-7'), rare: id('own-rare'), three: id('own-3') };
    await prisma.collectionOwner.createMany({
      data: [
        ['own-7', BOOK, 'Owner 7', 'GROUP 7', true],
        ['own-rare', BOOK, 'Owner rare', 'GROUP RARE', true],
        ['own-3', BOOK, 'Owner 3', 'GROUP 3', true],
        ['own-a', BOOK, 'Anand', 'ANAND', true],
        ['own-b', BOOK, 'Bindu', 'BINDU', false],
        ['own-c', BOOK, 'Chitra', 'A GROUP', true],
        ['own-d', BOOK, 'Deepa', 'DEEPA', false],
        ['own-fs1', OTHER, 'Owner fs1', 'FS GROUP 1', true],
        ['own-fs2', OTHER, 'Owner fs2', 'FS GROUP 2', true],
      ].map(([key, companyId, name, tallyGroup, active]) => ({ id: id(key as string), companyId: companyId as string, name: name as string, nameKey: nameKeyOf(name as string), tallyGroup: tallyGroup as string, active: active as boolean })),
    });
    // key, book, type, channel, owner, active, outstanding, credit limit, e-mail, created (minutes), name, sister company
    type C = [string, string, CustomerType, CustomerChannel, string | null, boolean, number, number, string | null, number, string, string?];
    const CUSTOMERS: C[] = [
      ['big', BOOK, 'HORECA', 'INSTITUTIONAL', OWN.seven, true, 5000, 50000, null, 10, 'Trader 0005'],
      ['rare', BOOK, 'RETAIL', 'RETAIL', OWN.rare, true, 250, 0, 'r@x.in', 20, 'Trader 0003'],
      ['walkin', BOOK, 'WALKIN', 'INSTITUTIONAL', null, true, 0, 0, 'w@x.in', 30, 'Trader 0009'],
      ['c4', BOOK, 'HORECA', 'LULU', OWN.seven, true, 5000, 50000, 'c4@x.in', 40, 'Trader 0001'],
      ['c5', BOOK, 'SUPERMARKET', 'INSTITUTIONAL', null, true, -100, 0, '   ', 40, 'Trader 0007'],
      ['c6', BOOK, 'HORECA', 'INSTITUTIONAL', OWN.seven, false, 0, 0, 'c6@x.in', 40, 'Trader 0002'],
      ['c7', BOOK, 'RETAIL', 'RETAIL', OWN.rare, false, 250, 0, null, 50, 'Trader 0004'],
      ['c8', BOOK, 'HORECA', 'LULU', null, true, 0, 50000, 'c8@x.in', 60, 'Same name'],
      ['c9', BOOK, 'HORECA', 'INSTITUTIONAL', OWN.three, true, 0, 0, null, 70, 'Same name'],
      ['c10', BOOK, 'RETAIL', 'INSTITUTIONAL', OWN.seven, true, 1000, 50000, 'c10@x.in', 80, 'Trader 0008'],
      ['sister', BOOK, 'HORECA', 'INSTITUTIONAL', null, true, 0, 0, 's@x.in', 90, 'Food Solutions ledger', OTHER],
      ['c12', BOOK, 'WALKIN', 'LULU', OWN.rare, false, 0, 0, null, 100, 'Trader 0006'],
      ['f1', OTHER, 'HORECA', 'INSTITUTIONAL', id('own-fs1'), true, 700, 50000, null, 15, 'FS trader 1'],
      ['f2', OTHER, 'RETAIL', 'RETAIL', null, true, 0, 0, 'f2@x.in', 25, 'FS trader 2'],
      ['f3', OTHER, 'HORECA', 'LULU', id('own-fs2'), false, 0, 0, null, 35, 'FS trader 3'],
      ['f4', OTHER, 'SUPERMARKET', 'INSTITUTIONAL', null, true, 300, 50000, 'f4@x.in', 45, 'FS trader 4'],
    ];
    const CU = Object.fromEntries(CUSTOMERS.map((c) => [c[0], id(`cu-${c[0]}`)])) as Record<string, string>;
    const [BIG, RARE, WALKIN] = [CU.big, CU.rare, CU.walkin];
    await prisma.customer.createMany({
      data: CUSTOMERS.map(([key, companyId, customerType, channel, ownerId, active, outstanding, creditLimit, email, created, name, sisterCompany], i) => ({
        id: CU[key],
        companyId,
        code: `C${String(100 - i).padStart(4, '0')}`,
        name,
        customerType,
        channel,
        ownerId,
        active,
        currentOutstanding: outstanding,
        creditLimit,
        email,
        createdAt: at(created),
        sisterCompany: sisterCompany ?? null,
        address: 'Road',
        area: `Area ${i % 3}`,
        pincode: '695001',
        distanceKm: 1,
        phone: `98470${String(50000 + i).padStart(5, '0')}`,
        stateCode: '32',
        creditDays: 15,
      })),
    });
    const OR = (n: number) => id(`or-${n}`);
    const TR = { one: id('tr-1'), two: id('tr-2') };
    // bills: key, customer, opening, bill date, due date, amount, pending, order
    const BILLS: [string, string, boolean, string, string, number, number, string | null][] = [
      ['b1', BIG, false, '2026-05-01', '2026-05-31', 1000, 1000, OR(1)],
      ['b2', BIG, false, '2026-05-10', '2026-06-30', 1000, 600, OR(3)],
      ['b3', BIG, false, '2026-05-10', '2026-06-30', 1000, 1000, OR(4)],
      ['b4', BIG, false, '2026-05-12', '2026-06-30', 1000, 1000, OR(6)],
      ['b5', BIG, false, '2026-05-20', '2026-07-15', 500, 500, OR(8)],
      ['b6', BIG, false, '2026-05-25', '2026-07-20', 500, 300, OR(9)],
      ['b7', BIG, false, '2026-04-01', '2026-05-01', 800, 0, OR(10)],
      ['b8', BIG, false, '2026-04-02', '2026-05-02', 800, 0, null],
      ['ob1', BIG, true, '2026-03-31', '2026-04-30', 400, 400, null],
      ['ob2', BIG, true, '2026-03-31', '2026-04-30', 300, 0, null],
      ['b9', CU.c4, false, '2026-05-05', '2026-06-30', 900, 900, OR(5)],
      ['b10', RARE, false, '2026-05-06', '2026-06-04', 250, 250, OR(7)],
      ['fb1', CU.f1, false, '2026-05-01', '2026-06-01', 400, 400, OR(11)],
      ['fb2', CU.f1, false, '2026-05-02', '2026-06-01', 300, 300, OR(12)],
    ];
    const BL = Object.fromEntries(BILLS.map((b) => [b[0], id(`bl-${b[0]}`)])) as Record<string, string>;
    const companyOf = (customerId: string) => CUSTOMERS.find((c) => CU[c[0]] === customerId)![1];
    await prisma.customerBill.createMany({
      data: BILLS.map(([key, customerId, opening, billDate, dueDate, amount, pending, orderId], i) => ({
        id: BL[key],
        companyId: companyOf(customerId),
        customerId,
        ref: opening ? `OB-${i}` : `CW-${String(250000 + i).padStart(7, '0')}/26-27`,
        opening,
        billDate: day(billDate),
        billedAt: opening ? null : at(-60 * 24 + i * 7),
        dueDate: day(dueDate),
        amount,
        pending,
        orderId,
        createdAt: at(-60 * 24 + i),
      })),
    });
    // receipts: key, book, customer, context, order, trip, custody, created (minutes), by
    const USR1 = id('usr-1');
    const RECEIPTS: [string, string, string, string, string | null, string | null, string, number, string][] = [
      ['r1', BOOK, BIG, 'COLLECTION', null, null, 'DESK', 100, 'usr-c'],
      ['r2', BOOK, WALKIN, 'COLLECTION', null, null, 'DESK', 110, 'usr-c'],
      ['r3', BOOK, WALKIN, 'COUNTER', OR(1), null, 'DESK', 120, 'usr-k'],
      ['r4', BOOK, WALKIN, 'COUNTER', OR(2), null, 'DESK', 120, 'usr-k'],
      ['r5', BOOK, BIG, 'COUNTER', OR(3), null, 'DESK', 120, 'usr-k'],
      ['r6', BOOK, BIG, 'DELIVERY', OR(4), TR.one, 'HELD', 130, USR1],
      ['r7', BOOK, RARE, 'DELIVERY', OR(5), TR.one, 'HELD', 140, USR1],
      ['r8', BOOK, BIG, 'DELIVERY', OR(6), TR.two, 'HANDED_OVER', 150, USR1],
      ['r9', BOOK, RARE, 'COUNTER', OR(7), null, 'DESK', 160, 'usr-k'],
      ['r10', BOOK, BIG, 'COLLECTION', null, null, 'DESK', 170, 'usr-c'],
      ['r11', OTHER, CU.f1, 'COUNTER', OR(11), null, 'DESK', 105, 'usr-k'],
      ['r12', OTHER, CU.f1, 'COLLECTION', null, null, 'DESK', 115, 'usr-c'],
      ['r13', OTHER, CU.f2, 'DELIVERY', OR(12), id('tr-3'), 'HELD', 125, USR1],
    ];
    const RC = Object.fromEntries(RECEIPTS.map((r) => [r[0], id(`rc-${r[0]}`)])) as Record<string, string>;
    await prisma.receipt.createMany({
      data: RECEIPTS.map(([key, companyId, customerId, context, orderId, tripId, cashCustody, created, createdBy], i) => ({
        id: RC[key],
        companyId,
        // r4 and r9 wait for Tally's number (0.2.0 step 4-3): by number they come last both ways
        receiptNo: key === 'r4' || key === 'r9' ? null : `RCT-${String(i + 1).padStart(5, '0')}/26-27`,
        customerId,
        context,
        orderId,
        tripId,
        cashCustody,
        total: 100 + i * 10,
        cashAmount: 100 + i * 10,
        createdBy,
        createdAt: at(created),
        fy: financialYearOf(at(created)),
      })),
    });
    await prisma.paymentComponent.createMany({ data: ['r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r13'].map((k, i) => ({ id: id(`pc-${k}`), receiptId: RC[k], mode: i % 3 === 0 ? 'UPI' : 'CASH', amount: 100 })) });
    await prisma.billAllocation.createMany({ data: [{ id: id('ba-1'), receiptId: RC.r1, billId: BL.b7, ref: 'CW-1', amount: 800 }] });
    // Two whose vouchers were deleted in Tally
    await prisma.receipt.updateMany({ where: { id: { in: [RC.r2, RC.r3] } }, data: { tallyGone: 'REMOVED' } });
    // A reversed receipt of the big customer (0.2.0 piece 13a): the running ledger gives it back at its reversal
    await prisma.receipt.update({ where: { id: RC.r10 }, data: { status: 'REVERSED', reversedAt: at(420), reversedBy: 'usr-s', reverseReason: 'Entered twice' } });
    // credit notes: key, book, kind, status, customer, order, created, issued, reversed, total, extra
    type N = [string, string, 'GOODS_RETURN' | 'PRICE_CORRECTION' | 'ON_ACCOUNT', 'ISSUED' | 'REVERSED' | 'AWAITING_APPROVAL' | 'REJECTED', string, string | null, number, number | null, number | null, number, object?];
    const NOTES: N[] = [
      ['n1', BOOK, 'GOODS_RETURN', 'ISSUED', BIG, OR(1), 200, 260, null, 500, { hasGoods: true, inspectedAt: at(262), notReceivedQty: 1 }],
      ['n2', BOOK, 'GOODS_RETURN', 'ISSUED', BIG, OR(3), 210, 260, null, 400, { hasGoods: true, inspectedAt: at(263), notReceivedQty: 1, flagAckAt: at(300) }],
      ['n3', BOOK, 'PRICE_CORRECTION', 'ISSUED', RARE, OR(7), 220, 270, null, 500],
      ['n4', BOOK, 'ON_ACCOUNT', 'ISSUED', BIG, null, 230, 280, null, 300, { onAccount: 50 }],
      ['n5', BOOK, 'GOODS_RETURN', 'REVERSED', BIG, OR(4), 240, 290, 400, 200, { refundCash: true, cashRefunded: 200 }],
      ['n6', BOOK, 'PRICE_CORRECTION', 'REVERSED', CU.c4, OR(5), 250, 295, 410, 150],
      ['n7', BOOK, 'GOODS_RETURN', 'AWAITING_APPROVAL', BIG, OR(6), 300, null, null, 120],
      ['n8', BOOK, 'ON_ACCOUNT', 'AWAITING_APPROVAL', RARE, null, 300, null, null, 90],
      ['n9', BOOK, 'GOODS_RETURN', 'REJECTED', CU.c4, OR(5), 310, null, null, 80],
      ['n10', BOOK, 'PRICE_CORRECTION', 'REJECTED', BIG, OR(8), 320, null, null, 70],
      ['n11', OTHER, 'GOODS_RETURN', 'ISSUED', CU.f1, OR(11), 205, 265, null, 60],
      ['n12', OTHER, 'PRICE_CORRECTION', 'REVERSED', CU.f1, OR(12), 215, 275, 420, 50],
      ['n13', OTHER, 'GOODS_RETURN', 'AWAITING_APPROVAL', CU.f2, null, 225, null, null, 40],
    ];
    const CN = Object.fromEntries(NOTES.map((n) => [n[0], id(`cn-${n[0]}`)])) as Record<string, string>;
    await prisma.creditNote.createMany({
      data: NOTES.map(([key, companyId, kind, status, customerId, orderId, created, issued, reversed, total, extra], i) => ({
        id: CN[key],
        companyId,
        cnNo: issued === null ? null : `${companyId}/CN-${i + 1}/26-27`,
        kind,
        status,
        customerId,
        orderId,
        orderNo: orderId ? `ORD-${i}` : null,
        invoiceNo: orderId ? `CW-${String(250000 + i).padStart(7, '0')}/26-27` : null,
        reason: 'OTHER',
        isInterState: false,
        subtotal: total,
        cgstAmount: 0,
        sgstAmount: 0,
        igstAmount: 0,
        total,
        approvalReasons: [],
        sourceRequestId: `key-${key}`,
        createdBy: 'usr',
        createdAt: at(created),
        issuedAt: issued === null ? null : at(issued),
        reversedAt: reversed === null ? null : at(reversed),
        fy: financialYearOf(at(issued ?? created)),
        ...(extra ?? {}),
      })),
    });
    await prisma.creditNote.updateMany({ where: { id: { in: [CN.n1, CN.n2] } }, data: { tallyGone: 'REMOVED' } });
    await prisma.creditNoteLine.createMany({
      data: ['n1', 'n2', 'n3', 'n5', 'n6', 'n11'].map((k) => ({ id: id(`cl-${k}`), creditNoteId: CN[k], lineNo: 1, itemId: id('item-1'), sku: 's', itemName: 'Item', uom: 'Nos', qty: 1, gstRate: 5, taxableAmount: 100, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, lineTotal: 100 })),
    });
    await prisma.creditNoteAllocation.createMany({ data: [{ id: id('ca-1'), creditNoteId: CN.n1, billId: BL.b1, ref: 'CW-1', amount: 100, source: 'ISSUE', createdBy: 'usr' }] });
    // A set-off waiting for Tally (0.2.0 piece 13a): held on its own table, shown to tally-sync, the bill not yet touched
    await prisma.creditNote.update({ where: { id: CN.n4 }, data: { tallyRequest: 'ALTER', tallyRequestedAt: at(430), tallyRequestedBy: 'usr' } });
    await prisma.creditNoteRequestedAllocation.createMany({ data: [{ id: id('cq-1'), creditNoteId: CN.n4, billId: BL.b7, ref: 'CW-1', amount: 20, requestId: 'set-1', createdBy: 'usr' }] });
    // office cash: ten lines of this book (two at one moment), three of the other
    await prisma.officeCashEntry.createMany({
      data: [...Array.from({ length: 10 }, (_, i) => [BOOK, i] as const), ...Array.from({ length: 3 }, (_, i) => [OTHER, i] as const)].map(([companyId, i]) => ({
        id: id(`oe-${companyId}-${i}`),
        companyId,
        at: at(500 + (i === 4 ? 3 : i) * 60 * 24 * 3),
        date: new Date(at(500 + (i === 4 ? 3 : i) * 60 * 24 * 3).toISOString().slice(0, 10)),
        kind: i % 2 === 0 ? 'COUNTER_CLOSING' : 'PETTY_CASH',
        ref: `R${i}`,
        cashIn: i % 2 === 0 ? 100 + i : 0,
        cashOut: i % 2 === 1 ? 40.25 : 0,
        narration: 'x',
        actorId: 'usr',
      })),
    });
    for (const companyId of [BOOK, OTHER]) {
      await pg.query(`INSERT INTO office_cash_books ("companyId", balance) SELECT $1::text, COALESCE(SUM("cashIn" - "cashOut"), 0) FROM office_cash_entries WHERE "companyId" = $1`, [companyId]);
    }
    const ITEM = (n: number) => id(`item-${n}`);
    await prisma.customerPrice.createMany({
      data: [
        ...Array.from({ length: 6 }, (_, i) => ({ id: id(`cp-big-${i}`), companyId: BOOK, customerId: BIG, itemId: ITEM(i + 1), unitPrice: 10 + i, source: 'MANUAL' as const, effectiveFrom: day('2026-01-01'), updatedAt: at(i < 3 ? 600 : 600 + i) })),
        { id: id('cp-big-percent'), companyId: BOOK, customerId: BIG, itemId: ITEM(9), kind: 'PERCENT' as const, baseLevelCode: 'WHOLESALE', percent: 5, source: 'MANUAL' as const, effectiveFrom: day('2026-01-01'), updatedAt: at(700) },
        { id: id('cp-rare-1'), companyId: BOOK, customerId: RARE, itemId: ITEM(1), unitPrice: 11, source: 'MANUAL' as const, effectiveFrom: day('2026-01-01'), updatedAt: at(610) },
      ],
    });
    await prisma.customerPriceChange.createMany({
      data: Array.from({ length: 8 }, (_, i) => ({ id: id(`ch-${i}`), companyId: BOOK, customerId: i % 2 ? RARE : BIG, customerName: 'T', itemId: i < 5 ? ITEM(1) : ITEM(2), newPrice: 10, effectiveFrom: day('2026-01-01'), reason: 'x', source: 'MANUAL' as const, changedBy: 'usr', changedAt: at(800 + Math.floor(i / 2) * 60) })),
    });
    await prisma.customerAuditLog.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({ id: id(`al-${i}`), companyId: BOOK, action: 'COLLECTION', customerId: BIG, detail: 'x', actorId: 'usr', actorRole: 'R', createdAt: at(900 + (i < 2 ? 0 : i) * 10) })),
    });
    await prisma.cashHandover.createMany({
      data: [1, 2, 3].map((i) => ({ id: id(`ho-${i}`), companyId: BOOK, sourceType: 'DRIVER_TRIP', tripId: id(`tr-h${i}`), tripNumber: `TRP-${i}`, driverId: USR1, expected: 10, amount: 10, receivedBy: 'usr', receivedAt: at(1000 + i * 60), billingAmount: i < 3 ? 10 : null, billingAt: i < 3 ? at(1000 + i * 60) : null })),
    });
    await prisma.expenseHead.createMany({ data: [{ id: id('head-1'), companyId: BOOK, name: 'Loading' }] as any });
    await prisma.mdCashVoucher.createMany({ data: [1, 2, 3].map((i) => ({ id: id(`md-${i}`), companyId: BOOK, voucherNo: `MD-${i}`, amount: 10, debitLedger: 'a', creditLedger: 'b', sourceRequestId: `md-${i}`, createdBy: 'usr', createdAt: at(1100 + (i === 3 ? 2 : i) * 60), fy: financialYearOf(at(1100)) })) });
    await prisma.contraVoucher.createMany({ data: [1, 2, 3].map((i) => ({ id: id(`cv-${i}`), companyId: BOOK, voucherNo: `CV-${i}`, type: 'DEPOSIT' as const, amount: 10, sourceRequestId: `cv-${i}`, createdBy: 'usr', createdAt: at(1100 + (i === 3 ? 2 : i) * 60), fy: financialYearOf(at(1100)) })) });
    await prisma.pettyVoucher.createMany({
      data: [1, 2, 3, 4].map((i) => ({ id: id(`pv-${i}`), companyId: BOOK, voucherNo: `PV-${i}`, headId: id('head-1'), paidTo: 'x', amount: 10, status: i === 4 ? ('AWAITING_APPROVAL' as const) : ('PAID' as const), paidAt: i === 4 ? null : at(1200 + i * 60), sourceRequestId: `pv-${i}`, createdBy: 'usr', createdAt: at(1150 + i * 60), fy: financialYearOf(at(1150 + i * 60)) })),
    });
    await prisma.openingImportLog.createMany({ data: [1, 2, 3].map((i) => ({ id: id(`ol-${i}`), companyId: BOOK, kind: 'CUSTOMER_BILLS', rowCount: 1, total: 1, createdBy: 'usr', createdAt: at(1300 + i * 60) })) });
    await prisma.outboxEvent.createMany({
      data: Array.from({ length: 10 }, (_, i) => ({ id: id(`ev-${i}`), topic: 't', key: `k-${i % 3}`, value: {}, attempts: 1, nextAttemptAt: new Date(Date.now() + 86_400_000), publishedAt: i < 7 ? new Date(Date.now() - (30 - i) * 86_400_000) : null })),
    });
    // order-sales' views, as a stand-in (the reads of them are this service's; their indexes are order-sales'): one order cancelled,
    // one on the road, one not invoiced, one invoiced with no date
    const orderRows = Array.from({ length: 13 }, (_, i) => i + 1).map((g) => {
      const customer = g > 10 ? (g === 13 ? CU.f2 : CU.f1) : g === 2 ? WALKIN : g === 5 || g === 9 ? CU.c4 : g === 7 ? RARE : BIG;
      return [OR(g), g, g > 10 ? OTHER : BOOK, customer, g === 9 ? null : g === 8 ? null : at(-50 * 24 + g * 5 * 60 + (g === 4 ? -5 * 60 : 0)), g === 9 ? null : `CW-${g}/26-27`, g === 6 ? 'OUT_FOR_DELIVERY' : g === 10 ? 'CANCELLED' : g % 3 === 0 ? 'DELIVERED' : 'COMPLETED_COUNTER', 500 + g, g === 3 ? 0 : 500 + g];
    });
    await pg.query(`CREATE TABLE sales_orders_stand_in (id uuid PRIMARY KEY, g int, c text, s uuid, invoiced_at timestamptz, invoice_no text, status text, amount numeric, received numeric)`);
    for (const r of orderRows) await pg.query('INSERT INTO sales_orders_stand_in VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', r);
    await pg.query(`CREATE VIEW v_creditable_invoices AS SELECT c AS company_id, id AS order_id, 'ORD-' || g AS order_no, invoice_no, invoiced_at, s AS customer_id, 'Customer' AS customer_name, status, status IN ('DELIVERED', 'COMPLETED_COUNTER') AS creditable, NULL::text AS place_of_supply, FALSE AS is_inter_state, amount AS subtotal, 0::numeric AS discount_amount, amount AS grand_total, 0::numeric AS credit_amount, NULL::text AS tally_gone FROM sales_orders_stand_in WHERE invoiced_at IS NOT NULL AND status <> 'CANCELLED'`);
    await pg.query(`CREATE VIEW v_creditable_invoice_lines AS SELECT v.*, md5('ln-' || order_id)::uuid AS line_id, md5('item-1')::uuid AS item_id, 's'::text AS sku, 'Item'::text AS item_name, 'Nos'::text AS uom, NULL::text AS hsn_code, NULL::uuid AS godown_id, NULL::uuid AS batch_id, 1::numeric AS qty, 1::numeric AS unit_price, 5::numeric AS gst_rate, 1::numeric AS taxable_amount, md5('oi-' || order_id)::uuid AS order_item_id, 0::numeric AS credited_qty FROM v_creditable_invoices v`);
    await pg.query(`CREATE VIEW v_customer_invoices AS SELECT c AS company_id, s AS customer_id, id AS order_id, 'ORD-' || g AS order_no, invoice_no, invoiced_at, amount AS grand_total, received AS amount_received, 0::numeric AS credit_amount, TRUE AS delivery_required, status FROM sales_orders_stand_in WHERE invoiced_at IS NOT NULL AND status <> 'CANCELLED'`);
    await pg.query(`CREATE VIEW v_dispatch_orders AS SELECT id AS order_id, 'ORD-' || g AS order_no, invoice_no, c AS company_id, s AS customer_id, amount AS grand_total FROM sales_orders_stand_in`);
    await pg.query('ANALYZE');

    // ================================================================== analytics' credit-note sweeps (S3-BUILD-CONTRACT.md 7.5, 7.6)
    // Copied from choice-analytics-reporting-service src/modules/claims/sale-facts.service.ts sourceReadSql (not mounted here): a
    // chunk is "t IS NOT NULL" first (what the partial index holds), then the mark, then the overlap bound
    const SWEEPS = [
      { name: 'NOTES_ISSUED', time: 'issued_at', column: 'issuedAt', index: 'credit_notes_issuedAt_id_issued_idx' },
      { name: 'NOTES_REVERSED', time: 'reversed_at', column: 'reversedAt', index: 'credit_notes_reversedAt_id_reversed_idx' },
    ] as const;
    const chunkSql = (s: (typeof SWEEPS)[number], bounded: boolean, limit = 100) => {
      const where = [`${s.time} IS NOT NULL`, `(${s.time}, credit_note_id) > ($1::timestamptz, $2::uuid)`];
      if (bounded) where.push(`(${s.time}, credit_note_id) <= ($3::timestamptz, $4::uuid)`);
      return `SELECT credit_note_id AS id, ${s.time} AS t FROM v_analytics_credit_notes WHERE ${where.join(' AND ')} ORDER BY ${s.time}, credit_note_id LIMIT ${limit}`;
    };
    for (const s of SWEEPS) {
      const mark = [at(0).toISOString(), NIL];
      const keep = viewKeep('credit_notes', s.index);
      await indexCheck(`${s.name}: the chunk through v_analytics_credit_notes, as ${READER}: ${s.index}, no sort (custom and generic plans)`, () =>
        expectPlan(chunkSql(s, false), mark, { index: s.index }, { keep, role: READER, bitmap: false }, true),
      );
      await indexCheck(`${s.name}: the overlap re-read bounded by ($3, $4): still ${s.index} (a sort of the bounded rows allowed)`, () =>
        expectPlan(chunkSql(s, true), [...mark, at(100_000).toISOString(), NIL], { index: s.index, sort: 'any' }, { keep, role: READER }),
      );
    }
    for (const s of SWEEPS) {
      await check(`${s.name}: two consecutive chunks after a mark neither repeat nor skip a row while notes are ${s.name === 'NOTES_ISSUED' ? 'issued' : 'reversed'} between them (chunks of 2)`, async () => {
        const read = async (sql: string, params: unknown[]) => {
          await pg.query(`SET ROLE ${READER}`);
          try {
            return (await pg.query(sql, params)).rows as { id: string; t: Date }[];
          } finally {
            await pg.query('RESET ROLE');
          }
        };
        const sql = chunkSql(s, false, 2);
        const page1 = await read(sql, [at(0).toISOString(), NIL]);
        assert.strictEqual(page1.length, 2);
        const last1 = page1[1];
        const later = (ms: number) => new Date(last1.t.getTime() + ms).toISOString();
        await pg.query('BEGIN');
        let ahead: string[];
        let notThere: string[];
        try {
          if (s.name === 'NOTES_ISSUED') {
            // Ahead of the cursor: a note issued at the cursor's very moment with an id past it, and one a little later. Behind it: one
            // issued before (a late commit): the cursor has passed it. A waiting note: in no page
            const ins = (key: string, issuedAt: string | null, status: string, idOver?: string) =>
              pg.query(
                `INSERT INTO credit_notes (id, "companyId", "cnNo", kind, status, "customerId", reason, "isInterState", subtotal, "cgstAmount", "sgstAmount", "igstAmount", total, "approvalReasons", "sourceRequestId", "createdBy", "createdAt", "issuedAt", "fy")
                 VALUES ($1, $2, $3, 'GOODS_RETURN', $4::"CreditNoteStatus", $5, 'OTHER', false, 1, 0, 0, 0, 1, '[]'::jsonb, $6, 'usr', now(), $7::timestamptz, $8::smallint) RETURNING id`,
                [idOver ?? tid(`sweep-${key}`), BOOK, issuedAt ? `SW/${key}` : null, status, BIG, `sweep-${key}`, issuedAt, financialYearOf(issuedAt ?? new Date())],
              );
            // An id past the cursor's: the largest uuid there is
            const tie = 'ffffffff-ffff-7fff-bfff-ffffffffffff';
            await ins('tie', last1.t.toISOString(), 'ISSUED', tie);
            await ins('later', later(1_000), 'ISSUED');
            await ins('behind', later(-60 * 60 * 1000), 'ISSUED');
            await ins('waiting', null, 'AWAITING_APPROVAL');
            ahead = [tie, tid('sweep-later')];
            notThere = [tid('sweep-behind'), tid('sweep-waiting')];
          } else {
            const reverse = async (noteId: string, reversedAt: string) => {
              await pg.query(`UPDATE credit_notes SET status = 'REVERSED', "reversedAt" = $2::timestamptz WHERE id = $1`, [noteId, reversedAt]);
              return noteId;
            };
            // Three issued, never reversed notes: one reversed at the cursor's moment (kept only if its id is past the cursor's), one a
            // little later, one dated before the cursor
            const issued = (await pg.query(`SELECT id FROM credit_notes WHERE status = 'ISSUED' AND "reversedAt" IS NULL ORDER BY id`)).rows.map((r) => r.id as string);
            const pastCursor = issued.filter((x) => x > last1.id);
            const tie = pastCursor.length ? await reverse(pastCursor[0], last1.t.toISOString()) : null;
            const rest = issued.filter((x) => x !== tie);
            const late = await reverse(rest[0], later(1_000));
            const behind = await reverse(rest[1], later(-60 * 60 * 1000));
            ahead = [...(tie ? [tie] : []), late];
            notThere = [behind, rest[2]];
          }
          await pg.query('COMMIT');
        } catch (err) {
          await pg.query('ROLLBACK');
          throw err;
        }
        const page2 = await read(chunkSql(s, false, 100), [last1.t.toISOString(), last1.id]);
        const ids2 = page2.map((r) => r.id);
        assert.deepStrictEqual(ids2.filter((x) => page1.some((r) => r.id === x)), [], 'a row repeated');
        const between = (await pg.query(`SELECT id FROM credit_notes WHERE "${s.column}" IS NOT NULL AND ("${s.column}", id) > ($1::timestamptz, $2::uuid) ORDER BY "${s.column}", id`, [last1.t.toISOString(), last1.id])).rows.map((r) => r.id);
        assert.deepStrictEqual(ids2, between, 'the next chunk skipped or reordered a row');
        for (const x of ahead) assert.ok(ids2.includes(x), `${x} is missing from the next chunk`);
        for (const x of notThere) assert.ok(!ids2.includes(x), `${x} is in the next chunk`);
      });
    }
    // Back to the seeded notes for what follows
    await pg.query(`DELETE FROM credit_notes WHERE "sourceRequestId" LIKE 'sweep-%'`);
    await pg.query(`UPDATE credit_notes SET status = 'ISSUED', "reversedAt" = NULL WHERE status = 'REVERSED' AND id <> ALL($1::uuid[])`, [[CN.n5, CN.n6, CN.n12]]);
    await pg.query('ANALYZE credit_notes');

    // ================================================================== notification's reads of the customers (directory-reader.service.ts)
    // Copied from choice-notification-email-service src/infrastructure/readers/directory-reader.service.ts (not mounted here)
    const CUSTOMER_COLUMNS = 'customer_id, company_id, code, name, email, customer_type, sister_company, phone, gstin, active';
    const WITHOUT_EMAIL = `active AND sister_company IS NULL AND (email IS NULL OR btrim(email) = '')`;
    const TYPED_SQL = `SELECT ${CUSTOMER_COLUMNS} FROM v_customer_contact v WHERE v.customer_id = ANY(ARRAY(
              SELECT k.customer_id FROM unnest(COALESCE($2::"CustomerType"[], enum_range(NULL::"CustomerType"))) AS t(type) CROSS JOIN LATERAL (
                SELECT customer_id FROM v_customer_contact
                 WHERE active AND sister_company IS NULL AND (company_id, customer_type_key, customer_id) > ($1, t.type, $3::uuid) AND (company_id, customer_type_key) <= ($1, t.type)
                 ORDER BY company_id, customer_type_key, customer_id LIMIT $4) k
               ORDER BY k.customer_id LIMIT $4)) ORDER BY v.customer_id`;
    const WITHOUT_SQL = `SELECT ${CUSTOMER_COLUMNS} FROM v_customer_contact
        WHERE (company_id, customer_id) > ($1, $2::uuid) AND company_id <= $1 AND ${WITHOUT_EMAIL}
        ORDER BY company_id, customer_id LIMIT $3 OFFSET $4`;
    const COUNT_SQL = (typed: boolean) => {
      const reached = `company_id = $1 AND active AND sister_company IS NULL${typed ? ' AND customer_type_key = ANY($2::"CustomerType"[])' : ''}`;
      return `SELECT (SELECT count(*)::int FROM v_customer_contact WHERE ${reached}) AS total,
              (SELECT count(*)::int FROM v_customer_contact WHERE ${reached} AND (email IS NULL OR btrim(email) = '')) AS without_email`;
    };
    const OVERDUE_SQL = `SELECT bill_id, customer_id, bill_ref, bill_date, due_date, pending FROM v_customer_open_bills
        WHERE (company_id, due_date, bill_id) > ($1, $3::date, $4) AND (company_id, due_date) < ($1, $2::date)
        ORDER BY company_id, due_date, bill_id LIMIT $5`;
    const DUE_ON_SQL = `SELECT bill_id, customer_id, bill_date FROM v_customer_open_bills
        WHERE (company_id, due_date, bill_id) > ($1, $2::date, $3) AND (company_id, due_date) <= ($1, $2::date)
        ORDER BY company_id, due_date, bill_id LIMIT $4`;
    const CREDIT_SQL = `SELECT customer_id, credit_limit, current_outstanding FROM v_customer_credit_snapshot
        WHERE credit_limit > 0 AND (company_id, customer_id) > ($1, $2::uuid) AND company_id <= $1
        ORDER BY company_id, customer_id LIMIT $3`;
    const BILLS_DUE_ON_SQL = `SELECT c.id AS customer_id, d.bills FROM unnest($1::uuid[]) AS c(id) CROSS JOIN LATERAL (
          SELECT json_agg(json_build_object('billId', b.bill_id, 'billRef', b.bill_ref, 'billDate', b.bill_date, 'pending', b.pending) ORDER BY b.bill_date, b.bill_ref) AS bills
            FROM v_customer_open_bills b
           WHERE b.customer_id = c.id AND b.due_date = $2::date AND b.bill_date < b.due_date) AS d
        WHERE d.bills IS NOT NULL LIMIT $3`;
    // tally-sync's pages of a book (choice-tally-sync-service src/modules/tally/sources/owner-reader.service.ts, PAGE 500)
    const TALLY_PAGE = (view: string) => `SELECT * FROM ${view} WHERE (company_id, customer_id) > ($1, $2) AND company_id <= $1 ORDER BY company_id, customer_id LIMIT 500`;
    const TYPED_INDEX = 'customers_companyId_customerType_id_active_idx';
    for (const types of [['SUPERMARKET'], ['HORECA', 'RETAIL'], null] as (string[] | null)[]) {
      await indexCheck(`notification's page of customers by ${types?.join('+') ?? 'every type'}: the page's ids on ${TYPED_INDEX} (the whole key in the Index Cond, nothing filtered), then by key on customers_pkey`, async () => {
        const plan = await planOf(TYPED_SQL, [BOOK, types, NIL, 100], { keep: viewKeep('customers', TYPED_INDEX), role: READER, bitmap: false });
        assertPlan(plan, { index: [TYPED_INDEX, 'customers_pkey'], sort: 'any' });
        const typed = nodesOf(plan).find((n) => n['Index Name'] === TYPED_INDEX)!;
        assert.match(typed['Index Cond'] ?? '', /ROW\("companyId", "customerType", id\) > ROW\(/, describe(plan));
        assert.match(typed['Index Cond'] ?? '', /ROW\("companyId", "customerType"\) <= ROW\(/, describe(plan));
        assert.ok(!typed.Filter, `nothing is filtered after the index:\n${describe(plan)}`);
      });
      await indexCheck(`notification's count of customers by ${types?.join('+') ?? 'every type'}: ${types ? TYPED_INDEX : 'customers_companyId_id_no_email_idx and an index of the book'}`, async () => {
        const params = types ? [BOOK, types] : [BOOK];
        const keep = viewKeep('customers', TYPED_INDEX, 'customers_companyId_id_no_email_idx');
        assertPlan(await planOf(COUNT_SQL(!!types), params, { keep, role: READER }), { index: types ? [TYPED_INDEX] : ['customers_companyId_id_no_email_idx'] });
      });
    }
    await indexCheck(`notification's customers without an address: customers_companyId_id_no_email_idx in order, no sort`, () =>
      expectPlan(WITHOUT_SQL, [BOOK, NIL, 25, 0], { index: 'customers_companyId_id_no_email_idx' }, { keep: viewKeep('customers', 'customers_companyId_id_no_email_idx'), role: READER, bitmap: false }, true),
    );
    for (const view of ['v_tally_customers', 'v_tally_customer_balances']) {
      await indexCheck(`tally-sync's page of a book's customers through ${view}: customers_companyId_id_idx, no sort`, () =>
        expectPlan(TALLY_PAGE(view), [BOOK, NIL], { index: 'customers_companyId_id_idx' }, { keep: viewKeep('customers', 'customers_companyId_id_idx'), role: READER, bitmap: false, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] }, true),
      );
    }
    await indexCheck(`notification's credit customers: customers_companyId_id_credit_idx, no sort`, () =>
      expectPlan(CREDIT_SQL, [BOOK, NIL, 100], { index: 'customers_companyId_id_credit_idx' }, { keep: viewKeep('customers', 'customers_companyId_id_credit_idx'), role: READER, bitmap: false, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] }, true),
    );
    await indexCheck(`notification's overdue bills of a book: customer_bills_companyId_dueDate_id_open_idx, no sort`, () =>
      expectPlan(OVERDUE_SQL, [BOOK, '2026-08-01', '-infinity', NIL, 100], { index: 'customer_bills_companyId_dueDate_id_open_idx' }, { keep: viewKeep('customer_bills', 'customer_bills_companyId_dueDate_id_open_idx'), role: READER, bitmap: false, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] }, true),
    );
    await indexCheck(`notification's bills due on a date: customer_bills_companyId_dueDate_id_open_idx, no sort`, () =>
      expectPlan(DUE_ON_SQL, [BOOK, '2026-06-30', NIL, 500], { index: 'customer_bills_companyId_dueDate_id_open_idx' }, { keep: viewKeep('customer_bills', 'customer_bills_companyId_dueDate_id_open_idx'), role: READER, bitmap: false, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] }, true),
    );
    await indexCheck(`notification's bills due on a date of some customers: customer_bills_customerId_dueDate_id_open_idx`, () =>
      expectPlan(BILLS_DUE_ON_SQL, [[BIG, CU.c4], '2026-06-30', 2], { index: 'customer_bills_customerId_dueDate_id_open_idx', sort: 'any' }, { keep: viewKeep('customer_bills', 'customer_bills_customerId_dueDate_id_open_idx'), role: READER }),
    );
    await indexCheck(`notification's other reads through v_customer_contact: by id and by ids on customers_pkey, a notice's chosen customers by their keys`, async () => {
      const keep = viewKeep('customers');
      assertPlan(await planOf(`SELECT ${CUSTOMER_COLUMNS} FROM v_customer_contact WHERE customer_id = $1`, [BIG], { keep, role: READER }), { index: 'customers_pkey' });
      assertPlan(await planOf(`SELECT ${CUSTOMER_COLUMNS} FROM v_customer_contact WHERE customer_id = ANY($1::uuid[])`, [[BIG, RARE]], { keep, role: READER }), { index: 'customers_pkey' });
      assertPlan(
        await planOf(`SELECT ${CUSTOMER_COLUMNS} FROM v_customer_contact WHERE company_id = $1 AND active AND customer_id = ANY($2::uuid[]) AND customer_id > $3 ORDER BY customer_id LIMIT $4`, [BOOK, [BIG, RARE], NIL, 100], { keep, role: READER }),
        { index: 'customers_pkey', sort: 'any' },
      );
    });
    for (const [label, index, sql] of [
      ['the ageing buckets of a book (receivables)', 'customer_bills_companyId_open_idx', `SELECT CASE WHEN "dueDate" >= DATE '2026-08-01' THEN 0 WHEN "dueDate" >= DATE '2026-07-25' THEN 1 ELSE 2 END AS bucket, SUM(pending) AS amount, COUNT(*)::int AS bills FROM customer_bills WHERE "companyId" = $1 AND pending > 0 GROUP BY 1`],
      ["analytics' dashboard over a book's open bills", 'customer_bills_companyId_open_idx', 'SELECT COALESCE(SUM(pending) FILTER (WHERE overdue_days > 0), 0) AS overdue, COUNT(DISTINCT customer_id) FILTER (WHERE overdue_days > 0)::int AS overdue_customers FROM v_analytics_open_bills WHERE company_id = $1'],
    ]) {
      // As the old suite wrote them (the buckets' statement is the shape of receivables' own; the dashboard's is analytics')
      await indexCheck(`${label}: ${index}`, () => expectPlan(sql, [BOOK], { index, sort: 'any' }, { keep: viewKeep('customer_bills', index) }));
    }

    // Notification's and tally-sync's pages walk a book: exactly its rows, in order, none twice (pages of 2)
    const asReader = async (sql: string, params: unknown[]) => {
      await pg.query(`SET ROLE ${READER}`);
      try {
        return (await pg.query(sql, params)).rows;
      } finally {
        await pg.query('RESET ROLE');
      }
    };
    for (const company of [BOOK, OTHER]) {
      await check(`notification's and tally-sync's pages walk ${company}: by type (one, two, every), without an address, credit customers, overdue bills and both tally views give exactly the book's rows in order`, async () => {
        const walk = async (sql: string, first: unknown[], next: (row: any) => unknown[], key: string, limit: number, after: unknown[] = []) => {
          const seen: string[] = [];
          for (let cursor = first; ; ) {
            const rows = await asReader(sql, [company, ...cursor, limit, ...after]);
            if (!rows.length) return seen;
            seen.push(...rows.map((r) => r[key] as string));
            cursor = next(rows[rows.length - 1]);
            if (seen.length > 100) throw new Error('the walk does not end');
          }
        };
        const ids = async (sql: string, params: unknown[] = []) => (await pg.query(sql, [company, ...params])).rows.map((r) => r.id as string);
        for (const types of [['HORECA'], ['HORECA', 'RETAIL'], null] as (string[] | null)[]) {
          const typed: string[] = [];
          for (;;) {
            const rows = await asReader(TYPED_SQL, [company, types, typed[typed.length - 1] ?? NIL, 2]);
            if (!rows.length) break;
            typed.push(...rows.map((r) => r.customer_id as string));
          }
          assert.deepStrictEqual(typed, await ids(`SELECT id FROM customers WHERE "companyId" = $1 AND active AND "sisterCompany" IS NULL AND ($2::"CustomerType"[] IS NULL OR "customerType" = ANY($2::"CustomerType"[])) ORDER BY id`, [types]), `${types}`);
        }
        assert.deepStrictEqual(await walk(WITHOUT_SQL, [NIL], (r) => [r.customer_id], 'customer_id', 2, [0]), await ids(`SELECT id FROM customers WHERE "companyId" = $1 AND active AND "sisterCompany" IS NULL AND (email IS NULL OR btrim(email) = '') ORDER BY id`));
        for (const view of ['v_tally_customers', 'v_tally_customer_balances']) {
          const sql = TALLY_PAGE(view).replace('LIMIT 500', 'LIMIT $3');
          assert.deepStrictEqual(await walk(sql, [NIL], (r) => [r.customer_id], 'customer_id', 2), await ids('SELECT id FROM customers WHERE "companyId" = $1 ORDER BY id'), view);
        }
        const credit = await ids('SELECT id FROM customers WHERE "companyId" = $1 AND "creditLimit" > 0 ORDER BY id');
        assert.ok(credit.length >= 2);
        assert.deepStrictEqual(await walk(CREDIT_SQL, [NIL], (r) => [r.customer_id], 'customer_id', 1), credit);
        const iso = (d: any) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d));
        const overdue = await ids(`SELECT id FROM customer_bills WHERE "companyId" = $1 AND pending > 0 AND "dueDate" < DATE '2026-08-01' ORDER BY "dueDate", id`);
        assert.ok(overdue.length >= 2);
        assert.deepStrictEqual(await walk(OVERDUE_SQL, ['2026-08-01', '-infinity', NIL], (r) => ['2026-08-01', iso(r.due_date), r.bill_id], 'bill_id', 2), overdue);
      });
    }

    // ================================================================== collection owners (P6-BUILD-CONTRACT.md section 2, M1)
    const captureOn = (statements: Statement[], table: RegExp, also: (s: Statement) => boolean = () => true) => statements.filter((s) => table.test(s.sql) && also(s));
    const OWNERS_TABLE = /FROM "public"\."collection_owners"/;
    const base = { skip: 0, limit: 25, page: 1 } as any;
    for (const [label, over, index] of [
      ['the default list by name', {}, 'collection_owners_companyId_active_name_id_idx'],
      ['by name, descending', { sortBy: 'name', sortOrder: 'desc' }, 'collection_owners_companyId_active_name_id_idx'],
      ['by Tally group', { sortBy: 'tallyGroup', sortOrder: 'asc' }, 'collection_owners_companyId_active_tallyGroup_id_idx'],
      ['with the inactive ones, by name', { includeInactive: true }, 'collection_owners_companyId_name_id_idx'],
    ] as [string, object, string][]) {
      await indexCheck(`GET /owners, ${label}: the list and its count on ${index}, no sort`, async () => {
        const { statements } = await sentBy(() => owners.listOwners(BOOK, { ...base, ...over } as any));
        const reads = captureOn(statements, OWNERS_TABLE, (s) => !/"id" IN \(/.test(s.sql));
        assert.ok(reads.some((s) => /ORDER BY/.test(s.sql) && /LIMIT/.test(s.sql)), 'the list was sent');
        for (const s of reads) await expectPlan(s.sql, s.params, { index }, { keep: only(index), bitmap: false }, true);
      });
    }
    await indexCheck(`GET /owners searched: the name and Tally group trigram indexes`, async () => {
      const { statements } = await sentBy(() => owners.listOwners(BOOK, { ...base, search: 'Owner rare' } as any));
      const list = captureOn(statements, OWNERS_TABLE, (s) => /ILIKE/.test(s.sql) && /LIMIT/.test(s.sql))[0];
      assert.ok(list, 'the search was sent');
      await expectPlan(list.sql, list.params, { index: ['collection_owners_name_trgm', 'collection_owners_tally_group_trgm'], sort: 'any' }, { keep: only('collection_owners_name_trgm', 'collection_owners_tally_group_trgm') });
    });
    // 0.2.0 9d: the receivables screen's owners, the active ones and the inactive ones still owed money; and one owner by its id
    await indexCheck(`GET /owners?withDues=true: the inactive owners with dues on customers_companyId_ownerId_dues_idx, then the list and its count on collection_owners_companyId_name_id_idx`, async () => {
      // Bindu (inactive) is given the inactive customer c7, who still owes 250; Deepa (inactive) has no customers
      await pg.query(`UPDATE customers SET "ownerId" = $1 WHERE id = $2`, [id('own-b'), CU.c7]);
      try {
        const { statements, answer } = await sentBy(() => owners.listOwners(BOOK, { ...base, withDues: true } as any));
        const active = (await idsBy(`SELECT id FROM collection_owners WHERE "companyId" = $1 AND active ORDER BY name, id`, [BOOK])).length;
        assert.deepStrictEqual(answer.items.filter((o: any) => !o.active).map((o: any) => o.name), ['Bindu'], 'an inactive owner only while a customer of it has a balance');
        assert.strictEqual(answer.pagination.totalItems, active + 1, 'every active owner, and Bindu');
        const owed = captureOn(statements, /EXISTS \(SELECT 1 FROM customers c/)[0];
        assert.ok(owed, 'the inactive owners with dues were read');
        await expectPlan(owed.sql, owed.params, { index: ['collection_owners_companyId_active_name_id_idx', 'customers_companyId_ownerId_dues_idx'], sort: 'any' }, { keep: only('collection_owners_companyId_active_name_id_idx', 'customers_companyId_ownerId_dues_idx') }, true);
        const reads = captureOn(statements, OWNERS_TABLE, (s) => /"active" = /.test(s.sql) && !/EXISTS/.test(s.sql));
        assert.ok(reads.some((s) => /ORDER BY/.test(s.sql) && /LIMIT/.test(s.sql)), 'the list was sent');
        for (const s of reads) await expectPlan(s.sql, s.params, { index: 'collection_owners_companyId_name_id_idx' }, { keep: only('collection_owners_companyId_name_id_idx'), bitmap: false }, true);
        const one = await owners.listOwners(BOOK, { ...base, id: id('own-d') } as any);
        assert.deepStrictEqual(one.items.map((o: any) => `${o.name}:${o.active}`), ['Deepa:false'], 'one owner by its id, inactive too');
      } finally {
        await pg.query(`UPDATE customers SET "ownerId" = $1 WHERE id = $2`, [OWN.rare, CU.c7]);
      }
    });
    await indexCheck(`the owner look-ups of an edit: the name by (companyId, nameKey), the Tally group by the hand-kept index in capitals`, async () => {
      // An edit's look-ups (a create sends the same with no owner to leave out, which fails: see the owner create check)
      const probe = await prisma.collectionOwner.create({ data: { companyId: BOOK, name: 'Plan probe', nameKey: nameKeyOf('Plan probe'), tallyGroup: 'PLAN PROBE' } });
      const { statements } = await sentBy(() => owners.updateOwner(SUP, BOOK, probe.id, { name: 'Plan probe two', tallyGroup: 'PLAN PROBE TWO' } as any));
      const name = captureOn(statements, /collection_owners/, (s) => /"nameKey" = /.test(s.sql))[0];
      const group = captureOn(statements, /collection_owners/, (s) => /upper\("tallyGroup"\)/.test(s.sql))[0];
      assert.ok(name && group, `both look-ups were sent: ${statements.map((s) => s.sql.slice(0, 120)).join(' | ')}`);
      await expectPlan(name.sql, name.params, { index: 'collection_owners_companyId_nameKey_key', sort: 'any' }, { keep: only('collection_owners_companyId_nameKey_key') });
      await expectPlan(group.sql, group.params, { index: 'collection_owners_companyId_tallyGroup_ci', sort: 'any' }, { keep: only('collection_owners_companyId_tallyGroup_ci') });
      await pg.query(`DELETE FROM customer_audit_logs WHERE "ownerId" = $1`, [probe.id]);
      await pg.query(`DELETE FROM collection_owners WHERE id = $1`, [probe.id]);
    });
    await indexCheck(`an owner's active customers (deactivation): an index of the owner`, async () => {
      const sql = 'SELECT COUNT(*) FROM customers WHERE "companyId" = $1 AND "ownerId" = $2 AND active';
      // As the old suite wrote it: either of the owner's two indexes serves it
      await expectPlan(sql, [BOOK, OWN.seven], { index: 'customers_companyId_active_ownerId_name_id_idx', sort: 'any' }, { keep: only('customers_companyId_active_ownerId_name_id_idx') });
      await expectPlan(sql, [BOOK, OWN.seven], { index: 'customers_companyId_ownerId_name_id_idx', sort: 'any' }, { keep: only('customers_companyId_ownerId_name_id_idx') });
    });

    // ================================================================== the lists (the paging audit, 24 Nov 2026), on a few rows
    interface Filter {
      query: object;
      sql: string;
      /** The sorts it takes; any other is 400 SORT_NOT_SUPPORTED. */
      sorts?: string[];
      /** The index meant for its statements, by sort and direction. */
      index: (sortBy: string, order: 'asc' | 'desc') => string;
      sort?: Expect['sort'];
    }
    interface List {
      name: string;
      table: string;
      /** The statements of the list itself, of those the call sends. */
      reads: RegExp;
      base: string;
      call: (companyId: string, over: object) => Promise<any>;
      sorts: Record<string, { column: string; type: 'instant' | 'date' | 'text' | 'number'; nullable?: boolean }>;
      filters: Record<string, Filter>;
      cursorField?: string;
      exactTotal?: boolean;
    }
    const by = (index: string) => () => index;
    const created = { createdAt: { column: 'createdAt', type: 'instant' as const } };
    const named = ['name'];
    const CUSTOMER_FILTERS = (active: boolean): Record<string, Filter> => ({
      'type HORECA': { query: { customerType: CustomerType.HORECA }, sql: `t."customerType" = 'HORECA'`, sorts: named, index: by(active ? 'customers_companyId_active_customerType_name_id_idx' : 'customers_companyId_customerType_name_id_idx') },
      'type WALKIN': { query: { customerType: CustomerType.WALKIN }, sql: `t."customerType" = 'WALKIN'`, sorts: named, index: by(active ? 'customers_companyId_active_customerType_name_id_idx' : 'customers_companyId_customerType_name_id_idx') },
      'channel LULU': { query: { channel: CustomerChannel.LULU }, sql: `t.channel = 'LULU'`, sorts: named, index: by(active ? 'customers_companyId_active_channel_name_id_idx' : 'customers_companyId_channel_name_id_idx') },
      'one owner': { query: { ownerId: OWN.seven }, sql: `t."ownerId" = '${OWN.seven}'`, sorts: named, index: by(active ? 'customers_companyId_active_ownerId_name_id_idx' : 'customers_companyId_ownerId_name_id_idx') },
      unassigned: { query: { ownerId: UNASSIGNED_OWNER }, sql: `t."ownerId" IS NULL AND t."sisterCompany" IS NULL`, sorts: named, index: by(active ? 'customers_unassigned_active_name_idx' : 'customers_unassigned_name_idx') },
    });
    const withInactive = (filters: Record<string, Filter>, inactive: Record<string, Filter>): Record<string, Filter> =>
      Object.fromEntries(Object.entries(filters).flatMap(([k, f]) => [[k, { ...f, sql: `t.active AND ${f.sql}` }], [`${k}, inactive ones too`, { ...inactive[k], query: { ...inactive[k].query, includeInactive: true } }]]));
    const OVERVIEW_BASE = `(t.active OR t."currentOutstanding" > 0)`;
    const OVERVIEW_INDEX: Record<string, string> = {
      'type HORECA': 'customers_listed_type_outstanding_idx',
      'type WALKIN': 'customers_listed_type_outstanding_idx',
      'channel LULU': 'customers_listed_channel_outstanding_idx',
      'one owner': 'customers_listed_owner_outstanding_idx',
      unassigned: 'customers_listed_unassigned_outstanding_idx',
    };
    const LISTS: List[] = [
      {
        name: 'GET /receivables/credit-notes',
        table: 'credit_notes',
        reads: /FROM "public"\."credit_notes"|FROM credit_notes n/,
        base: 'TRUE',
        call: (c, over) => notes.list(c, dto(ListCreditNotesQueryDto, over)),
        sorts: { ...created, issuedAt: { column: 'issuedAt', type: 'instant', nullable: true }, total: { column: 'total', type: 'number' } },
        filters: {
          none: {
            query: {},
            sql: 'TRUE',
            index: (sortBy, order) =>
              sortBy === 'total' ? 'credit_notes_companyId_total_id_idx' : sortBy === 'issuedAt' ? (order === 'desc' ? 'credit_notes_companyId_issuedAt_nulls_last_id_idx' : 'credit_notes_companyId_issuedAt_id_idx') : 'credit_notes_companyId_createdAt_id_idx',
          },
          'deleted in Tally': { query: { tally: 'REMOVED' }, sql: `t."tallyGone" = 'REMOVED'`, sorts: ['createdAt'], index: by('credit_notes_companyId_tallyGone_createdAt_id_idx') },
          'in Tally': { query: { tally: 'IN_TALLY' }, sql: `t."tallyGone" IS NULL AND t."cnNo" IS NOT NULL`, sorts: ['createdAt'], index: by('credit_notes_companyId_createdAt_id_idx') },
          'status ISSUED': { query: { status: ['ISSUED'] }, sql: `t.status = 'ISSUED'`, sorts: ['createdAt'], index: by('credit_notes_companyId_status_createdAt_id_idx') },
          'status AWAITING_APPROVAL': { query: { status: ['AWAITING_APPROVAL'] }, sql: `t.status = 'AWAITING_APPROVAL'`, sorts: ['createdAt'], index: by('credit_notes_companyId_status_createdAt_id_idx') },
          'two statuses': { query: { status: ['AWAITING_APPROVAL', 'REJECTED'] }, sql: `t.status IN ('AWAITING_APPROVAL', 'REJECTED')`, sorts: ['createdAt'], index: by('credit_notes_companyId_status_createdAt_id_idx') },
          'every status': { query: { status: ['AWAITING_APPROVAL', 'ISSUED', 'REJECTED', 'REVERSED'] }, sql: 'TRUE', sorts: ['createdAt'], index: by('credit_notes_companyId_status_createdAt_id_idx') },
          'kind GOODS_RETURN': { query: { kind: ['GOODS_RETURN'] }, sql: `t.kind = 'GOODS_RETURN'`, sorts: ['createdAt'], index: by('credit_notes_companyId_kind_createdAt_id_idx') },
          'two kinds': { query: { kind: ['ON_ACCOUNT', 'PRICE_CORRECTION'] }, sql: `t.kind IN ('ON_ACCOUNT', 'PRICE_CORRECTION')`, sorts: ['createdAt'], index: by('credit_notes_companyId_kind_createdAt_id_idx') },
          'a status and a kind': { query: { status: ['ISSUED'], kind: ['ON_ACCOUNT'] }, sql: `t.status = 'ISSUED' AND t.kind = 'ON_ACCOUNT'`, sorts: ['createdAt'], index: by('credit_notes_companyId_status_kind_createdAt_id_idx') },
          'two statuses and two kinds': {
            query: { status: ['REVERSED', 'REJECTED'], kind: ['GOODS_RETURN', 'PRICE_CORRECTION'] },
            sql: `t.status IN ('REVERSED', 'REJECTED') AND t.kind IN ('GOODS_RETURN', 'PRICE_CORRECTION')`,
            sorts: ['createdAt'],
            index: by('credit_notes_companyId_status_kind_createdAt_id_idx'),
          },
          'one customer': { query: { customerId: BIG }, sql: `t."customerId" = '${BIG}'`, sorts: ['createdAt'], index: by('credit_notes_customerId_createdAt_id_idx') },
          'one order': { query: { orderId: OR(5) }, sql: `t."orderId" = '${OR(5)}'`, index: by('credit_notes_orderId_idx'), sort: 'any' },
          'flag OPEN': { query: { flag: 'OPEN' }, sql: `t."hasGoods" AND t."inspectedAt" IS NOT NULL AND t."notReceivedQty" > 0 AND t.status = 'ISSUED' AND t."flagAckAt" IS NULL`, sorts: ['createdAt'], index: by('credit_notes_open_flags_idx') },
          'flag ACKNOWLEDGED': { query: { flag: 'ACKNOWLEDGED' }, sql: `t."hasGoods" AND t."inspectedAt" IS NOT NULL AND t."notReceivedQty" > 0 AND t."flagAckAt" IS NOT NULL`, sorts: ['createdAt'], index: by('credit_notes_acknowledged_flags_idx') },
        },
      },
      {
        name: 'GET /receivables/receipts',
        table: 'receipts',
        reads: /FROM "public"\."receipts"/,
        base: 'TRUE',
        call: (c, over) => receivables.listReceipts(c, dto(ListReceiptsQueryDto, over)),
        sorts: { ...created, receiptNo: { column: 'receiptNo', type: 'text', nullable: true } },
        filters: {
          none: {
            query: {},
            sql: 'TRUE',
            // By number newest first the unnumbered come last (0.2.0 step 4-3): receipts_companyId_receiptNo_nulls_last_id_idx; oldest first the unique key
            index: (sortBy, order) => (sortBy === 'receiptNo' ? (order === 'desc' ? 'receipts_companyId_receiptNo_nulls_last_id_idx' : 'receipts_companyId_receiptNo_id_idx') : 'receipts_companyId_createdAt_id_idx'),
            sort: 'incremental',
          },
          'deleted in Tally': { query: { tally: 'REMOVED' }, sql: `t."tallyGone" = 'REMOVED'`, sorts: ['createdAt'], index: by('receipts_companyId_tallyGone_createdAt_id_idx') },
          'in Tally': { query: { tally: 'IN_TALLY' }, sql: `t."tallyGone" IS NULL AND t."receiptNo" IS NOT NULL`, sorts: ['createdAt'], index: by('receipts_companyId_createdAt_id_idx') },
          'context COUNTER': { query: { context: [RECEIPT_CONTEXT.COUNTER] }, sql: `t.context = 'COUNTER'`, sorts: ['createdAt'], index: by('receipts_companyId_context_createdAt_id_idx') },
          'two contexts': { query: { context: [RECEIPT_CONTEXT.COLLECTION, RECEIPT_CONTEXT.DELIVERY] }, sql: `t.context IN ('COLLECTION', 'DELIVERY')`, sorts: ['createdAt'], index: by('receipts_companyId_context_createdAt_id_idx') },
          'one customer': { query: { customerId: BIG }, sql: `t."customerId" = '${BIG}'`, sorts: ['createdAt'], index: by('receipts_companyId_customerId_createdAt_id_idx') },
          "the walk-in customer's collections": { query: { customerId: WALKIN, context: [RECEIPT_CONTEXT.COLLECTION] }, sql: `t."customerId" = '${WALKIN}' AND t.context = 'COLLECTION'`, sorts: ['createdAt'], index: by('receipts_companyId_customerId_context_createdAt_id_idx') },
          'a customer and two contexts': { query: { customerId: BIG, context: [RECEIPT_CONTEXT.COLLECTION, RECEIPT_CONTEXT.DELIVERY] }, sql: `t."customerId" = '${BIG}' AND t.context IN ('COLLECTION', 'DELIVERY')`, sorts: ['createdAt'], index: by('receipts_companyId_customerId_context_createdAt_id_idx') },
          'one trip': { query: { tripId: TR.one }, sql: `t."tripId" = '${TR.one}'`, index: by('receipts_tripId_idx'), sort: 'any' },
          'one order': { query: { orderId: OR(3) }, sql: `t."orderId" = '${OR(3)}'`, index: by('receipts_orderId_context_key'), sort: 'any' },
        },
      },
      {
        name: 'GET /customers',
        table: 'customers',
        reads: /FROM "public"\."customers"/,
        base: 'TRUE',
        call: (c, over) => customers.searchCustomers(c, dto(SearchCustomersQueryDto, over)),
        sorts: { name: { column: 'name', type: 'text' }, code: { column: 'code', type: 'text' }, currentOutstanding: { column: 'currentOutstanding', type: 'number' }, ...created },
        filters: {
          ...withInactive(
            {
              none: {
                query: {},
                sql: 'TRUE',
                index: (s) => ({ name: 'customers_companyId_active_name_id_idx', code: 'customers_companyId_active_code_id_idx', currentOutstanding: 'customers_companyId_active_currentOutstanding_id_idx', createdAt: 'customers_companyId_active_createdAt_id_idx' })[s]!,
              },
              ...CUSTOMER_FILTERS(true),
            },
            {
              none: {
                query: {},
                sql: 'TRUE',
                index: (s) => ({ name: 'customers_companyId_name_id_idx', code: 'customers_companyId_code_key', currentOutstanding: 'customers_companyId_currentOutstanding_id_idx', createdAt: 'customers_companyId_createdAt_id_idx' })[s]!,
                sort: 'incremental',
              },
              ...CUSTOMER_FILTERS(false),
            },
          ),
          'the sister ledger': { query: { sisterCompany: OTHER }, sql: `t.active AND t."sisterCompany" = '${OTHER}'`, index: by('customers_companyId_sisterCompany_key'), sort: 'any' },
        },
      },
      {
        name: 'GET /receivables',
        table: 'customers',
        reads: /FROM customers c\s+WHERE/,
        base: 'TRUE',
        call: (c, over) => receivables.getOverview(c, dto(ReceivablesOverviewQueryDto, over)).then((r: any) => ({ ...r, items: r.items.map((i: any) => ({ ...i, id: i.customerId })) })),
        sorts: { currentOutstanding: { column: 'currentOutstanding', type: 'number' }, name: { column: 'name', type: 'text' } },
        filters: {
          none: { query: {}, sql: OVERVIEW_BASE, index: (s) => (s === 'name' ? 'customers_listed_name_idx' : 'customers_listed_outstanding_idx') },
          'none, inactive ones too': { query: { includeInactive: true }, sql: 'TRUE', index: (s) => (s === 'name' ? 'customers_companyId_name_id_idx' : 'customers_companyId_currentOutstanding_id_idx') },
          ...Object.fromEntries(Object.entries(CUSTOMER_FILTERS(true)).map(([k, f]) => [k, { query: f.query, sql: `${OVERVIEW_BASE} AND ${f.sql}`, sorts: ['currentOutstanding'], index: by(OVERVIEW_INDEX[k]) }])),
        },
      },
      {
        name: 'GET /customers/:id/open-bills',
        table: 'customer_bills',
        reads: /FROM customer_bills b/,
        base: `t."customerId" = '${BIG}' AND t.pending > 0`,
        call: (_c, over) => customers.getOpenBills(BOOK, BIG, dto(CustomerOpenBillsQueryDto, over)),
        sorts: { dueDate: { column: 'dueDate', type: 'date' }, billDate: { column: 'billDate', type: 'date' } },
        filters: { none: { query: {}, sql: 'TRUE', index: (s) => (s === 'billDate' ? 'customer_bills_customerId_billDate_id_open_idx' : 'customer_bills_customerId_dueDate_id_open_idx') } },
      },
      {
        name: 'GET /customers/:id/prices',
        table: 'customer_prices',
        reads: /FROM "public"\."customer_prices"|FROM customer_prices p/,
        base: `t."customerId" = '${BIG}' AND t.kind <> 'RULE'`,
        call: (c, over) => prices.list(c, BIG, dto(ListCustomerPricesQueryDto, over)).then((r: any) => ({ ...r, items: r.items.map((i: any) => ({ ...i, id: i.own?.id })) })),
        sorts: { updatedAt: { column: 'updatedAt', type: 'instant' }, itemId: { column: 'itemId', type: 'text' } },
        filters: {
          // By item: the unique key (customer-prices.service.ts: "one price an item, the unique key"); Prisma's kind IN (FIXED, PERCENT) is no proof of the partial own index's kind <> 'RULE'
          none: { query: {}, sql: 'TRUE', index: (s) => (s === 'itemId' ? 'customer_prices_companyId_customerId_itemId_key' : 'customer_prices_own_list_idx'), sort: 'incremental' },
          'one item': { query: { itemId: ITEM(2) }, sql: `t."itemId" = '${ITEM(2)}'`, index: by('customer_prices_companyId_customerId_itemId_key'), sort: 'any' },
        },
      },
    ];

    const COUNTED = /COUNT\(/;
    /** The total a numbered page says: counted to COUNT_CAP on the first; later the end it shows, or at least the rows seen so far. */
    const totalOf = (total: number, skip: number): [number, boolean] =>
      skip === 0 ? [Math.min(total, COUNT_CAP), total > COUNT_CAP] : total <= skip + LIMIT ? [total, false] : [skip + LIMIT + 1, true];
    const SQL_ORDER = (s: { column: string; nullable?: boolean }, order: string) => `t."${s.column}" ${order}${s.nullable ? ' NULLS LAST' : ''}, t.id ${order}`;
    const listSql = (l: List, filterSql: string) => `FROM ${l.table} t WHERE t."companyId" = '${BOOK}' AND ${l.base} AND ${filterSql}`;
    const iso = (v: any, type: string) => (v === null ? null : type === 'instant' ? new Date(v).toISOString() : type === 'date' ? `${v}T00:00:00.000Z` : String(v));

    for (const l of LISTS) {
      for (const [filterName, f] of Object.entries(l.filters)) {
        const total = Number((await rowAt(`SELECT count(*) AS n ${listSql(l, f.sql)}`)).n);
        for (const [sortBy, s] of Object.entries(l.sorts)) {
          if (f.sorts && !f.sorts.includes(sortBy)) {
            await check(`${l.name} [${filterName}] by ${sortBy}: 400 SORT_NOT_SUPPORTED`, () => refusedWith(l.call(BOOK, { ...f.query, sortBy }), 'SORT_NOT_SUPPORTED'));
            continue;
          }
          for (const order of ['desc', 'asc'] as const) {
            const label = `${l.name} [${filterName}] by ${sortBy} ${order} (${total})`;
            const index = f.index(sortBy, order);
            const column = s.type === 'date' ? `t."${s.column}"::text` : `t."${s.column}"`;
            const cursorAt = async (offset: number) => {
              const r = await rowAt(`SELECT t.id, ${column} AS v ${listSql(l, f.sql)} ORDER BY ${SQL_ORDER(s, order)} OFFSET ${offset} LIMIT 1`);
              return { [l.cursorField ?? 'cursor']: encodeCursor({ value: iso(r.v, s.type), id: r.id }, sortBy, order) };
            };
            const middle = Math.floor(total / 2);
            const positions: [string, object, number][] = [['first page', {}, 0]];
            if (total > LIMIT) positions.push(['page 2', { page: 2 }, LIMIT]);
            if (total > 1) positions.push(['after a cursor', await cursorAt(middle - 1), middle]);
            // The statements of each position: the list's own, read by the index meant (by key, the page of several branches)
            await indexCheck(`${label}: ${index}${f.sort === 'any' ? '' : ', no sort'} (custom and generic plans, first page and after a cursor)`, async () => {
              assert.ok(total > 0, 'no rows to list');
              for (const [position, over] of positions.filter(([p]) => p !== 'page 2')) {
                const { statements } = await sentBy(() => l.call(BOOK, { ...f.query, sortBy, sortOrder: order, ...over })).catch((err) => {
                  throw new Error(`${position}: the call failed: ${err.message}`);
                });
                const reads = statements.filter((x) => l.reads.test(x.sql) && !/"id" IN \(/.test(x.sql));
                assert.ok(reads.length > 0, `${position}: no statement of the list:\n${statements.map((x) => x.sql.slice(0, 200)).join('\n')}`);
                for (const x of reads) {
                  // A unique key without the id (receiptNo, code): the rows of the cursor's own value are one row at most, sorted
                  const oneRow = index.endsWith('_key') && new RegExp(`"${s.column}" = \\$\\d+`).test(x.sql);
                  try {
                    await expectPlan(x.sql, x.params, { index, sort: oneRow ? 'any' : f.sort }, { keep: only(index), bitmap: false }, true);
                  } catch (err: any) {
                    throw new Error(`${position}: ${err.message}\n      params ${JSON.stringify(x.params).slice(0, 300)}`);
                  }
                }
              }
            });
            await check(`${label}: each page is the table's own rows in order, with nextCursor and its total`, async () => {
              for (const [position, over, from] of positions) {
                const { statements, answer } = await sentBy(() => l.call(BOOK, { ...f.query, sortBy, sortOrder: order, ...over })).catch((err) => {
                  throw new Error(`${position}: the call failed: ${err.message}`);
                });
                const want = await idsBy(`SELECT t.id ${listSql(l, f.sql)} ORDER BY ${SQL_ORDER(s, order)} OFFSET ${from} LIMIT ${LIMIT}`);
                assert.deepStrictEqual(answer.items.map((i: any) => i.id), want, `${position}: the rows`);
                assert.strictEqual(answer.nextCursor === null, from + LIMIT >= total, `${position}: nextCursor`);
                if ((l.cursorField ?? 'cursor') in over) assert.strictEqual(answer.pagination.totalItems, null, `${position}: no total on the cursor path`);
                else {
                  const [items, capped] = l.exactTotal ? [total, false] : totalOf(total, from);
                  assert.strictEqual(answer.pagination.totalItems, items, `${position}: totalItems`);
                  assert.strictEqual(answer.pagination.totalCapped ?? false, capped, `${position}: totalCapped`);
                }
                if (position !== 'first page') assert.ok(!statements.some((x) => l.reads.test(x.sql) && COUNTED.test(x.sql)) || l.exactTotal, `${position}: only the first page counts`);
              }
            });
          }
        }
      }
      await check(`${l.name}: a page past the first ${MAX_SKIP} rows is 400 USE_CURSOR`, () => refusedWith(l.call(BOOK, { page: Math.floor(MAX_SKIP / LIMIT) + 2 }), 'USE_CURSOR'));
      await check(`${l.name}: a cursor of another sort, or whose value is not the sort's, is 400 INVALID_CURSOR`, async () => {
        for (const [sortBy, s] of Object.entries(l.sorts)) {
          const bad = s.type === 'text' ? [5, ...(s.nullable ? [] : [null])] : s.type === 'number' ? ['abc', '1e5', null] : ['not a date', 5, ...(s.nullable ? [] : [null])];
          for (const value of bad) await refusedWith(l.call(BOOK, { sortBy, sortOrder: 'desc', [l.cursorField ?? 'cursor']: encodeCursor({ value: value as any, id: NIL }, sortBy, 'desc') }), 'INVALID_CURSOR');
          await refusedWith(l.call(BOOK, { sortBy, sortOrder: 'desc', [l.cursorField ?? 'cursor']: encodeCursor({ value: '2026-01-01T00:00:00.000Z', id: NIL }, 'other', 'desc') }), 'INVALID_CURSOR');
        }
      });
    }

    // Full walks: every row once, in the table's order (pages of 2)
    const sameRows = (got: unknown[], want: unknown[]) => assert.deepStrictEqual(got, want);
    const walk = async (call: (over: object) => Promise<any>, want: string[], limit = 2, field = 'cursor') => {
      const got: string[] = [];
      let cursor: string | null = null;
      do {
        const page: any = await call({ limit, ...(cursor ? { [field]: cursor } : {}) });
        got.push(...page.items.map((i: any) => i.id));
        cursor = page.nextCursor;
        if (got.length > 200) throw new Error('the walk does not end');
      } while (cursor);
      sameRows(got, want);
    };
    const listOf = (name: string) => LISTS.find((l) => l.name === name)!;
    for (const [name, over, filterSql, column] of [
      ['GET /receivables/credit-notes', { sortBy: 'createdAt', sortOrder: 'desc' }, 'TRUE', 'createdAt'],
      ['GET /receivables/credit-notes', { sortBy: 'issuedAt', sortOrder: 'asc' }, 'TRUE', 'issuedAt'],
      ['GET /receivables/credit-notes', { sortBy: 'issuedAt', sortOrder: 'desc' }, 'TRUE', 'issuedAt'],
      ['GET /receivables/credit-notes', { sortBy: 'createdAt', sortOrder: 'asc', status: ['REJECTED', 'REVERSED'], kind: ['GOODS_RETURN', 'PRICE_CORRECTION'] }, `t.status IN ('REJECTED', 'REVERSED') AND t.kind IN ('GOODS_RETURN', 'PRICE_CORRECTION')`, 'createdAt'],
      ['GET /receivables/receipts', { sortBy: 'createdAt', sortOrder: 'desc' }, 'TRUE', 'createdAt'],
      ['GET /receivables/receipts', { sortBy: 'receiptNo', sortOrder: 'desc' }, 'TRUE', 'receiptNo'],
      ['GET /receivables/receipts', { sortBy: 'receiptNo', sortOrder: 'asc' }, 'TRUE', 'receiptNo'],
      ['GET /receivables/receipts', { sortBy: 'createdAt', sortOrder: 'asc', context: ['COLLECTION', 'DELIVERY'] }, `t.context IN ('COLLECTION', 'DELIVERY')`, 'createdAt'],
      ['GET /customers', { sortBy: 'name', sortOrder: 'asc' }, 't.active', 'name'],
      ['GET /customers', { sortBy: 'currentOutstanding', sortOrder: 'desc', includeInactive: true }, 'TRUE', 'currentOutstanding'],
      ['GET /receivables', { sortBy: 'currentOutstanding', sortOrder: 'desc' }, OVERVIEW_BASE, 'currentOutstanding'],
      ['GET /receivables', { sortBy: 'name', sortOrder: 'asc' }, OVERVIEW_BASE, 'name'],
    ] as [string, { sortOrder: string; [k: string]: unknown }, string, string][]) {
      const l = listOf(name);
      await check(`a full walk by cursor of ${name} ${JSON.stringify(over)} gives exactly the table's rows`, async () => {
        const want = await idsBy(`SELECT t.id FROM ${l.table} t WHERE t."companyId" = '${BOOK}' AND ${l.base} AND ${filterSql} ORDER BY t."${column}" ${over.sortOrder}${column === 'issuedAt' || column === 'receiptNo' ? ' NULLS LAST' : ''}, t.id ${over.sortOrder}`);
        await walk((page) => l.call(BOOK, { ...over, ...page }), want);
      });
    }
    for (const sortBy of ['dueDate', 'billDate']) {
      await check(`GET /customers/:id/open-bills: a full walk by cursor of one customer's open bills by ${sortBy} gives exactly the table's rows`, async () => {
        const l = listOf('GET /customers/:id/open-bills');
        const want = await idsBy(`SELECT t.id FROM customer_bills t WHERE ${l.base} ORDER BY t."${sortBy}" ASC, t.id ASC`);
        await walk((page) => l.call(BOOK, { sortBy, sortOrder: 'asc', ...page }), want, 2);
      });
    }

    // The credit-note summary: the first page only, exact (capping needs more than COUNT_CAP notes: size, left out)
    await check('the credit-note summary: the first page only, exact; with one filter and several; null on page 2 and after a cursor', async () => {
      const summary = async (over: object) => (await notes.list(BOOK, dto(ListCreditNotesQueryDto, over))).summary;
      const want = async (where: string) => {
        const r = await rowAt(`SELECT count(*)::int AS n, COALESCE(SUM(total), 0)::float8 AS s FROM credit_notes t WHERE "companyId" = $1 AND ${where}`, [BOOK]);
        return { count: r.n, total: r.s, capped: false };
      };
      assert.deepStrictEqual(await summary({}), await want('TRUE'));
      assert.deepStrictEqual(await summary({ sortOrder: 'asc' }), await want('TRUE'));
      assert.deepStrictEqual(await summary({ status: ['ISSUED'] }), await want(`status = 'ISSUED'`));
      assert.deepStrictEqual(await summary({ status: ['REJECTED', 'REVERSED'] }), await want(`status IN ('REJECTED', 'REVERSED')`));
      assert.deepStrictEqual(await summary({ kind: ['ON_ACCOUNT'] }), await want(`kind = 'ON_ACCOUNT'`));
      assert.deepStrictEqual(await summary({ customerId: RARE }), await want(`"customerId" = '${RARE}'`));
      const open = `"hasGoods" AND "inspectedAt" IS NOT NULL AND "notReceivedQty" > 0 AND status = 'ISSUED' AND "flagAckAt" IS NULL`;
      assert.deepStrictEqual(await summary({ flag: 'OPEN' }), await want(open));
      assert.deepStrictEqual(await summary({ flag: 'OPEN', customerId: RARE }), { count: 0, total: 0, capped: false });
      assert.strictEqual(await summary({ page: 2 }), null);
      const first = await notes.list(BOOK, dto(ListCreditNotesQueryDto, {}));
      assert.strictEqual(await summary({ cursor: first.nextCursor }), null);
    });

    // The invoices that can take a note (order-sales' view, a stand-in here: only the pages and totals are this service's)
    await check('GET /receivables/credit-notes/invoices: each page is the creditable invoices in order, the undated last, with its total; 400 USE_CURSOR and INVALID_CURSOR', async () => {
      const where = `company_id = '${BOOK}' AND creditable`;
      const order = 'invoiced_at DESC NULLS LAST, order_id DESC';
      const total = Number((await rowAt(`SELECT count(*) AS n FROM v_creditable_invoices WHERE ${where}`)).n);
      const cursorAt = async (offset: number) => {
        const r = await rowAt(`SELECT order_id, invoiced_at FROM v_creditable_invoices WHERE ${where} ORDER BY ${order} OFFSET ${offset} LIMIT 1`);
        return { cursor: encodeCursor({ value: r.invoiced_at?.toISOString() ?? null, id: r.order_id }, 'invoicedAt', 'desc') };
      };
      for (const [position, over, from] of [['first', {}, 0], ['page 2', { page: 2 }, LIMIT], ['after a cursor', await cursorAt(2), 3], ['into the undated', await cursorAt(total - 2), total - 1]] as [string, object, number][]) {
        const answer: any = await notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, over));
        assert.deepStrictEqual(answer.items.map((i: any) => i.id), (await pg.query(`SELECT order_id FROM v_creditable_invoices WHERE ${where} ORDER BY ${order} OFFSET ${from} LIMIT ${LIMIT}`)).rows.map((r) => r.order_id), position);
        if ('cursor' in over) assert.strictEqual(answer.pagination.totalItems, null);
        else assert.deepStrictEqual([answer.pagination.totalItems, answer.pagination.totalCapped], totalOf(total, from), position);
      }
      await refusedWith(notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, { page: Math.floor(MAX_SKIP / LIMIT) + 2 })), 'USE_CURSOR');
      await refusedWith(notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, { cursor: encodeCursor({ value: 'tomorrow', id: NIL }, 'invoicedAt', 'desc') })), 'INVALID_CURSOR');
    });
    await check('GET /receivables/credit-notes/invoices by cursor, a whole book: every invoice once, the undated last', async () => {
      const want = (await pg.query(`SELECT order_id AS id FROM v_creditable_invoices WHERE company_id = $1 AND creditable ORDER BY invoiced_at DESC NULLS LAST, order_id DESC`, [BOOK])).rows.map((r) => r.id);
      await walk((page) => notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, page)), want);
    });

    // ------------------------------------------------------------------ the running ledger
    const ledgerOf = (customerId: string, over: object): Promise<any> => customers.getLedger(BOOK, customerId, dto(CustomerLedgerQueryDto, over));
    /** The whole ledger as it is defined, one window over every move. day: the business date of the move. */
    const ledgerSql = async (customerId: string, order: 'asc' | 'desc' = 'asc', offset = 0, take = 1_000_000) =>
      (
        await pg.query(
          `WITH moves AS (
             SELECT COALESCE(b."billedAt", b."billDate"::timestamp AT TIME ZONE $2) AS at, 'OPENING_BILL' AS kind, b.id::text AS id, b.amount FROM customer_bills b WHERE b."customerId" = $1 AND b."orderId" IS NULL
             UNION ALL SELECT r."createdAt", 'RECEIPT', r.id::text, -r.total FROM receipts r WHERE r."customerId" = $1
             UNION ALL SELECT r."reversedAt", 'RECEIPT', r.id || ':reversal', r.total FROM receipts r WHERE r."customerId" = $1 AND r."reversedAt" IS NOT NULL
             UNION ALL SELECT n."issuedAt", 'CREDIT_NOTE', n.id::text, -n.total FROM credit_notes n WHERE n."customerId" = $1 AND n.status IN ('ISSUED', 'REVERSED')
             UNION ALL SELECT n."issuedAt", 'CASH_REFUND', n.id || ':refund', n.total FROM credit_notes n WHERE n."customerId" = $1 AND n.status IN ('ISSUED', 'REVERSED') AND n."refundCash"
             UNION ALL SELECT n."reversedAt", 'CREDIT_NOTE', n.id || ':reversal', n.total FROM credit_notes n WHERE n."customerId" = $1 AND n.status = 'REVERSED'
             UNION ALL SELECT n."reversedAt", 'CASH_REFUND', n.id || ':refund-reversal', -n.total FROM credit_notes n WHERE n."customerId" = $1 AND n.status = 'REVERSED' AND n."refundCash"
             UNION ALL SELECT o.invoiced_at, 'INVOICE', o.order_id::text, o.grand_total FROM v_customer_invoices o WHERE o.customer_id = $1 AND o.amount_received + o.credit_amount >= o.grand_total - 0.005)
           SELECT kind, id, at, (at AT TIME ZONE $2)::date::text AS day, SUM(amount) OVER (ORDER BY at, kind COLLATE "C", id COLLATE "C")::float8 AS balance, (COUNT(*) OVER ())::int AS entries FROM moves
            ORDER BY at ${order}, kind COLLATE "C" ${order}, id COLLATE "C" ${order} OFFSET ${offset} LIMIT ${take}`,
          [customerId, BUSINESS_ZONE],
        )
      ).rows as { kind: string; id: string; at: Date; day: string; balance: number; entries: number }[];
    const bare = (r: any) => ({ id: r.id, kind: r.kind, balance: r.balance });
    const ledgerCursor = (p: { at: Date; kind: string; id: string }, order: 'asc' | 'desc') => encodeCursor({ value: p.at.toISOString(), id: `${p.kind}:${p.id}` }, 'ledger', order);
    // Each source of the ledger on its own index of the customer (opening bills, receipts, reversed receipts, notes issued, refunds, reversals)
    const LEDGER_INDEXES = ['customer_bills_customerId_opening_idx', 'receipts_companyId_customerId_createdAt_id_idx', 'receipts_customerId_reversedAt_idx', 'credit_notes_customerId_issuedAt_idx', 'credit_notes_customerId_refund_idx', 'credit_notes_customerId_reversedAt_idx', 'credit_notes_customerId_refund_reversed_idx'];
    const LEDGER_KEEP = {
      customer_bills: ['customer_bills_pkey', 'customer_bills_customerId_opening_idx'],
      // 0.2.0 piece 13a: a reversed receipt, at its reversal, on the partial index of the reversed by customer
      receipts: ['receipts_pkey', 'receipts_companyId_customerId_createdAt_id_idx', 'receipts_customerId_reversedAt_idx'],
      credit_notes: ['credit_notes_pkey', 'credit_notes_customerId_issuedAt_idx', 'credit_notes_customerId_refund_idx', 'credit_notes_customerId_reversedAt_idx', 'credit_notes_customerId_refund_reversed_idx'],
    };
    // 0.2.0 Q2: a balance is currentOutstanding less what moved after it, so the ledger's total must be BIG's outstanding, as it is in the
    // service (every move changes both). The fixture's round figure is put back after the ledger's checks
    const outstandingBefore = (await rowAt(`SELECT "currentOutstanding"::text AS o FROM customers WHERE id = $1`, [BIG])).o as string;
    await pg.query(`UPDATE customers SET "currentOutstanding" = $2::numeric WHERE id = $1`, [BIG, (await ledgerSql(BIG, 'desc', 0, 1))[0].balance.toFixed(2)]);
    await indexCheck(`the running ledger's page: each source on its own index of the customer (opening bills, receipts, reversed receipts, notes issued, refunds, reversals)`, async () => {
      const { statements } = await sentBy(() => ledgerOf(BIG, { entriesOrder: 'asc' }));
      const page = statements.filter((x) => /m\.kind COLLATE/.test(x.sql));
      assert.ok(page.length >= 1, `the page was sent:\n${statements.map((x) => x.sql.slice(0, 160)).join('\n')}`);
      for (const x of page) await expectPlan(x.sql, x.params, { index: LEDGER_INDEXES, sort: 'any' }, { keep: LEDGER_KEEP });
    });
    await indexCheck(`the running ledger's balance (0.2.0 Q2): what moved after a window's end, from a window's start, or after a cursor made by hand, each source on its own index of the customer; a page from the start, or after a cursor that carries its balance, sums nothing`, async () => {
      const whole = await ledgerSql(BIG);
      const mid = whole[whole.length >> 1];
      const runs: [string, object][] = [
        ['newest first to a day', { entriesOrder: 'desc', to: mid.day }],
        ['oldest first from a day', { entriesOrder: 'asc', from: mid.day }],
        ['oldest first after a bare cursor', { entriesOrder: 'asc', cursor: ledgerCursor(mid, 'asc') }],
        ['newest first after a bare cursor', { entriesOrder: 'desc', cursor: ledgerCursor(mid, 'desc') }],
      ];
      for (const [label, over] of runs) {
        const { statements } = await sentBy(() => ledgerOf(BIG, over));
        const sums = statements.filter((x) => /SUM\(m\.amount\)/.test(x.sql));
        assert.strictEqual(sums.length, 1, `${label}: one sum of the customer's moves`);
        await expectPlan(sums[0].sql, sums[0].params, { index: LEDGER_INDEXES, sort: 'any' }, { keep: LEDGER_KEEP });
        assert.strictEqual(statements.filter((x) => /SUM\(grand_total\)/.test(x.sql)).length, 1, `${label}: one sum of its invoices`);
      }
      for (const order of ['asc', 'desc'] as const) {
        const first = await ledgerOf(BIG, { entriesOrder: order, limit: 2 });
        const fromStart = await sentBy(() => ledgerOf(BIG, { entriesOrder: order, limit: 2 }));
        const carried = await sentBy(() => ledgerOf(BIG, { entriesOrder: order, limit: 2, cursor: first.nextCursor }));
        for (const [label, { statements }] of [['the first page', fromStart], ['a carried cursor', carried]] as const) {
          assert.ok(!statements.some((x) => /SUM\(m\.amount\)|SUM\(grand_total\)/.test(x.sql)), `${order}, ${label}: no sum of history`);
        }
      }
    });
    for (const order of ['asc', 'desc'] as const) {
      await check(`the running ledger, ${order}: the rows of a page, first, half way and last (a cursor made by hand, with no balance), with the balances of the whole`, async () => {
        const [{ entries }] = await ledgerSql(BIG, order, 0, 1);
        assert.ok(entries > 6, `${entries} entries`);
        for (const [position, from] of [['first', 0], ['half way', entries >> 1], ['last', entries - 2]] as [string, number][]) {
          const slice = await ledgerSql(BIG, order, Math.max(0, from - 1), LIMIT + 1);
          const p = from > 0 ? slice.shift() : undefined;
          const answer = await ledgerOf(BIG, { entriesOrder: order, ...(p ? { cursor: ledgerCursor(p, order) } : {}) });
          assert.deepStrictEqual(answer.entries.map(bare), slice.slice(0, LIMIT).map(bare), position);
        }
      });
    }
    await check('the running ledger by cursor, both ways, through a whole customer: every entry once, with its balance (carried by the cursor)', async () => {
      const whole = await ledgerSql(BIG);
      for (const order of ['asc', 'desc'] as const) {
        const got: any[] = [];
        const openings: number[] = [];
        let cursor: string | null = null;
        do {
          const page: any = await ledgerOf(BIG, { entriesOrder: order, limit: 2, ...(cursor ? { cursor } : {}) });
          got.push(...page.entries.map(bare));
          openings.push(page.openingBalance);
          cursor = page.nextCursor;
          if (got.length > 200) throw new Error('the walk does not end');
        } while (cursor);
        assert.deepStrictEqual(got, (order === 'asc' ? whole : [...whole].reverse()).map(bare), order);
        // openingBalance: the balance before each page's oldest entry
        const before = (i: number) => (i > 0 ? whole[i - 1].balance : 0);
        const want = order === 'asc' ? openings.map((_, p) => before(p * 2)) : openings.map((_, p) => before(Math.max(0, whole.length - 2 * (p + 1))));
        assert.deepStrictEqual(openings, want, `${order}: openingBalance`);
      }
    });
    await check('the running ledger in a window: from a day oldest first, to a day newest first, each walked by cursor, with the balances of the whole', async () => {
      const whole = await ledgerSql(BIG);
      const days = [...new Set(whole.map((r) => r.day))];
      assert.ok(days.length >= 3, `${days.length} days`);
      const day = days[days.length >> 1];
      const walk = async (over: object) => {
        const got: any[] = [];
        let opening: number | null = null;
        let cursor: string | null = null;
        do {
          const page: any = await ledgerOf(BIG, { ...over, limit: 2, ...(cursor ? { cursor } : {}) });
          opening ??= page.openingBalance;
          got.push(...page.entries.map(bare));
          cursor = page.nextCursor;
          if (got.length > 200) throw new Error('the walk does not end');
        } while (cursor);
        return { got, opening };
      };
      const fromIt = whole.filter((r) => r.day >= day);
      const asc = await walk({ entriesOrder: 'asc', from: day });
      assert.deepStrictEqual(asc.got, fromIt.map(bare), 'from');
      const firstAt = whole.indexOf(fromIt[0]);
      assert.strictEqual(asc.opening, firstAt > 0 ? whole[firstAt - 1].balance : 0, 'from: the balance before the window');
      const upToIt = whole.filter((r) => r.day <= day);
      const desc = await walk({ entriesOrder: 'desc', to: day });
      assert.deepStrictEqual(desc.got, [...upToIt].reverse().map(bare), 'to');
    });
    await check('the running ledger (0.2.0 A3): the first page carries the summary; a cursor page the entries, the summary left out (2a-2); the open bills are their own route', async () => {
      const first = await ledgerOf(BIG, { limit: 2 });
      assert.strictEqual(first.summaryIncluded, true);
      const billsTotal = Number((await rowAt(`SELECT count(*)::int AS n FROM customer_bills WHERE "customerId" = $1 AND pending > 0`, [BIG])).n);
      assert.deepStrictEqual([first.openBillsTotal, first.openBills.length, first.customer.standing.billsTotal], [billsTotal, billsTotal, billsTotal]);
      assert.ok(first.customer.standing.bills.length === Math.min(billsTotal, 20), 'the customer shows its most overdue bills');
      assert.ok(!('items' in first) && !('pagination' in first) && !('billsNextCursor' in first), 'no open bills list on the ledger');
      const { statements, answer: next } = await sentBy(() => ledgerOf(BIG, { limit: 2, cursor: first.nextCursor }));
      assert.deepStrictEqual(
        [next.summaryIncluded, ...['credits', 'creditOnAccount', 'openBills', 'openBillsTotal', 'buckets', 'awaitingCollection'].map((k) => k in next), 'bills' in next.customer.standing],
        [false, false, false, false, false, false, false, false],
      );
      assert.strictEqual(next.customer.standing.billsTotal, billsTotal, 'the figures still');
      assert.ok(!statements.some((x) => /CROSS JOIN LATERAL|"billDate", id LIMIT|"onAccount" > 0|NOT \(amount_received/.test(x.sql)), `a cursor page reads no bill, credit or awaiting invoice:\n${statements.map((x) => x.sql.slice(0, 120)).join('\n')}`);
    });
    await pg.query(`UPDATE customers SET "currentOutstanding" = $2::numeric WHERE id = $1`, [BIG, outstandingBefore]);

    // ------------------------------------------------------------------ office cash
    const bookSql = async (companyId: string, offset = 0, take = 1_000_000) =>
      (await pg.query(`SELECT id, SUM("cashIn" - "cashOut") OVER (ORDER BY at, seq)::float8 AS balance, at, seq::text AS seq FROM office_cash_entries e WHERE "companyId" = $1 ORDER BY e.at DESC, e.seq DESC OFFSET ${offset} LIMIT ${take}`, [companyId])).rows as { id: string; balance: number; at: Date; seq: string }[];
    const OFFICE_INDEX = 'office_cash_entries_companyId_at_seq_idx';
    await indexCheck(`GET /office-cash/entries: the first page and a page after a cursor on ${OFFICE_INDEX}, no sort`, async () => {
      const first = await sentBy(() => office.entries(BOOK, { limit: LIMIT } as any));
      const [last, after] = await bookSql(BOOK, 4, 2);
      const cursor = encodeCursor({ value: last.at.toISOString(), id: `${last.seq}:${after.balance.toFixed(2)}` }, 'at', 'desc');
      const next = await sentBy(() => office.entries(BOOK, { limit: LIMIT, cursor } as any));
      const reads = [...first.statements, ...next.statements].filter((x) => /FROM office_cash_entries e/.test(x.sql) && /ORDER BY e\.at DESC/.test(x.sql));
      assert.strictEqual(reads.length, 2, `${reads.length} pages read`);
      for (const x of reads) await expectPlan(x.sql, x.params, { index: OFFICE_INDEX }, { keep: only(OFFICE_INDEX), bitmap: false }, true);
    });
    await check('GET /office-cash/entries: a page is its own lines at any depth, with the balances of the whole book; the overview its first lines', async () => {
      const whole = await bookSql(BOOK);
      let page: any = await office.entries(BOOK, { limit: LIMIT } as any);
      assert.deepStrictEqual(page.items.map((i: any) => [i.id, i.balance]), whole.slice(0, LIMIT).map((r) => [r.id, r.balance]));
      const overview: any = await office.overview(BOOK);
      assert.deepStrictEqual(overview.rows.map((i: any) => [i.id, i.balance]), whole.slice(0, overview.rows.length).map((r) => [r.id, r.balance]));
      for (const from of [whole.length >> 1, whole.length - 2]) {
        const [last, ...after] = await bookSql(BOOK, from - 1, LIMIT + 1);
        const cursor = encodeCursor({ value: last.at.toISOString(), id: `${last.seq}:${after[0].balance.toFixed(2)}` }, 'at', 'desc');
        page = await office.entries(BOOK, { limit: LIMIT, cursor } as any);
        assert.deepStrictEqual(page.items.map((i: any) => [i.id, i.balance]), after.map((r) => [r.id, r.balance]), `from ${from}`);
      }
      const atTen = whole[2].at.toISOString();
      for (const bad of ['5', '5:', '5:1', '5:1.5', 'x:1.00', '9223372036854775808:1.00', '5:1.00;', `5:${'9'.repeat(13)}.00`]) await refusedWith(office.entries(BOOK, { limit: 5, cursor: encodeCursor({ value: atTen, id: bad }, 'at', 'desc') } as any), 'INVALID_CURSOR');
      await refusedWith(office.entries(BOOK, { limit: 5, cursor: encodeCursor({ value: 'noon', id: '5:1.00' }, 'at', 'desc') } as any), 'INVALID_CURSOR');
    });
    await check('GET /office-cash/entries by cursor, a whole book: every line once, newest first, each with its balance', async () => {
      const whole = await bookSql(BOOK);
      const got: any[] = [];
      let cursor: string | null = null;
      do {
        const page: any = await office.entries(BOOK, { limit: 2, ...(cursor ? { cursor } : {}) } as any);
        got.push(...page.items.map((i: any) => [i.id, i.balance]));
        cursor = page.nextCursor;
        if (got.length > 200) throw new Error('the walk does not end');
      } while (cursor);
      sameRows(got, whole.map((r) => [r.id, r.balance]));
    });
    // analytics' office cash report (as the old suite wrote it, after analytics' report): the same rows and balances as v_analytics_office_cash_entries
    const OFFICE_CASH_REPORT = `
      WITH since AS (
        SELECT l.*, b.balance - COALESCE(SUM(l.cash_in - l.cash_out) OVER (ORDER BY l.at DESC, l.seq DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS balance
          FROM v_analytics_office_cash_lines l JOIN v_analytics_office_cash_balance b ON b.company_id = l.company_id
         WHERE l.company_id = $1 AND l.at >= $4::timestamptz)
      SELECT 'open' AS row_id, NULL::timestamptz AS at, NULL::bigint AS seq,
             COALESCE((SELECT s.balance FROM since s WHERE s.date < $2::date ORDER BY s.at DESC, s.seq DESC LIMIT 1),
                      (SELECT balance FROM v_analytics_office_cash_balance WHERE company_id = $1) - COALESCE((SELECT SUM(cash_in - cash_out) FROM since), 0)) AS balance
      UNION ALL
      SELECT s.entry_id::text, s.at, s.seq, s.balance FROM since s WHERE s.date >= $2::date AND s.date <= $3::date
      ORDER BY at NULLS FIRST, seq LIMIT 100`;
    await check('the office cash report by lines and balance gives the same rows and balances as v_analytics_office_cash_entries, as the reader role', async () => {
      const entries = `
        SELECT 'open' AS row_id, NULL::timestamptz AS at, NULL::bigint AS seq, COALESCE((SELECT e.balance FROM v_analytics_office_cash_entries e WHERE e.company_id = $1 AND e.date < $2::date ORDER BY e.at DESC, e.seq DESC LIMIT 1), 0) AS balance
        UNION ALL SELECT entry_id::text, at, seq, balance FROM v_analytics_office_cash_entries WHERE company_id = $1 AND date >= $2::date AND date <= $3::date ORDER BY at NULLS FIRST, seq LIMIT 100`;
      const dates = (await pg.query(`SELECT date::text AS d FROM office_cash_entries WHERE "companyId" = $1 ORDER BY at`, [BOOK])).rows.map((r) => r.d as string);
      for (const [from, to] of [[dates[2], dates[5]], [dates[0], dates[0]], [dates[7], dates[9]]]) {
        const since = startOfBusinessDay(from).toISOString();
        const rowsOf = async (sql: string, params: unknown[]) => (await asReader(sql, params)).map((r: any) => ({ ...r, balance: Number(r.balance) }));
        assert.deepStrictEqual(await rowsOf(OFFICE_CASH_REPORT, [BOOK, from, to, since]), await rowsOf(entries, [BOOK, from, to]), from);
      }
    });

    // ------------------------------------------------------------------ the counter, open bills, payments, the overview's cursor path
    const someDay = (await rowAt(`SELECT (max("createdAt") AT TIME ZONE '${BUSINESS_ZONE}')::date::text AS d FROM receipts WHERE "companyId" = $1`, [BOOK])).d as string;
    /** The statements of a call that match, each on the index meant for it; any other statement of those tables is a finding. */
    const statementsUse = async (label: string, run: () => Promise<unknown>, expected: [RegExp, Expect, PlanOpts?][], tables: RegExp) => {
      const { statements } = await sentBy(run);
      const reads = statements.filter((x) => tables.test(x.sql));
      assert.ok(reads.length > 0, `${label}: nothing sent`);
      const problems: string[] = [];
      for (const x of reads) {
        const hit = expected.find(([re]) => re.test(x.sql));
        const keepOf = (e: Expect): PlanOpts => ({ keep: only(...[e.index].flat()) });
        try {
          if (!hit) throw new Error('a statement with no expectation');
          await expectPlan(x.sql, x.params, hit[1], hit[2] ?? keepOf(hit[1]));
        } catch (err: any) {
          // With every index there, for the report
          const plan = await planOf(x.sql, x.params).catch((e) => ({ 'Node Type': `(not planned: ${e.message})` }) as PlanNode);
          problems.push(`${err.message.split('\n')[0]}\n${x.sql.replace(/\s+/g, ' ').slice(0, 900)}\n  params ${JSON.stringify(x.params).slice(0, 200)}\n  with every index:\n${describe(plan)}`);
        }
      }
      assert.deepStrictEqual(problems, [], `${label}:\n${problems.join('\n\n')}`);
    };
    await indexCheck(`GET /counter/day: the day's receipts, the trips whose cash is held, the day's handovers, each on its own index`, () =>
      statementsUse(
        'counter day',
        () => counter.getDay(BOOK, someDay),
        [
          // At ten rows the cheque test runs as a hashed SubPlan over the whole of payment_components, whatever the settings; per receipt
          // it is payment_components_receiptId_idx
          [/SELECT DISTINCT r\."tripId"/, { index: 'receipts_held_trips_idx', sort: 'any', seqOk: ['payment_components'] }],
          [/JOIN payment_components p/, { index: ['receipts_tripId_idx', 'payment_components_receiptId_idx'], sort: 'any' }],
          [/r\."tripId" = ANY/, { index: 'receipts_tripId_idx', sort: 'any' }],
          [/"receipts"\."context" = \$\d+[\s\S]*"createdAt" >= /, { index: 'receipts_companyId_context_createdAt_id_idx', sort: 'any' }],
          [/FROM "public"\."receipts"[\s\S]*"createdAt" >= /, { index: 'receipts_companyId_createdAt_id_idx', sort: 'any' }],
          [/FROM "public"\."cash_handovers"/, { index: 'cash_handovers_companyId_billingAt_idx', sort: 'any' }],
          [/FROM "public"\."payment_components"/, { index: 'payment_components_receiptId_idx', sort: 'any' }],
          [/FROM "public"\."counter_(openings|closings)"/, { index: 'counter_closings_companyId_date_counterId_key', sort: 'any', cond: true }],
        ],
        /FROM "public"\."(receipts|cash_handovers|payment_components)"|FROM receipts r/,
      ),
    );
    await indexCheck(`GET /counter/my-cash: a driver's held cash and last days' delivery receipts on the createdBy indexes`, () =>
      statementsUse(
        'my cash',
        () => counter.getMyCash(BOOK, USR1),
        [
          [/"cashCustody"/, { index: 'receipts_createdBy_cashCustody_idx', sort: 'any' }],
          [/"createdAt" >= /, { index: 'receipts_createdBy_createdAt_idx', sort: 'any' }],
          [/FROM "public"\."cash_handovers"/, { index: 'cash_handovers_companyId_billingAt_idx', sort: 'any' }],
          [/FROM "public"\."payment_components"/, { index: 'payment_components_receiptId_idx', sort: 'any' }],
        ],
        /FROM "public"\."(receipts|cash_handovers|payment_components)"/,
      ),
    );
    // 0.2.0 A1, A4: a list row's figures are one aggregate on the partial index of each customer's open bills (no bill is read); one
    // customer's view adds its most overdue bills, read in due-date order from the partial index by due date (no sort under the LIMIT)
    await indexCheck(`the figures of a page of customers' open bills (a list row): one aggregate on customer_bills_customerId_open_idx`, () =>
      statementsUse('open figures', () => standing.loadOpenBills([BIG, RARE, CU.c4]), [[/GROUP BY "customerId"/, { index: 'customer_bills_customerId_open_idx', sort: 'any' }]], /customer_bills/),
    );
    await indexCheck(`one customer's most overdue bills (its view, a credit check, a payment): customer_bills_customerId_dueDate_id_open_idx, no sort under the LIMIT`, async () => {
      await statementsUse(
        'most overdue',
        () => standing.loadOpenBills([BIG], undefined, 20),
        [
          [/GROUP BY "customerId"/, { index: 'customer_bills_customerId_open_idx', sort: 'any' }],
          [/CROSS JOIN LATERAL/, { index: 'customer_bills_customerId_dueDate_id_open_idx', sort: 'any' }],
        ],
        /customer_bills/,
      );
      const { statements } = await sentBy(() => standing.loadOpenBills([BIG], undefined, 20));
      const lateral = statements.find((x) => /CROSS JOIN LATERAL/.test(x.sql))!;
      const plan = await planOf(lateral.sql, lateral.params, { keep: only('customer_bills_customerId_dueDate_id_open_idx') });
      const limits = nodesOf(plan).filter((n) => n['Node Type'] === 'Limit');
      assert.ok(limits.length > 0 && limits.every((l) => !nodesOf(l).some((n) => /Sort/.test(n['Node Type']))), `a sort under the LIMIT:\n${describe(plan)}`);
    });
    await indexCheck(`the ledger's first page's open bills, the oldest by bill date: customer_bills_customerId_billDate_id_open_idx, no sort`, () =>
      statementsUse('oldest open bills', () => standing.oldestOpenBills(BIG, 1000), [[/customer_bills/, { index: 'customer_bills_customerId_billDate_id_open_idx' }]], /customer_bills/),
    );
    await indexCheck(`a payment spread oldest first reads the customer's open bills on customer_bills_customerId_open_idx`, () =>
      statementsUse('oldest bills', () => prisma.$transaction((tx) => (ledger as any).oldestBills(tx, BIG, new Prisma.Decimal(1500))), [[/customer_bills/, { index: 'customer_bills_customerId_open_idx', sort: 'any' }]], /customer_bills/),
    );
    await check("a payment spread oldest first takes the bills it reaches, in order; more than is owed takes them all and is refused OVERPAYMENT", async () => {
      const plan = (await pg.query(`SELECT id, pending FROM customer_bills WHERE "customerId" = $1 AND pending > 0 ORDER BY "billDate", ref, id`, [BIG])).rows;
      const owed = plan.reduce((acc, b) => acc.plus(b.pending), new Prisma.Decimal(0));
      for (const n of [1, 2, plan.length]) {
        const upTo = plan.slice(0, n).reduce((acc, b) => acc.plus(b.pending), new Prisma.Decimal(0));
        for (const amount of [upTo, upTo.minus('0.01')]) {
          const answer: any[] = await prisma.$transaction((tx) => (ledger as any).oldestBills(tx, BIG, amount));
          assert.deepStrictEqual(answer.map((b) => b.id), plan.slice(0, n).map((b) => b.id), `${amount}`);
        }
      }
      assert.strictEqual(((await prisma.$transaction((tx) => (ledger as any).oldestBills(tx, BIG, owed.plus(1)))) as any[]).length, plan.length);
      await assert.rejects(prisma.$transaction((tx) => ledger.allocate(tx, { customerId: BIG, amount: owed.plus('0.01') } as any)), (e: any) => e.getResponse().error === 'OVERPAYMENT');
    });
    await check("the figures of a customer's open bills are PostgreSQL's sums over all of them, as agedOpen works them out from the bills; a list row reads no bill, a view the most overdue (0.2.0 A1, A4)", async () => {
      const figures = (t: any) => [t.count, t.overdueAmount.toFixed(2), t.oldestOverdue, t.riskScore, t.buckets.map((b: any) => [b.key, b.label, b.amount, b.bills])];
      let seen = 0;
      for (const customerId of [BIG, RARE, CU.c4, WALKIN]) {
        const all = await prisma.customerBill.findMany({ where: { customerId, pending: { gt: 0 } }, orderBy: [{ dueDate: 'asc' }, { billDate: 'asc' }, { id: 'asc' }] });
        const listRow = (await standing.loadOpenBills([customerId])).get(customerId);
        const view = (await standing.loadOpenBills([customerId], undefined, 2)).get(customerId);
        if (all.length === 0) {
          assert.deepStrictEqual([listRow, view], [undefined, undefined], `${customerId}: no open bill, no row`);
          continue;
        }
        seen += 1;
        assert.deepStrictEqual(figures(listRow!.totals), figures(agedOpen(all as any).totals), customerId);
        assert.deepStrictEqual(listRow!.bills, [], `${customerId}: a list row reads no bill`);
        const mostOverdue = await idsBy(`SELECT id FROM customer_bills WHERE "customerId" = $1 AND pending > 0 ORDER BY "dueDate", id LIMIT 2`, [customerId]);
        assert.deepStrictEqual(view!.bills.map((b) => b.id), mostOverdue, `${customerId}: the most overdue`);
        assert.deepStrictEqual(figures(view!.totals), figures(listRow!.totals));
      }
      assert.ok(seen >= 2, `${seen} customers with open bills`);
      const oldest = await idsBy(`SELECT id FROM customer_bills WHERE "customerId" = $1 AND pending > 0 ORDER BY "billDate", id LIMIT 3`, [BIG]);
      assert.deepStrictEqual((await standing.oldestOpenBills(BIG, 3)).map((b) => b.id), oldest, 'the oldest by bill date');
    });
    await check('GET /receivables: page 1 has the figures; the cursor path and a numbered page past the first read their own rows and have none (2a-2)', async () => {
      const first: any = await receivables.getOverview(BOOK, dto(ReceivablesOverviewQueryDto, {}));
      const answer: any = await receivables.getOverview(BOOK, dto(ReceivablesOverviewQueryDto, { cursor: first.nextCursor }));
      assert.deepStrictEqual([answer.summary, answer.filtered, answer.pagination], [null, null, { limit: LIMIT, totalItems: null }]);
      assert.strictEqual(first.filtered.customers, first.pagination.totalItems);
      const second: any = await receivables.getOverview(BOOK, dto(ReceivablesOverviewQueryDto, { page: 2 }));
      assert.deepStrictEqual([second.summary, second.filtered], [null, null]);
      assert.deepStrictEqual(second.items.map((r: any) => r.customerId), answer.items.map((r: any) => r.customerId), "page 2 by number is the page after page 1's cursor");
      assert.deepStrictEqual([second.pagination.totalItems, second.pagination.totalCapped], [LIMIT + second.items.length + (second.nextCursor ? 1 : 0), !!second.nextCursor], 'a later numbered page counts only the rows it read');
      assert.ok(first.summary && first.items.every((r: any) => !('bills' in r.customer.standing)), "page 1 has the book's summary; a row's customer no bills (A1)");
    });
    await indexCheck('the outbox relay claims from the oldest unpublished event on outbox_events_unpublished_seq_idx, and prunes on outbox_events_publishedAt_nextAttemptAt_idx', async () => {
      const relay = new OutboxRelayService(prisma as any, { send: async () => undefined } as any, { get: (_k: string, d: string) => d } as any);
      sent.length = 0;
      await relay.runOnce();
      await new Promise((r) => setTimeout(r, 20));
      const claim = sent.find((x) => /UPDATE outbox_events/.test(x.sql));
      assert.ok(claim, `the claim was sent: ${sent.map((x) => x.sql.slice(0, 100)).join(' | ')}`);
      await expectPlan(claim.sql, claim.params, { index: 'outbox_events_unpublished_seq_idx', sort: 'any' }, { keep: { outbox_events: ['outbox_events_pkey', 'outbox_events_unpublished_seq_idx', 'outbox_events_unpublished_topic_key_seq_idx'] } });
      sent.length = 0;
      await relay.prune();
      await new Promise((r) => setTimeout(r, 20));
      const prune = sent.find((x) => /DELETE FROM outbox_events/.test(x.sql));
      assert.ok(prune, 'the prune was sent');
      await expectPlan(prune.sql, prune.params, { index: 'outbox_events_publishedAt_nextAttemptAt_idx', sort: 'any' }, { keep: only('outbox_events_publishedAt_nextAttemptAt_idx') });
    });
    // voucher.numbered (0.2.0 step 4-3): the copies TallyNumbersService fills where still empty, each update on its own index (the
    // document's own number is set by its primary key, and the sale's bill found by customer_bills_orderId_key: neither checked here).
    // Sent inside a transaction that is rolled back, so the rows stay as they are
    await indexCheck("voucher.numbered's copies: bill_allocations, credit_note_allocations and credit_note_requested_allocations by billId, credit_notes by orderId, office_cash_entries by voucherId and by creditNoteId, each on its own index", async () => {
      const numbers = new TallyNumbersService(prisma as any);
      const sale = await rowAt(`SELECT "orderId" AS order_id FROM customer_bills WHERE "companyId" = $1 AND "orderId" IS NOT NULL ORDER BY id LIMIT 1`, [BOOK]);
      assert.ok(sale, 'a bill of a sale to copy onto');
      const ROLLBACK = new Error('rolled back on purpose');
      sent.length = 0;
      await prisma
        .$transaction(async (tx) => {
          await numbers.fillSaleCopies(tx, BOOK, sale.order_id, 'PLAN-CHECK-1');
          await (numbers as any).fillBookRefs(tx, BOOK, { voucherId: id('plan-check-voucher') }, 'PLAN-CHECK-1');
          await (numbers as any).fillBookRefs(tx, BOOK, { creditNoteId: CN.n5 }, 'PLAN-CHECK-1');
          throw ROLLBACK;
        })
        .catch((err) => {
          if (err !== ROLLBACK) throw err;
        });
      await new Promise((r) => setTimeout(r, 20));
      const updates = sent.filter((x) => /^\s*UPDATE/i.test(x.sql));
      const want: [RegExp, string][] = [
        [/UPDATE "public"\."bill_allocations"[\s\S]*"billId" = \$/, 'bill_allocations_billId_idx'],
        [/UPDATE "public"\."credit_note_allocations"[\s\S]*"billId" = \$/, 'credit_note_allocations_billId_idx'],
        [/UPDATE "public"\."credit_note_requested_allocations"[\s\S]*"billId" = \$/, 'credit_note_requested_allocations_billId_idx'],
        [/UPDATE "public"\."credit_notes"[\s\S]*"orderId" = \$/, 'credit_notes_orderId_idx'],
        [/UPDATE "public"\."office_cash_entries"[\s\S]*"voucherId" = \$/, 'office_cash_entries_voucherId_idx'],
        [/UPDATE "public"\."office_cash_entries"[\s\S]*"creditNoteId" = \$/, 'office_cash_entries_creditNoteId_idx'],
      ];
      for (const [shape, index] of want) {
        const x = updates.find((u) => shape.test(u.sql));
        assert.ok(x, `the update for ${index} was sent: ${updates.map((u) => u.sql.slice(0, 120)).join(' | ')}`);
        await expectPlan(x.sql, x.params, { index, sort: 'any' }, { keep: only(index) }, true);
      }
    });

    // 0.2.0 step 5-3, the hourly catch-up of a sale's number (tally-outcomes/tally-number-catch-up.ts): each source's chunk on the partial
    // index of only its still-empty copies, by keyset on id (an allocation's bill by its primary key), never a sort; with no cursor the
    // index is read from its start (no Index Cond), after one by id
    for (const [source, index, table] of [
      ['BILL', 'customer_bills_unnumbered_idx', 'customer_bills'],
      ['NOTE', 'credit_notes_invoice_unnumbered_idx', 'credit_notes'],
      ['BILL_ALLOC', 'bill_allocations_unnumbered_idx', 'bill_allocations'],
      ['CN_ALLOC', 'credit_note_allocations_unnumbered_idx', 'credit_note_allocations'],
      ['REQ_ALLOC', 'credit_note_requested_allocations_unnumbered_idx', 'credit_note_requested_allocations'],
    ] as const) {
      const join = source.endsWith('_ALLOC');
      for (const after of [undefined, id('plan-check-cursor')]) {
        await indexCheck(`the Tally number catch-up's chunk, ${source}${after ? ', after its cursor' : ''}: on ${index}${join ? ', its bill by customer_bills_pkey' : ''} (catchUpScanSql)`, () => {
          const s = catchUpScanSql({ source, ...(after ? { id: after } : {}) }, 100);
          return expectPlan(
            s.text,
            s.values as unknown[],
            { index: join ? [index, 'customer_bills_pkey'] : index, ...(after ? {} : { cond: false }) },
            { keep: join ? { [table]: [index], customer_bills: ['customer_bills_pkey'] } : only(index), bitmap: false, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] },
            true,
          );
        });
      }
    }

    // ================================================================== the contract views, as other services read them (the reader role)
    // tally-sync's scans: the documents by (changed_at, id), 100 a page (owner-reader.service.ts headerPage, SCAN_PAGE; 0.2.0 piece 12),
    // on each table's ("companyId", "tallyChangedAt", id); the customers' row as the old suite wrote it, by (at, id)
    for (const [view, idCol, table, index, col, limit] of [
      ['v_tally_customers', 'customer_id', 'customers', 'customers_companyId_createdAt_id_idx', 'at', 500],
      ['v_tally_receipts', 'doc_id', 'receipts', 'receipts_companyId_tallyChangedAt_id_idx', 'changed_at', 100],
      ['v_tally_credit_notes', 'doc_id', 'credit_notes', 'credit_notes_companyId_tallyChangedAt_id_idx', 'changed_at', 100],
      ['v_tally_refunds', 'doc_id', 'credit_notes', 'credit_notes_companyId_tallyChangedAt_id_idx', 'changed_at', 100],
      ['v_tally_petty_vouchers', 'doc_id', 'petty_vouchers', 'petty_vouchers_companyId_tallyChangedAt_id_idx', 'changed_at', 100],
      ['v_tally_md_vouchers', 'doc_id', 'md_cash_vouchers', 'md_cash_vouchers_companyId_tallyChangedAt_id_idx', 'changed_at', 100],
      ['v_tally_contra_vouchers', 'doc_id', 'contra_vouchers', 'contra_vouchers_companyId_tallyChangedAt_id_idx', 'changed_at', 100],
    ] as const) {
      await indexCheck(`${view}: tally-sync's scan by (${col}, ${idCol}) on ${index}`, () =>
        expectPlan(
          `SELECT * FROM ${view} WHERE company_id = $1 AND ${col} >= $2::timestamptz AND (${col}, ${idCol}) > ($3::timestamptz, $4::uuid) ORDER BY ${col}, ${idCol} LIMIT ${limit}`,
          [BOOK, '2020-01-01T00:00:00Z', at(0).toISOString(), NIL],
          { index },
          { keep: viewKeep(table, index), role: READER, bitmap: false, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] },
          true,
        ),
      );
    }
    // The other services' reads, each as its service sends it (or, where marked, as the old suite wrote it)
    const VIEWS: [string, string, unknown[], string, string, Expect['sort']?][] = [
      // analytics' activity feed (audit-feed.service.ts)
      ['v_activity_customer: the activity feed by (at, entry_id)', 'SELECT * FROM v_activity_customer WHERE at >= $1::timestamptz AND (at, entry_id) > ($1::timestamptz, $2::uuid) ORDER BY at, entry_id LIMIT 500', [at(0).toISOString(), NIL], 'customer_audit_logs', 'customer_audit_logs_createdAt_id_idx'],
      // inventory's pages of one item's price changes (customer-reader.service.ts)
      ["v_customer_price_changes: inventory's page of one item, newest first", 'SELECT * FROM v_customer_price_changes WHERE company_id = $1 AND item_id = $2 ORDER BY changed_at DESC, id DESC LIMIT $3', [BOOK, ITEM(1), 26], 'customer_price_changes', 'customer_price_changes_companyId_itemId_changedAt_id_idx'],
      ['v_customer_credit_snapshot: one customer (order-sales, notification)', 'SELECT customer_id, credit_limit, current_outstanding FROM v_customer_credit_snapshot WHERE customer_id = $1', [BIG], 'customers', 'customers_pkey', 'any'],
      ["v_customer_contact: the customers of one phone number (document-scan; as the old suite wrote it)", `SELECT customer_id FROM v_customer_contact WHERE company_id = $1 AND $2::text IS NOT NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 10) = $2 ORDER BY active DESC, customer_id LIMIT $3`, [BOOK, '9847050000', 50], 'customers', 'customers_company_phone_key_idx', 'any'],
      ["v_customer_open_bills: one customer's, the oldest due first (notification)", 'SELECT bill_id, customer_id, bill_ref, bill_date, due_date, pending FROM v_customer_open_bills WHERE customer_id = $1 ORDER BY due_date, bill_ref LIMIT $2', [BIG, 50], 'customer_bills', 'customer_bills_customerId_dueDate_id_open_idx', 'any'],
      // notification's credit warning (directory-reader.service.ts hasOpenBill, 0.2.0 step 4-5a): a sale's bill by its order, its number maybe pending
      ["v_customer_open_bills: a customer's bill of one order (notification's credit warning)", 'SELECT 1 FROM v_customer_open_bills WHERE customer_id = $1 AND order_id = $2::uuid LIMIT 1', [BIG, OR(5)], 'customer_bills', 'customer_bills_orderId_key', 'any'],
      ["v_receipts: one order's (order-sales; as the old suite wrote it)", 'SELECT receipt_id FROM v_receipts WHERE company_id = $1 AND order_id = $2 ORDER BY created_at, receipt_id', [BOOK, OR(3)], 'receipts', 'receipts_orderId_context_key', 'any'],
      ["v_receipts: deliveries of some orders (analytics; as the old suite wrote it)", `SELECT receipt_id FROM v_receipts WHERE context = 'DELIVERY' AND order_id = ANY($1::uuid[])`, [[OR(4), OR(5)]], 'receipts', 'receipts_orderId_context_key', 'any'],
      // A book's collections of a range, a reversed receipt left out (0.2.0 piece 13a follow-up): the status is a filter on the range's rows
      ["v_receipts: a range's collections, reversed left out (order-sales customer-reader.service.ts collectionsBetween; analytics dashboard.service.ts collections)", `SELECT COALESCE(SUM(total), 0) AS total FROM v_receipts WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz AND status <> 'REVERSED'`, [BOOK, at(0).toISOString(), at(100_000).toISOString()], 'receipts', 'receipts_companyId_createdAt_id_idx', 'any'],
      ["v_analytics_receipts: the collections register's totals by owner, reversed left out (analytics report-registry.ts COLLECTIONS byOwner)", `SELECT owner_id, COUNT(*)::int AS count, COALESCE(SUM(total), 0) AS amount FROM v_analytics_receipts WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz AND status <> 'REVERSED' AND sister_company IS NULL GROUP BY owner_id`, [BOOK, at(0).toISOString(), at(100_000).toISOString()], 'receipts', 'receipts_companyId_createdAt_id_idx', 'any'],
      ["v_customer_bills: one number (order-sales; as the old suite wrote it)", 'SELECT bill_ref FROM v_customer_bills WHERE company_id = $1 AND bill_ref = $2 LIMIT 1', [BOOK, 'CW-0250001/26-27'], 'customer_bills', 'customer_bills_companyId_ref_pattern_idx', 'any'],
      ["v_opening_imports: the latest (inventory; as the old suite wrote it)", 'SELECT * FROM v_opening_imports WHERE company_id = $1 ORDER BY created_at DESC, id LIMIT $2', [BOOK, 200], 'opening_import_logs', 'opening_import_logs_companyId_createdAt_idx', 'incremental'],
      ["v_credit_notes: the waiting notes by status_key (analytics; as the old suite wrote it)", `SELECT COUNT(*)::int AS awaiting, COALESCE(SUM(total), 0) AS awaiting_value FROM v_credit_notes WHERE company_id = $1 AND status_key = 'AWAITING_APPROVAL'`, [BOOK], 'credit_notes', 'credit_notes_companyId_status_createdAt_id_idx', 'any'],
      ["v_credit_notes: the credit on account by status_key (analytics; as the old suite wrote it)", `SELECT COALESCE(SUM(on_account), 0) AS on_account FROM v_credit_notes WHERE company_id = $1 AND status_key = 'ISSUED' AND on_account > 0`, [BOOK], 'credit_notes', 'credit_notes_on_account_idx', 'any'],
      ["v_analytics_petty_vouchers: the waiting ones by status_key (analytics; as the old suite wrote it)", `SELECT COUNT(*)::int AS waiting FROM v_analytics_petty_vouchers WHERE company_id = $1 AND status_key = 'AWAITING_APPROVAL'`, [BOOK], 'petty_vouchers', 'petty_vouchers_companyId_status_createdAt_id_idx', 'any'],
      ["v_analytics_office_cash_lines: a month's figures (analytics; as the old suite wrote it)", `SELECT COALESCE(SUM(cash_in - cash_out) FILTER (WHERE kind = 'COUNTER_CLOSING'), 0) AS from_closings FROM v_analytics_office_cash_lines WHERE company_id = $1 AND date >= $2::date AND date <= $3::date`, [BOOK, '2026-06-01', '2026-06-30'], 'office_cash_entries', 'office_cash_entries_companyId_date_idx', 'any'],
    ];
    for (const [name, sql, params, table, index, sort] of VIEWS) {
      await indexCheck(`${name}: ${index}`, () => expectPlan(sql, params, { index, sort }, { keep: viewKeep(table, ...(index.endsWith('_pkey') ? [] : [index])), role: READER, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] }));
    }
    // compliance's bills of an invoice (choice-compliance-einvoice-service customer-bills-reader.service.ts billsForInvoice, as it sends
    // it; 0.2.0 step 5-3b): by the order, or by the number on the customer's bill dated in the invoice's financial year. Each arm a
    // range of its own index (customer_bills_orderId_key, customer_bills_companyId_customerId_ref_opening_idx), the year a filter
    await indexCheck(`v_customer_bills: compliance's bills of an invoice by order, or by number in its financial year (5-3b): customer_bills_orderId_key and customer_bills_companyId_customerId_ref_opening_idx`, () =>
      expectPlan(
        `SELECT bill_id, bill_ref, order_id, opening, due_date, amount, pending
           FROM v_customer_bills
          WHERE company_id = $1 AND ((order_id IS NOT NULL AND order_id = $2) OR (bill_ref = $3 AND customer_id = $4 AND bill_date >= $5::date AND bill_date < $6::date)) AND NOT opening
          ORDER BY due_date, bill_id
          LIMIT 20`,
        [BOOK, OR(5), 'CW-5/26-27', BIG, '2026-04-01', '2027-04-01'],
        { index: ['customer_bills_orderId_key', 'customer_bills_companyId_customerId_ref_opening_idx'], sort: 'any' },
        { keep: viewKeep('customer_bills', 'customer_bills_orderId_key', 'customer_bills_companyId_customerId_ref_opening_idx'), role: READER, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] },
      ),
    );
    // ------------------------------------------------------------------ step 2a-1 (0.2.0): name look-ups, child counts, badges, the desk's summary
    await indexCheck(`v_receivables_summary: one book's receivables (order-sales customer-reader.service.ts receivablesSummary, 0.2.0 Q4): customers_companyId_currentOutstanding_id_idx and customer_bills_companyId_dueDate_id_open_idx`, () =>
      expectPlan(
        'SELECT receivables, overdue_amount, overdue_customers FROM v_receivables_summary WHERE company_id = $1',
        [BOOK],
        { index: ['customers_companyId_currentOutstanding_id_idx', 'customer_bills_companyId_dueDate_id_open_idx'], sort: 'any' },
        {
          keep: { ...viewKeep('customers', 'customers_companyId_currentOutstanding_id_idx'), ...viewKeep('customer_bills', 'customer_bills_companyId_dueDate_id_open_idx') },
          role: READER,
          settings: ['enable_hashjoin = off', 'enable_mergejoin = off'],
        },
      ),
    );
    await check('v_receivables_summary: the figures order-sales summed from v_customer_credit_snapshot customer by customer, for each book; no row for a book with no customer', async () => {
      for (const book of [BOOK, OTHER]) {
        const old = await rowAt(
          `SELECT COALESCE(SUM(current_outstanding), 0)::text AS r, COALESCE(SUM(overdue_amount), 0)::text AS o, (COUNT(*) FILTER (WHERE overdue_amount > 0))::int AS n FROM v_customer_credit_snapshot WHERE company_id = $1`,
          [book],
        );
        const now = await rowAt(`SELECT receivables::text AS r, overdue_amount::text AS o, overdue_customers::int AS n FROM v_receivables_summary WHERE company_id = $1`, [book]);
        assert.deepStrictEqual([Number(now.r), Number(now.o), now.n], [Number(old.r), Number(old.o), old.n], book);
      }
      assert.strictEqual(await rowAt(`SELECT * FROM v_receivables_summary WHERE company_id = 'NO-SUCH-BOOK'`), undefined);
    });
    await indexCheck(`GET /customers?ids= (0.2.0 B2): the customers by their key (customers_pkey), deactivated ones too, with the other filters`, async () => {
      const ids = [BIG, CU.c7, CU.c12, CU.f1];
      await statementsUse('by id', () => customers.searchCustomers(BOOK, dto(SearchCustomersQueryDto, { ids })), [[/FROM "public"\."customers"/, { index: 'customers_pkey', sort: 'any' }]], /FROM "public"\."customers"/);
      const answer = await customers.searchCustomers(BOOK, dto(SearchCustomersQueryDto, { ids }));
      assert.deepStrictEqual(answer.items.map((c) => c.id), await idsBy(`SELECT id FROM customers WHERE "companyId" = $1 AND id = ANY($2::uuid[]) ORDER BY name, id`, [BOOK, ids]), 'this book only, by name');
      assert.ok(answer.items.some((c) => !c.active), 'a deactivated customer is named');
      const horeca = await customers.searchCustomers(BOOK, dto(SearchCustomersQueryDto, { ids, customerType: 'HORECA', sortBy: 'currentOutstanding' }));
      assert.deepStrictEqual(horeca.items.map((c) => c.id), await idsBy(`SELECT id FROM customers WHERE "companyId" = $1 AND id = ANY($2::uuid[]) AND "customerType" = 'HORECA' ORDER BY "currentOutstanding" DESC, id DESC`, [BOOK, ids]), 'with the filters, any order');
      assert.ok(answer.items.every((c) => !('bills' in c.standing) && typeof c.standing.billsTotal === 'number'), 'a list row has no bills, its count only (A1, 2a-2)');
    });
    await indexCheck(`GET /receivables/credit-notes (0.2.0 A8): a page's counts of lines, allocations and requested allocations, one statement, each on its index by note`, async () => {
      await statementsUse(
        'note counts',
        () => notes.list(BOOK, dto(ListCreditNotesQueryDto, {})),
        [[/FROM credit_note_lines l/, { index: ['credit_note_lines_creditNoteId_idx', 'credit_note_allocations_creditNoteId_idx', 'credit_note_requested_allocations_creditNoteId_billId_key'], sort: 'any' }]],
        /FROM credit_note_lines l/,
      );
      const page: any = await notes.list(BOOK, dto(ListCreditNotesQueryDto, { limit: 100 }));
      assert.ok(page.items.length >= 2, `${page.items.length} notes`);
      for (const n of page.items) {
        const c = await rowAt(
          `SELECT (SELECT count(*) FROM credit_note_lines WHERE "creditNoteId" = $1)::int AS l, (SELECT count(*) FROM credit_note_allocations WHERE "creditNoteId" = $1)::int AS a, (SELECT count(*) FROM credit_note_requested_allocations WHERE "creditNoteId" = $1)::int AS q`,
          [n.id],
        );
        assert.deepStrictEqual([n.lineCount, n.allocationCount, n.requestedAllocationCount], [c.l, c.a, c.q], n.id);
        assert.ok(!('lines' in n) && !('allocations' in n) && !('requestedAllocations' in n), 'a list row has the counts, not the rows (since step 2a-2)');
      }
      const one: any = await notes.get(BOOK, page.items[0].id);
      assert.ok(Array.isArray(one.requestedAllocations), 'one note has them');
      assert.deepStrictEqual([one.lines.length, one.allocations.length], [page.items[0].lineCount, page.items[0].allocationCount], 'one note carries its lines and allocations');
    });
    await check("GET /receivables/credit-notes/invoices/:orderId (0.2.0 A8): one invoice as its row of the list, lineCount on each row; another book's is 404", async () => {
      const list: any = await notes.invoices(BOOK, dto(CreditableInvoicesQueryDto, { limit: 100 }));
      assert.ok(list.items.length >= 2, `${list.items.length} invoices`);
      for (const row of list.items.slice(0, 3)) {
        // A list row has lineCount, no lines (since step 2a-2); one invoice is that row with its lines
        assert.ok(!('lines' in row), 'a list row carries no lines');
        const one: any = await notes.invoice(BOOK, row.id);
        assert.strictEqual(one.lineCount, one.lines.length);
        assert.deepStrictEqual({ ...one, lines: undefined }, { ...row, lines: undefined });
      }
      const other = (await rowAt(`SELECT id FROM sales_orders_stand_in WHERE c = $1 AND invoiced_at IS NOT NULL AND status <> 'CANCELLED' LIMIT 1`, [OTHER])).id;
      await refusedWith(notes.invoice(BOOK, other), 'ORDER_NOT_FOUND', 404);
    });
    await indexCheck(`GET /office-cash/petty/waiting-count: one count on petty_vouchers_companyId_status_createdAt_id_idx, 1,001 entries at most`, async () => {
      await statementsUse('petty waiting', () => office.pettyWaitingCount(BOOK), [[/petty_vouchers/, { index: 'petty_vouchers_companyId_status_createdAt_id_idx' }]], /petty_vouchers/);
      const want = Number((await rowAt(`SELECT count(*)::int AS n FROM petty_vouchers WHERE "companyId" = $1 AND status = 'AWAITING_APPROVAL'`, [BOOK])).n);
      assert.ok(want >= 1, `${want} waiting`);
      assert.deepStrictEqual(await office.pettyWaitingCount(BOOK), { count: want, capped: false });
    });
    // 0.2.0 piece 13a follow-up: the other totals that leave a reversed receipt out, each still on its index
    await indexCheck(`v_receipt_components: a range's collections by mode, reversed left out (order-sales collectionsBetween): the book's range of receipts, then each one's tenders`, () =>
      expectPlan(
        `SELECT mode, SUM(amount) AS amount FROM v_receipt_components WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz AND status <> 'REVERSED' GROUP BY mode`,
        [BOOK, at(0).toISOString(), at(100_000).toISOString()],
        { index: ['receipts_companyId_createdAt_id_idx', 'payment_components_receiptId_idx'], sort: 'any' },
        // At ten rows the planner walks every tender and looks each receipt up by its key; at volume a range is a sliver of the book,
        // so receipts keeps only the range index here (no key) and the tenders are not materialised, and the plan shows the way it takes then: the range, then each one's tenders by receipt
        { keep: { receipts: ['receipts_companyId_createdAt_id_idx'], ...viewKeep('payment_components', 'payment_components_receiptId_idx') }, role: READER, settings: ['enable_hashjoin = off', 'enable_mergejoin = off', 'enable_material = off'] },
      ),
    );
    await indexCheck(`v_analytics_customers: each customer's last receipt that stands (analytics dashboard and AGEING): receipts_companyId_customerId_createdAt_id_idx`, () =>
      expectPlan(
        'SELECT customer_id, last_receipt_at FROM v_analytics_customers WHERE company_id = $1',
        [BOOK],
        { index: 'receipts_companyId_customerId_createdAt_id_idx', sort: 'any' },
        { keep: viewKeep('receipts', 'receipts_companyId_customerId_createdAt_id_idx'), role: READER, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] },
      ),
    );
    await indexCheck(`GET /receivables: a page's last receipts that stand, one index entry a customer: receipts_companyId_customerId_createdAt_id_idx`, () =>
      expectPlan(
        `SELECT c.id AS "customerId", r."createdAt" AS at FROM unnest($2::uuid[]) AS c(id)
          CROSS JOIN LATERAL (SELECT "createdAt" FROM receipts WHERE "companyId" = $1 AND "customerId" = c.id AND status <> 'REVERSED' ORDER BY "createdAt" DESC, id DESC LIMIT 1) r`,
        [BOOK, [BIG, RARE]],
        { index: 'receipts_companyId_customerId_createdAt_id_idx' },
        { keep: only('receipts_companyId_customerId_createdAt_id_idx') },
      ),
    );
    // order-sales' prices of a customer's items (choice-order-sales-service src/infrastructure/readers/customer-reader.service.ts customerPrices, MAX_RULES 200)
    await indexCheck(`v_customer_prices: one customer's prices of some items (order-sales): customer_prices_companyId_customerId_itemId_key`, () =>
      expectPlan(
        `SELECT item_id, unit_price, source, sample_count, last_date, level_label, kind, base_level_code, percent, base_price, rule_id,
                effective_from, effective_to, NULL::text AS scope, NULL::uuid AS scope_id, customer_level, customer_active
           FROM v_customer_prices
          WHERE company_id = $1 AND customer_id = $2 AND item_id = ANY($3::uuid[])
         UNION ALL
         (SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, base_level_code, percent, NULL, rule_id, effective_from, effective_to, scope, scope_id, customer_level, customer_active
           FROM v_customer_price_rules
          WHERE company_id = $1 AND customer_id = $2 AND effective_from <= $4::date AND (effective_to IS NULL OR effective_to >= $4::date)
          LIMIT 200)`,
        [BOOK, BIG, [ITEM(1), ITEM(2)], '2026-06-01'],
        { index: 'customer_prices_companyId_customerId_itemId_key', sort: 'any' },
        { keep: viewKeep('customer_prices', 'customer_prices_companyId_customerId_itemId_key'), role: READER, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] },
      ),
    );
    // notification's balance of a customer before a moment (choice-notification-email-service directory-reader.service.ts)
    await indexCheck(`v_customer_ledger_moves: one customer's balance before a moment (notification): the customer's indexes of receipts (through its book) and notes`, () =>
      expectPlan(
        'SELECT COALESCE(SUM(amount), 0) AS balance FROM v_customer_ledger_moves WHERE customer_id = $1 AND at < $2::timestamptz',
        [BIG, at(10_000).toISOString()],
        { index: ['receipts_companyId_customerId_createdAt_id_idx', 'receipts_customerId_reversedAt_idx', 'credit_notes_customerId_issuedAt_idx', 'credit_notes_customerId_refund_idx', 'credit_notes_customerId_reversedAt_idx'], sort: 'any' },
        {
          keep: {
            // Without its primary key: at ten rows the planner walks every allocation and finds each receipt by key; the view finds them through the customer's book
            // (and a reversed receipt's bills, 0.2.0 piece 13a, through the partial index of the reversed by customer)
            receipts: ['receipts_companyId_customerId_createdAt_id_idx', 'receipts_customerId_reversedAt_idx'],
            credit_notes: ['credit_notes_pkey', 'credit_notes_customerId_issuedAt_idx', 'credit_notes_customerId_refund_idx', 'credit_notes_customerId_reversedAt_idx'],
          },
          role: READER,
          settings: ['enable_hashjoin = off', 'enable_mergejoin = off'],
        },
      ),
    );
    // tally-sync's allocations of the notes of one scan page (choice-tally-sync-service owner-reader.service.ts byIds), the set-offs
    // waiting for Tally among them (0.2.0 piece 13a): each table by its note
    await indexCheck(`v_tally_credit_note_allocations: the notes of one page (tally-sync), the made and the requested set-offs by note`, () =>
      expectPlan(
        'SELECT * FROM v_tally_credit_note_allocations WHERE doc_id = ANY($1::uuid[]) ORDER BY doc_id, created_at',
        [[CN.n1, CN.n4]],
        { index: ['credit_note_allocations_creditNoteId_idx', 'credit_note_requested_allocations_creditNoteId_billId_key'], sort: 'any' },
        {
          keep: {
            credit_note_allocations: ['credit_note_allocations_creditNoteId_idx'],
            credit_note_requested_allocations: ['credit_note_requested_allocations_creditNoteId_billId_key'],
          },
          role: READER,
          settings: ['enable_hashjoin = off', 'enable_mergejoin = off'],
        },
      ),
    );
    await check('v_tally_credit_note_allocations and v_tally_credit_notes: a set-off waiting for Tally is shown as requested, off the note\'s credit and in its key', async () => {
      const rows = (await pg.query(`SELECT allocation_id, source, amount::float8 AS amount, requested FROM v_tally_credit_note_allocations WHERE doc_id = $1`, [CN.n4])).rows;
      assert.deepStrictEqual(rows, [{ allocation_id: id('cq-1'), source: 'SET_OFF', amount: 20, requested: true }]);
      const [note] = (await pg.query(`SELECT on_account::float8 AS on_account, key FROM v_tally_credit_notes WHERE doc_id = $1`, [CN.n4])).rows;
      assert.strictEqual(note.on_account, 30, 'its 50 on account less the 20 asked');
      await pg.query('BEGIN');
      try {
        await pg.query('DELETE FROM credit_note_requested_allocations WHERE id = $1', [id('cq-1')]);
        const [without] = (await pg.query(`SELECT on_account::float8 AS on_account, key FROM v_tally_credit_notes WHERE doc_id = $1`, [CN.n4])).rows;
        assert.strictEqual(without.on_account, 50);
        assert.notStrictEqual(without.key, note.key, 'the key moves with a requested set-off');
      } finally {
        await pg.query('ROLLBACK');
      }
    });
    // A note as its screen reads it (GET credit-notes/:id, its noteInclude): the set-offs waiting for Tally by the note
    await indexCheck(`a credit note's set-offs waiting for Tally (GET credit-notes/:id, Tally's outcome): credit_note_requested_allocations by note`, async () => {
      const { statements } = await sentBy(() => notes.get(BOOK, CN.n4));
      const read = statements.find((x) => /FROM "public"\."credit_note_requested_allocations"/.test(x.sql));
      assert.ok(read, `the read was sent:\n${statements.map((x) => x.sql.slice(0, 160)).join('\n')}`);
      await expectPlan(read.sql, read.params, { index: 'credit_note_requested_allocations_creditNoteId_billId_key', sort: 'any' }, { keep: only('credit_note_requested_allocations_creditNoteId_billId_key') });
    });
    // A receipt's reversal (receipt-reversal.service.ts restoreBills): its allocations by receipt, as Prisma sends that findMany
    await indexCheck(`a receipt's reversal: its allocations by receipt (bill_allocations_receiptId_idx)`, () =>
      expectPlan(
        'SELECT "public"."bill_allocations"."id", "public"."bill_allocations"."billId", "public"."bill_allocations"."amount" FROM "public"."bill_allocations" WHERE "public"."bill_allocations"."receiptId" = $1 ORDER BY "public"."bill_allocations"."billId" ASC LIMIT $2 OFFSET $3',
        [RC.r1, 1000, 0],
        { index: 'bill_allocations_receiptId_idx', sort: 'any' },
        { keep: only('bill_allocations_receiptId_idx') },
      ),
    );
    // compliance's highest serial of a series (choice-compliance-einvoice-service customer-bills-reader.service.ts highestBillSerial)
    await indexCheck(`v_customer_bills: the highest serial of a series (compliance, every mint): customer_bills_ref_serial_idx`, () =>
      expectPlan('SELECT MAX(ref_serial) AS highest FROM v_customer_bills WHERE company_id = $1 AND ref_prefix = $2 AND ref_fy = $3', [BOOK, 'CW', '26-27'], { index: 'customer_bills_ref_serial_idx', sort: 'any' }, { keep: viewKeep('customer_bills', 'customer_bills_ref_serial_idx'), role: READER }),
    );
    // The number keys per book, number and financial year (0.2.0 step 5-2): a Tally bring-in's "number already used" read, one
    // document by its number in the year of the voucher's date, exact on the unique key (tally-receipt.service.ts holding,
    // office-cash.service.ts voucherHolding, credit-notes.service.ts bringInFromTally)
    for (const [label, index, read] of [
      ['receipts', 'receipts_companyId_receiptNo_fy_key', () => (TallyReceiptService.prototype as any).holding.call(null, prisma, BOOK, 'RCT-00001/26-27', 2026)],
      ['md_cash_vouchers', 'md_cash_vouchers_companyId_voucherNo_fy_key', () => (office as any).voucherHolding(prisma, 'MD', BOOK, 'MD-1', 2026)],
      ['contra_vouchers', 'contra_vouchers_companyId_voucherNo_fy_key', () => (office as any).voucherHolding(prisma, 'CONTRA', BOOK, 'CV-1', 2026)],
      ['petty_vouchers', 'petty_vouchers_companyId_voucherNo_fy_key', () => (office as any).voucherHolding(prisma, 'PETTY', BOOK, 'PV-1', 2026)],
      ['credit_notes', 'credit_notes_companyId_cnNo_fy_key', () => prisma.creditNote.findFirst({ where: { companyId: BOOK, cnNo: `${BOOK}/CN-1/26-27`, fy: 2026, tallyGone: null }, select: { id: true } })],
    ] as const) {
      await indexCheck(`${label}: one document by its number in a financial year (a Tally bring-in's number check): ${index}`, async () => {
        const { statements } = await sentBy(read);
        const one = statements.find((x) => x.sql.includes(`FROM "public"."${label}"`));
        assert.ok(one && /"fy" = \$\d+/.test(one.sql), `the read was sent with the year:\n${statements.map((x) => x.sql.slice(0, 200)).join('\n')}`);
        await expectPlan(one.sql, one.params, { index, sort: 'none' }, { keep: only(index) }, true);
      });
    }
    // The bill keys moved off the number (0.2.0 piece 13): charged_to_account finds a sale's bill by its order (receivables.service.ts
    // handleChargedToAccount, customer_bills_orderId_key), and a Tally bring-in a customer's open bill by name (tally-receipt.service.ts,
    // the non-unique customer_bills_companyId_customerId_ref_opening_idx that replaced the old unique key)
    await indexCheck(`customer_bills: a sale's bill by its order (charged_to_account): customer_bills_orderId_key`, () =>
      expectPlan('SELECT id FROM customer_bills WHERE "orderId" = $1::uuid LIMIT 1', [OR(5)], { index: 'customer_bills_orderId_key', sort: 'none' }, { keep: only('customer_bills_orderId_key') }, true),
    );
    // 0.2.0 step 5-3b: a sale's bill dated after the receipt is never taken (an opening bill is not bounded): a filter on the index's rows
    await indexCheck(`customer_bills: a customer's open bill by name (Tally bring-in), none dated after the receipt (5-3b): customer_bills_companyId_customerId_ref_opening_idx`, () =>
      expectPlan(
        'SELECT id, pending FROM customer_bills WHERE "companyId" = $1 AND "customerId" = $2::uuid AND ref = $3 AND pending > 0 AND (opening OR "billDate" <= $4::date) ORDER BY opening, "billDate", id LIMIT 1',
        [BOOK, BIG, 'OB-8', '2026-12-09'],
        { index: 'customer_bills_companyId_customerId_ref_opening_idx', sort: 'any' },
        { keep: only('customer_bills_companyId_customerId_ref_opening_idx') },
        true,
      ),
    );
    // tally-sync's credit-note numbers between two (choice-tally-sync-service owner-reader.service.ts issuedBetween)
    await indexCheck(`v_tally_credit_notes: the numbers between two (tally-sync): credit_notes_series_idx`, () =>
      expectPlan(
        'SELECT series_no FROM v_tally_credit_notes WHERE company_id = $1 AND fy = $2 AND series_no BETWEEN $3 AND $4 AND doc_no IS NOT NULL AND NOT cancelled AND upper(doc_no) LIKE $5 ORDER BY series_no LIMIT 2000',
        [BOOK, '26-27', 1, 200, 'CTL/CN-%'],
        { index: 'credit_notes_series_idx', sort: 'any' },
        { keep: viewKeep('credit_notes', 'credit_notes_series_idx'), role: READER, settings: ['enable_hashjoin = off', 'enable_mergejoin = off'] },
      ),
    );

    // ================================================================== the reader role
    await check('the reader role reads every contract view, and no table: each refused with 42501; nor does it write through a view', async () => {
      const declared = [...readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').matchAll(/CREATE OR REPLACE VIEW (\w+) AS/g)].map((m) => m[1]).sort();
      const { rows: tables } = await pg.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'sales_orders_stand_in' ORDER BY 1`);
      assert.ok(tables.length > 20, `${tables.length} tables`);
      await pg.query(`SET ROLE ${READER}`);
      try {
        for (const name of declared) await pg.query(`SELECT * FROM ${name} LIMIT 1`);
        for (const { name } of tables) await assert.rejects(pg.query(`SELECT * FROM "${name}" LIMIT 1`), (e: any) => e.code === '42501', name);
        await assert.rejects(pg.query(`UPDATE v_customer_contact SET name = 'x'`), (e: any) => e.code === '42501');
      } finally {
        await pg.query('RESET ROLE');
      }
      const { rows: columns } = await pg.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'v_customer_contact' ORDER BY ordinal_position`);
      assert.deepStrictEqual(columns.slice(-2).map((c) => c.column_name), ['active', 'customer_type_key'], 'v_customer_contact: active, then customer_type_key, are appended last');
    });

    // ================================================================== collection owners, the sister mark, the channel, the CSV (P6-BUILD-CONTRACT.md 2 and 3)
    // The seeded sister ledger off, so the rules below start from none
    await pg.query(`UPDATE customers SET "sisterCompany" = NULL WHERE "sisterCompany" IS NOT NULL`);
    let seq = 0;
    const fields = (over: Record<string, unknown> = {}) => ({
      name: 'Hotel Sea Pearl', tallyName: null, customerType: CustomerType.HORECA, gstin: null, address: 'Beach Road', area: 'Kovalam', pincode: '695527', stateCode: '32', distanceKm: 12,
      phone: '+91 98470 12345', email: null, creditLimit: 0, creditDays: 0, priceLevelId: null, priceLevelCode: null, ...over,
    });
    const makeCustomer = async (over: Record<string, unknown> = {}) =>
      prisma.customer.create({ data: { ...(fields() as any), distanceKm: new Prisma.Decimal(12), creditLimit: new Prisma.Decimal(0), currentOutstanding: new Prisma.Decimal(0), companyId: BOOK, code: `T-${++seq}`, seriesPrefix: 'CW', ...over } });
    const auditsOf = (action: string, where: Record<string, unknown> = {}) => prisma.customerAuditLog.findMany({ where: { action, ...where }, orderBy: { createdAt: 'asc' } });
    // An owner a check starts from, written directly: POST /owners itself is the owner create check's (it fails at present: see there)
    const newOwner = (companyId: string, name: string, tallyGroup: string) => prisma.collectionOwner.create({ data: { companyId, name, nameKey: nameKeyOf(name), tallyGroup } });
    const refused = async (run: () => Promise<unknown>, status: number, code: string): Promise<any> => {
      let body: any;
      await assert.rejects(run, (e: any) => {
        body = e.getResponse?.();
        assert.strictEqual(e.getStatus?.(), status, JSON.stringify(body ?? e.message));
        assert.strictEqual(body.error, code, JSON.stringify(body));
        return true;
      });
      return body;
    };

    await check('Owner create: default Tally group is the name in capitals, the name is unique per book spaces and case aside (an inactive owner keeps its name), the Tally group is unique in any case and never Sundry Debtors', async () => {
      const a = await owners.createOwner(SUP, BOOK, { name: 'Lekha K' } as any);
      assert.deepStrictEqual([a.name, a.tallyGroup, a.active], ['Lekha K', 'LEKHA K', true]);
      const [audit] = await auditsOf('OWNER_CREATED', { ownerId: a.id });
      assert.match(audit.detail, /Collection owner Lekha K added, Tally group LEKHA K/);
      await refused(() => owners.createOwner(SUP, BOOK, { name: '  LEKHA k ' } as any), 409, 'NAME_TAKEN');
      await refused(() => owners.createOwner(SUP, BOOK, { name: 'Someone new', tallyGroup: 'lekha K' } as any), 409, 'TALLY_GROUP_TAKEN');
      await refused(() => owners.createOwner(SUP, BOOK, { name: 'Nobody', tallyGroup: ' sundry  DEBTORS ' } as any), 400, 'TALLY_GROUP_RESERVED');
      const other = await owners.createOwner(SUP, OTHER, { name: 'Lekha K', tallyGroup: 'FS LEKHA' } as any);
      assert.notStrictEqual(other.id, a.id);
      assert.strictEqual(await prisma.collectionOwner.count({ where: { companyId: BOOK, nameKey: 'lekha k' } }), 1);
      await owners.setActive(SUP, BOOK, a.id, false, { reason: 'Left the company' });
      const taken = await refused(() => owners.createOwner(SUP, BOOK, { name: 'lekha K', tallyGroup: 'NEW GROUP' } as any), 409, 'NAME_TAKEN');
      assert.match(taken.message, /\(inactive\)/);
    });
    await check('Two creates of one name at once, spelled apart by case and spacing: one owner, the other 409 NAME_TAKEN, in each of 8 rounds', async () => {
      for (let i = 0; i < 8; i += 1) {
        const [x, y] = await Promise.allSettled([
          owners.createOwner(SUP, BOOK, { name: `Race ${i}`, tallyGroup: `RACE-${i}-A` } as any),
          owners.createOwner(SUP, BOOK, { name: `race ${i}`, tallyGroup: `RACE-${i}-B` } as any),
        ]);
        assert.deepStrictEqual([x.status, y.status].sort(), ['fulfilled', 'rejected'], JSON.stringify([x, y].map((r: any) => r.reason?.getResponse?.() ?? r.reason?.message ?? r.value?.name)));
        assert.strictEqual(([x, y].find((r) => r.status === 'rejected') as any).reason.getResponse().error, 'NAME_TAKEN');
      }
      assert.strictEqual(await prisma.collectionOwner.count({ where: { companyId: BOOK, nameKey: { startsWith: 'race ' } } }), 8);
    });
    await check('Owner edit: a rename never changes the Tally group; a Tally group change queues every customer of the owner to move, audited with how many; case alone moves nobody; NO_CHANGES on an empty body; another book\'s owner is 404', async () => {
      const own = await newOwner(BOOK, 'Divya', 'DIVYA');
      const inGroup = await makeCustomer({ ownerId: own.id, tallyGroup: 'DIVYA' });
      const elsewhere = await makeCustomer({ ownerId: own.id, tallyGroup: 'OLD', tallyGroupPending: 'DIVYA' });
      const alreadyNew = await makeCustomer({ ownerId: own.id, tallyGroup: 'DIVYA NEW', tallyGroupPending: 'DIVYA' });
      const noGroup = await makeCustomer({ ownerId: own.id, tallyGroup: null });
      const renamed = await owners.updateOwner(SUP, BOOK, own.id, { name: 'Divya S', title: 'Sales' } as any);
      assert.deepStrictEqual([renamed.name, renamed.title, renamed.tallyGroup], ['Divya S', 'Sales', 'DIVYA']);
      assert.strictEqual((await prisma.collectionOwner.findUniqueOrThrow({ where: { id: own.id } })).nameKey, 'divya s');
      const changed = await owners.updateOwner(SUP, BOOK, own.id, { tallyGroup: 'DIVYA NEW' } as any);
      assert.strictEqual(changed.tallyGroup, 'DIVYA NEW');
      const now = await prisma.customer.findMany({ where: { id: { in: [inGroup.id, elsewhere.id, alreadyNew.id, noGroup.id] } } });
      const pendingOf = (x: string) => now.find((c) => c.id === x)!.tallyGroupPending;
      assert.deepStrictEqual([pendingOf(inGroup.id), pendingOf(elsewhere.id), pendingOf(alreadyNew.id), pendingOf(noGroup.id)], ['DIVYA NEW', 'DIVYA NEW', null, 'DIVYA NEW']);
      const edits = await auditsOf('OWNER_UPDATED', { ownerId: own.id });
      assert.match(edits[0].detail, /Collection owner Divya: name Divya → Divya S; title — → Sales$/);
      assert.match(edits[1].detail, /Tally group DIVYA → DIVYA NEW \(3 customers move at the next Tally sync\)/);
      await owners.updateOwner(SUP, BOOK, own.id, { tallyGroup: 'Divya NEW' } as any);
      assert.match((await auditsOf('OWNER_UPDATED', { ownerId: own.id }))[2].detail, /\(0 customers move at the next Tally sync\)/);
      await refused(() => owners.updateOwner(SUP, BOOK, own.id, {} as any), 400, 'NO_CHANGES');
      await refused(() => owners.updateOwner(SUP, BOOK, tid('own-none'), { name: 'X Y' } as any), 404, 'OWNER_NOT_FOUND');
      await refused(() => owners.updateOwner(SUP, OTHER, own.id, { name: 'X Y' } as any), 404, 'OWNER_NOT_FOUND');
    });
    await check('Owner deactivate: 409 OWNER_IN_USE while active customers belong to it (an inactive customer does not count), then audited once for 8 at once; inactive: out of the list, refused for a customer and a staff link; reactivates', async () => {
      const own = await newOwner(BOOK, 'Vishnu', 'VISHNU');
      const [c1, c2, gone] = [await makeCustomer({ ownerId: own.id }), await makeCustomer({ ownerId: own.id }), await makeCustomer({ ownerId: own.id, active: false })];
      const busy = await refused(() => owners.setActive(SUP, BOOK, own.id, false, { reason: 'Left' }), 409, 'OWNER_IN_USE');
      assert.deepStrictEqual(busy.details, { ownerId: own.id, customers: 2 });
      const free = await newOwner(BOOK, 'Meera', 'MEERA');
      await customers.assignOwner(SUP, BOOK, { customerIds: [c1.id, c2.id], ownerId: free.id, reason: 'Handed over' });
      const rounds = await Promise.allSettled(Array.from({ length: 8 }, () => owners.setActive(SUP, BOOK, own.id, false, { reason: 'Left the company' })));
      assert.ok(rounds.every((r) => r.status === 'fulfilled'), JSON.stringify(rounds.filter((r) => r.status === 'rejected').map((r: any) => r.reason?.message)));
      assert.strictEqual((await auditsOf('OWNER_DEACTIVATED', { ownerId: own.id })).length, 1);
      const list = async (extra: object) => (await owners.listOwners(BOOK, { skip: 0, limit: 100, page: 1, search: 'Vishnu', ...extra } as any)).items.map((o: any) => o.id);
      assert.deepStrictEqual(await list({}), []);
      assert.deepStrictEqual(await list({ includeInactive: true }), [own.id]);
      await refused(() => customers.assignOwner(SUP, BOOK, { customerIds: [c1.id], ownerId: own.id, reason: 'Back again' }), 409, 'OWNER_INACTIVE');
      await refused(() => owners.linkStaff(SUP, BOOK, own.id, { staffUserId: tid('usr-new') }), 409, 'OWNER_INACTIVE');
      const back = await refused(() => customers.setActive(SUP, BOOK, gone.id, true, { reason: 'Opened again' }), 409, 'OWNER_INACTIVE');
      assert.match(back.message, /Vishnu is an inactive collection owner/);
      await customers.assignOwner(SUP, BOOK, { customerIds: [gone.id], ownerId: free.id, reason: 'New owner' });
      await customers.setActive(SUP, BOOK, gone.id, true, { reason: 'Opened again' });
      const revived = await owners.setActive(SUP, BOOK, own.id, true, { reason: 'Came back' });
      assert.deepStrictEqual([revived.active, revived.deactivatedAt, revived.deactivateReason], [true, null, null]);
      assert.strictEqual((await auditsOf('OWNER_REACTIVATED', { ownerId: own.id })).length, 1);
    });
    await check('An assignment and a deactivation of the same owner at once, 15 rounds: one of the two refused, never an active customer under an inactive owner, never a 500', async () => {
      for (let i = 0; i < 15; i += 1) {
        const own = await newOwner(BOOK, `Busy ${i}`, `BUSY-${i}`);
        const c = await makeCustomer();
        const [a, b] = await Promise.allSettled([
          customers.assignOwner(SUP, BOOK, { customerIds: [c.id], ownerId: own.id, reason: 'Assign race' }),
          owners.setActive(SUP, BOOK, own.id, false, { reason: 'Deactivate race' }),
        ]);
        const refusals = [a, b].filter((r) => r.status === 'rejected').map((r: any) => r.reason.getResponse?.().error ?? r.reason.message);
        assert.ok(refusals.every((code) => ['OWNER_INACTIVE', 'OWNER_IN_USE'].includes(code)), JSON.stringify(refusals));
        assert.strictEqual(refusals.length, 1, 'one of the two is refused, never both and never neither');
      }
      assert.strictEqual((await rowAt(`SELECT count(*)::int AS n FROM customers c JOIN collection_owners o ON o.id = c."ownerId" WHERE c.active AND NOT o.active`)).n, 0);
    });
    await check('A deactivated customer takes no price change: a set and a removal (the bulk save) are 409 CUSTOMER_INACTIVE and write nothing; an active one does; a deactivation racing a price set never leaves a price written after it (10 rounds)', async () => {
      // 0.2.0 step 5-13: one item's price through the bulk save (PUT and DELETE /customers/:id/prices/:itemId are removed)
      const setOne = (customerId: string, price: number) => prices.save(SUP, BOOK, customerId, { reason: 'Agreed', rows: [{ itemId: ITEM(1), action: 'SET', price }] } as any);
      const removeOne = (customerId: string) => prices.save(SUP, BOOK, customerId, { reason: 'Gone', rows: [{ itemId: ITEM(1), action: 'REMOVE' }] } as any);
      const c = await makeCustomer();
      await setOne(c.id, 100);
      await customers.setActive(SUP, BOOK, c.id, false, { reason: 'Closed' });
      const set = await refused(() => setOne(c.id, 120), 409, 'CUSTOMER_INACTIVE');
      assert.match(set.message, /is deactivated: reactivate it/);
      await refused(() => removeOne(c.id), 409, 'CUSTOMER_INACTIVE');
      assert.strictEqual(await prisma.customerPriceChange.count({ where: { customerId: c.id } }), 1);
      await customers.setActive(SUP, BOOK, c.id, true, { reason: 'Opened' });
      await removeOne(c.id);
      for (let i = 0; i < 10; i += 1) {
        const d = await makeCustomer();
        const [p, off] = await Promise.allSettled([setOne(d.id, 50 + i), customers.setActive(SUP, BOOK, d.id, false, { reason: 'Closed' })]);
        assert.strictEqual(off.status, 'fulfilled');
        if (p.status === 'rejected') assert.strictEqual((p as any).reason.getResponse().error, 'CUSTOMER_INACTIVE');
        const after = await rowAt(`SELECT count(*)::int AS n FROM customer_price_changes ch JOIN customer_audit_logs l ON l."customerId" = ch."customerId" AND l.action = 'CUSTOMER_DEACTIVATED' WHERE ch."customerId" = $1 AND ch."changedAt" > l."createdAt"`, [d.id]);
        assert.strictEqual(after.n, 0, 'no price change after the deactivation');
      }
    });
    await check('The sister mark: one customer per sister company in a book (409 SISTER_CUSTOMER_TAKEN naming it; two at once give one), never the book itself, never on a deactivated customer; the mark takes the owner, series and shelf life off; it comes off again, and the name is never read', async () => {
      const owner = await newOwner(BOOK, 'Anil', 'ANIL');
      const a = await makeCustomer({ ownerId: owner.id, channel: 'RETAIL', channelSource: 'MANUAL', seriesPrefix: 'CR', minShelfLifeDays: 30, name: 'Food Solutions', tallyGroupPending: 'ANIL' });
      const b = await makeCustomer({ name: 'Lulu Hypermarket Food Solutions' });
      const marked = await customers.setSisterCompany(SUP, BOOK, a.id, { sisterCompany: OTHER, reason: 'It is our sister' });
      assert.deepStrictEqual([marked.sisterCompany, marked.ownerId, marked.channel, marked.seriesPrefix, marked.minShelfLifeDays, marked.tallyGroupPending], [OTHER, null, 'INSTITUTIONAL', 'CW', 0, null]);
      const [line] = await auditsOf('CUSTOMER_SISTER_COMPANY_CHANGED', { customerId: a.id });
      assert.match(line.detail, /sister company — → FS \(collection owner Anil removed; channel Retail → Institutional \(series CW\); minimum shelf life 30 days → none\): It is our sister/);
      await customers.setSisterCompany(SUP, BOOK, a.id, { sisterCompany: OTHER, reason: 'Again' });
      assert.strictEqual((await auditsOf('CUSTOMER_SISTER_COMPANY_CHANGED', { customerId: a.id })).length, 1, 'the same mark again is no change');
      const taken = await refused(() => customers.setSisterCompany(SUP, BOOK, b.id, { sisterCompany: OTHER, reason: 'Also' }), 409, 'SISTER_CUSTOMER_TAKEN');
      assert.deepStrictEqual(taken.details, { customerId: a.id });
      await refused(() => customers.setSisterCompany(SUP, BOOK, b.id, { sisterCompany: BOOK, reason: 'Itself' }), 400, 'SISTER_SELF');
      await customers.setSisterCompany(SUP, BOOK, a.id, { sisterCompany: null, reason: 'Not any more' });
      const [one, two] = await Promise.allSettled([
        customers.setSisterCompany(SUP, BOOK, a.id, { sisterCompany: OTHER, reason: 'First' }),
        customers.setSisterCompany(SUP, BOOK, b.id, { sisterCompany: OTHER, reason: 'Second' }),
      ]);
      assert.deepStrictEqual([one.status, two.status].sort(), ['fulfilled', 'rejected']);
      assert.strictEqual(([one, two].find((r) => r.status === 'rejected') as any).reason.getResponse().error, 'SISTER_CUSTOMER_TAKEN');
      assert.strictEqual(await prisma.customer.count({ where: { companyId: BOOK, sisterCompany: OTHER } }), 1);
      const off = await makeCustomer({ active: false });
      await refused(() => customers.setSisterCompany(SUP, BOOK, off.id, { sisterCompany: OTHER, reason: 'Closed one' }), 409, 'CUSTOMER_INACTIVE');
      // Taking the mark off a deactivated customer is allowed
      const sister = await prisma.customer.findFirstOrThrow({ where: { companyId: BOOK, sisterCompany: OTHER } });
      await customers.setActive(SUP, BOOK, sister.id, false, { reason: 'Closed' });
      await customers.setSisterCompany(SUP, BOOK, sister.id, { sisterCompany: null, reason: 'Off' });
    });
    await check('A new customer is Institutional on the form\'s default, the name never read ("Lulu Hypermarket" too); a chosen channel bills on its own series; channelSource says which', async () => {
      const lulu = await customers.createCustomer(SUP, BOOK, { code: 'LULU-1', ...fields({ name: 'Lulu Hypermarket', customerType: CustomerType.RETAIL }) } as any);
      const kept = await prisma.customer.findUniqueOrThrow({ where: { companyId_code: { companyId: BOOK, code: 'LULU-1' } } });
      assert.deepStrictEqual([lulu.channel, kept.channel, kept.channelSource, kept.seriesPrefix], ['INSTITUTIONAL', CustomerChannel.INSTITUTIONAL, 'DEFAULT', 'CW']);
      await customers.createCustomer(SUP, BOOK, { code: 'LULU-2', ...fields({ name: 'Any name' }), channel: CustomerChannel.LULU } as any);
      const chosen = await prisma.customer.findUniqueOrThrow({ where: { companyId_code: { companyId: BOOK, code: 'LULU-2' } } });
      assert.deepStrictEqual([chosen.channel, chosen.channelSource, chosen.seriesPrefix], ['LULU', 'MANUAL', 'CLU']);
      const fs = await customers.createCustomer(SUP, OTHER, { code: 'LULU-3', ...fields(), channel: CustomerChannel.RETAIL } as any);
      assert.strictEqual(fs.seriesPrefix, 'FR');
    });
    await check('The customer CSV: exported with active and sister_company, imported unedited as NO_CHANGES; active = no deactivates and yes reactivates with the reason CSV; a new row with active = no is added deactivated; a row of the sister ledger or a wrong sister mark is refused; all or nothing', async () => {
      const book = OTHER;
      const mk = (code: string, over: Record<string, unknown> = {}) => makeCustomer({ companyId: book, code, name: `Book ${code}`, ...over });
      const [p, q, r] = [await mk('CSV-1'), await mk('CSV-2', { active: false }), await mk('CSV-3')];
      const sister = await mk('CSV-S', { sisterCompany: BOOK });
      const inactiveOwner = await newOwner(book, 'Off duty', 'OFF DUTY');
      const stuck = await mk('CSV-4', { active: false, ownerId: inactiveOwner.id });
      await owners.setActive(SUP, book, inactiveOwner.id, false, { reason: 'Left' });
      const file = (codes: string[]) => (all: string) => {
        const grid = parseCsv(all);
        return toCsv(grid[0], grid.slice(1).filter((x) => codes.includes(x[0])));
      };
      const exported = (await importer.exportCsv(book)).csv;
      const header = parseCsv(exported)[0];
      assert.deepStrictEqual(header.slice(-2), ['active', 'sister_company']);
      assert.deepStrictEqual(header, [...CUSTOMER_CSV_COLUMNS]);
      const rowOf = (code: string) => parseCsv(exported).find((x) => x[0] === code)!;
      assert.deepStrictEqual([rowOf('CSV-1').slice(-2), rowOf('CSV-2').slice(-2), rowOf('CSV-S').slice(-2)], [['yes', ''], ['no', ''], ['yes', BOOK]]);
      const codes = ['CSV-1', 'CSV-2', 'CSV-3', 'CSV-S', 'CSV-4'];
      const asIs = file(codes)(exported);
      await refused(() => importer.importCsv(SUP, book, asIs), 400, 'NO_CHANGES');
      const edit = (code: string, column: string, value: string) => (csv: string) => {
        const grid = parseCsv(csv);
        const i = grid[0].indexOf(column);
        grid.slice(1).find((x) => x[0] === code)![i] = value;
        return toCsv(grid[0], grid.slice(1));
      };
      const steps = [edit('CSV-1', 'active', 'no'), edit('CSV-2', 'active', 'yes')].reduce((csv, fn) => fn(csv), asIs);
      assert.deepStrictEqual(await importer.importCsv(SUP, book, steps), { created: 0, updated: 2 });
      assert.deepStrictEqual([(await prisma.customer.findUniqueOrThrow({ where: { id: p.id } })).active, (await prisma.customer.findUniqueOrThrow({ where: { id: q.id } })).active], [false, true]);
      assert.strictEqual((await auditsOf('CUSTOMER_DEACTIVATED', { customerId: p.id }))[0].reason, 'CSV');
      assert.strictEqual((await auditsOf('CUSTOMER_REACTIVATED', { customerId: q.id }))[0].reason, 'CSV');
      const row = (over: Record<string, string>) => {
        const values = Object.fromEntries(CUSTOMER_CSV_COLUMNS.map((c) => [c, '']));
        Object.assign(values, { code: 'CSV-NEW', name: 'Added by file', customer_type: 'HORECA', address: 'a', area: 'b', pincode: '682001', state_code: '32', phone: '9847012345', active: 'no' }, over);
        return toCsv([...CUSTOMER_CSV_COLUMNS], [CUSTOMER_CSV_COLUMNS.map((c) => values[c])]);
      };
      assert.deepStrictEqual(await importer.importCsv(SUP, book, row({})), { created: 1, updated: 0 });
      const added = await prisma.customer.findUniqueOrThrow({ where: { companyId_code: { companyId: book, code: 'CSV-NEW' } } });
      assert.deepStrictEqual([added.active, added.channel, added.sisterCompany], [false, 'INSTITUTIONAL', null]);
      assert.strictEqual((await auditsOf('CUSTOMER_DEACTIVATED', { customerId: added.id }))[0].reason, 'CSV');
      const refusedFile = async (csv: string, text: RegExp) => {
        const preview: any = await importer.previewImport(SUP, book, csv, { skip: 0, limit: 25, page: 1 } as any);
        assert.ok(preview.invalid >= 1 && preview.items.some((i: any) => text.test(i.error ?? '')), JSON.stringify(preview.items.map((i: any) => i.error)));
        await refused(() => importer.importCsv(SUP, book, csv), 400, 'ROWS_REFUSED');
      };
      const fresh = async () => file(codes)((await importer.exportCsv(book)).csv);
      const before = await prisma.customer.findUniqueOrThrow({ where: { id: r.id } });
      await refusedFile(edit('CSV-S', 'name', 'Another name')(edit('CSV-3', 'active', 'no')(await fresh())), /is the sister company's ledger/);
      assert.deepStrictEqual((await prisma.customer.findUniqueOrThrow({ where: { id: r.id } })).active, before.active, 'all or nothing: the good row was not applied');
      await refusedFile(edit('CSV-S', 'active', 'no')(await fresh()), /is the sister company's ledger/);
      await refusedFile(edit('CSV-3', 'sister_company', BOOK)(await fresh()), /sister mark is set on the customer's page/);
      await refusedFile(edit('CSV-3', 'active', 'maybe')(await fresh()), /active: "maybe" is not yes or no/);
      await refusedFile(edit('CSV-4', 'active', 'yes')(await fresh()), /its collection owner Off duty is inactive/);
      assert.strictEqual((await prisma.customer.findUniqueOrThrow({ where: { id: stuck.id } })).active, false);
      assert.ok(sister.id);
    });
    // ================================================================== customer groups (0.2.0 step 5-11, GROUPS.md section 3)
    const customerGroups = new CustomerGroupsService(prisma as any, staff);
    const planGroup = await customerGroups.create(SUP, BOOK, { name: 'Plan group' } as any);
    await customerGroups.create(SUP, BOOK, { name: 'Another plan group' } as any);
    await customerGroups.addMembers(SUP, BOOK, planGroup.id, [BIG, RARE, CU.c4]);
    await customerGroups.addMembers(SUP, BOOK, planGroup.id, [CU.c8]);
    // The book's sister ledger as it stands now: the sister-mark checks above move the mark and take it off, so one is marked if none is
    let SISTER_NOW = (await rowAt(`SELECT id FROM customers WHERE "companyId" = $1 AND "sisterCompany" IS NOT NULL`, [BOOK]))?.id as string | undefined;
    if (!SISTER_NOW) {
      SISTER_NOW = CU.c10;
      await pg.query(`UPDATE customers SET "sisterCompany" = $2, "ownerId" = NULL WHERE id = $1`, [CU.c10, OTHER]);
    }
    const GROUP_TABLES = /customer_groups\b|customer_group_members|FROM "public"\."customers"|collection_owners/;
    const ONE_GROUP: [RegExp, Expect] = [/customer_groups\b/, { index: 'customer_groups_pkey', sort: 'any' }];
    const MEMBERS_BY_KEY: [RegExp, Expect] = [/customer_group_members/, { index: 'customer_group_members_pkey', sort: 'any' }];
    const CUSTOMERS_BY_ID: [RegExp, Expect] = [/FROM "public"\."customers"/, { index: 'customers_pkey', sort: 'any' }];
    await indexCheck('GET /customers/groups: ACTIVE and INACTIVE on (companyId, active, nameKey, id), ALL on the unique (companyId, nameKey); first page, count and cursor', async () => {
      for (const status of ['ACTIVE', 'INACTIVE'] as const) {
        const first = await customerGroups.list(BOOK, dto(ListCustomerGroupsQueryDto, { status, limit: 1 }));
        await statementsUse(`groups ${status}`, () => customerGroups.list(BOOK, dto(ListCustomerGroupsQueryDto, { status, limit: 1 })), [[/customer_groups\b/, { index: 'customer_groups_companyId_active_nameKey_id_idx' }, { keep: only('customer_groups_companyId_active_nameKey_id_idx'), bitmap: false }]], GROUP_TABLES);
        if (first.nextCursor) {
          await statementsUse(`groups ${status} by cursor`, () => customerGroups.list(BOOK, dto(ListCustomerGroupsQueryDto, { status, limit: 1, cursor: first.nextCursor })), [[/customer_groups\b/, { index: 'customer_groups_companyId_active_nameKey_id_idx' }, { keep: only('customer_groups_companyId_active_nameKey_id_idx'), bitmap: false }]], GROUP_TABLES);
        }
      }
      await statementsUse('groups ALL', () => customerGroups.list(BOOK, dto(ListCustomerGroupsQueryDto, { status: 'ALL', search: 'plan' })), [[/customer_groups\b/, { index: 'customer_groups_companyId_nameKey_key', sort: 'incremental' }, { keep: only('customer_groups_companyId_nameKey_key'), bitmap: false }]], GROUP_TABLES);
    });
    await indexCheck('a customer group: one by the primary key; a member write locks it by the key and reads the customers and members by theirs; the name check on (companyId, nameKey)', async () => {
      await statementsUse('one group', () => customerGroups.get(BOOK, planGroup.id), [ONE_GROUP], GROUP_TABLES);
      await statementsUse('add members', () => customerGroups.addMembers(SUP, BOOK, planGroup.id, [BIG, CU.c9, SISTER_NOW]), [ONE_GROUP, MEMBERS_BY_KEY, CUSTOMERS_BY_ID], GROUP_TABLES);
      await statementsUse('take members off', () => customerGroups.removeMembers(SUP, BOOK, planGroup.id, [CU.c9]), [ONE_GROUP, MEMBERS_BY_KEY, CUSTOMERS_BY_ID], GROUP_TABLES);
      const left = await pg.query(`SELECT "customerId" FROM customer_group_members WHERE "groupId" = $1`, [planGroup.id]);
      assert.deepStrictEqual(left.rows.map((r) => r.customerId).sort(), [BIG, RARE, CU.c4, CU.c8].sort(), "c9 added and taken off, the sister ledger never added");
      await statementsUse('rename', () => customerGroups.update(SUP, BOOK, planGroup.id, { version: planGroup.version, name: 'Plan group two' } as any), [
        [/"nameKey" = /, { index: 'customer_groups_companyId_nameKey_key', sort: 'any' }],
        ONE_GROUP,
      ], GROUP_TABLES);
    });
    await indexCheck("GET /customers/groups/:id/members: newest first on (groupId, addedAt DESC, customerId DESC), the first page counted, the cursor's two exact ranges; the customers by id", async () => {
      const MEMBERS_PAGE: [RegExp, Expect, PlanOpts] = [/customer_group_members/, { index: 'customer_group_members_groupId_addedAt_customerId_idx' }, { keep: only('customer_group_members_groupId_addedAt_customerId_idx'), bitmap: false }];
      const first = await customerGroups.members(BOOK, planGroup.id, dto(ListCustomerGroupMembersQueryDto, { limit: 1 }));
      const rows = Number((await rowAt(`SELECT count(*) AS n FROM customer_group_members WHERE "groupId" = $1`, [planGroup.id])).n);
      assert.ok(first.nextCursor && first.pagination.totalItems === rows, `${rows} members: ${JSON.stringify(first.pagination)}`);
      const members = await pg.query(`SELECT "customerId" FROM customer_group_members WHERE "groupId" = $1`, [planGroup.id]);
      assert.ok(!members.rows.some((r) => r.customerId === SISTER_NOW), "never the sister ledger");
      await statementsUse('members, first page', () => customerGroups.members(BOOK, planGroup.id, dto(ListCustomerGroupMembersQueryDto, { limit: 1 })), [ONE_GROUP, MEMBERS_PAGE, CUSTOMERS_BY_ID], GROUP_TABLES);
      await statementsUse('members by cursor', () => customerGroups.members(BOOK, planGroup.id, dto(ListCustomerGroupMembersQueryDto, { limit: 2, cursor: first.nextCursor })), [ONE_GROUP, MEMBERS_PAGE, CUSTOMERS_BY_ID], GROUP_TABLES);
    });
    await indexCheck("POST /customers/groups/:id/members/from-filters: each filter on the customer list's own index, by name, first page and after the cursor; the area on the name index or its trigram index", async () => {
      const g = await customerGroups.create(SUP, BOOK, { name: 'Filter plan group' } as any);
      const byFilter: [string, object, string][] = [
        ['type', { customerType: CustomerType.HORECA }, 'customers_companyId_active_customerType_name_id_idx'],
        ['owner', { ownerId: OWN.seven }, 'customers_companyId_active_ownerId_name_id_idx'],
        ['unassigned', { ownerId: UNASSIGNED_OWNER }, 'customers_unassigned_active_name_idx'],
        ['area', { area: 'area 1' }, 'customers_companyId_active_name_id_idx'],
      ];
      for (const [label, filter, index] of byFilter) {
        const page: [RegExp, Expect, PlanOpts] = [/FROM "public"\."customers"/, { index }, { keep: only(index), bitmap: false }];
        const owner: [RegExp, Expect] = [/collection_owners/, { index: 'collection_owners_pkey', sort: 'any' }];
        const first: any = await sentBy(() => customerGroups.addFromFilters(SUP, BOOK, g.id, Object.assign(new CustomerGroupFromFiltersDto(), filter, { limit: 1 })));
        assert.ok(first.answer.nextCursor, `${label}: more than one customer matches`);
        await statementsUse(`from filters, ${label}`, () => customerGroups.addFromFilters(SUP, BOOK, g.id, Object.assign(new CustomerGroupFromFiltersDto(), filter, { limit: 1 })), [ONE_GROUP, MEMBERS_BY_KEY, owner, page], GROUP_TABLES);
        await statementsUse(`from filters, ${label}, after the cursor`, () => customerGroups.addFromFilters(SUP, BOOK, g.id, Object.assign(new CustomerGroupFromFiltersDto(), filter, { limit: 1, cursor: first.answer.nextCursor })), [ONE_GROUP, MEMBERS_BY_KEY, owner, page], GROUP_TABLES);
        if (label === 'area') {
          // A rare area: the trigram index finds its customers, then they are put in name order (a page of at most 100)
          const statement = captureOn(first.statements, /FROM "public"\."customers"/)[0];
          await expectPlan(statement.sql, statement.params, { index: 'customers_area_trgm', sort: 'any' }, { keep: only('customers_area_trgm') });
        }
      }
    });
    await indexCheck("notification's reads as choice_customer_reader: a chunk of a group's members on customer_group_members_pkey (D2-42), the group by its key", async () => {
      const chunk = `SELECT customer_id, code, name, email, phone, gstin, customer_type FROM v_customer_group_members WHERE group_id = $1::uuid AND company_id = $2 AND customer_id > $3::uuid AND active AND sister_company IS NULL ORDER BY customer_id LIMIT 100`;
      const keep = { ...viewKeep('customer_group_members'), customer_groups: ['customer_groups_pkey'], customers: ['customers_pkey'] };
      await expectPlan(chunk, [planGroup.id, BOOK, NIL], { index: 'customer_group_members_pkey' }, { keep, role: READER, bitmap: false }, true);
      const rows = (await pg.query(chunk.replace('LIMIT 100', 'LIMIT 2'), [planGroup.id, BOOK, NIL])).rows;
      assert.strictEqual(rows.length, 2);
      await expectPlan(`SELECT group_id, company_id, name, active, member_count FROM v_customer_groups WHERE group_id = $1::uuid`, [planGroup.id], { index: 'customer_groups_pkey', sort: 'any' }, { keep: viewKeep('customer_groups'), role: READER }, true);
    });
    // ================================================================== 0.2.0 step 5-16: the customer's history, a duplicate gone, office cash's sum
    const historyService = new CustomerHistoryService(prisma as any, staff);
    const HISTORY_INDEX = 'customer_audit_logs_customerId_createdAt_id_idx';
    await indexCheck(`GET /customers/:id/history: the first page, its count, a page after its cursor and a page of dates on ${HISTORY_INDEX}, newest first, no sort (custom and generic plans)`, async () => {
      const first = await sentBy(() => historyService.history(BOOK, BIG, dto(CustomerHistoryQueryDto, { limit: 2 })));
      assert.ok(first.answer.nextCursor, 'more than a page');
      const next = await sentBy(() => historyService.history(BOOK, BIG, dto(CustomerHistoryQueryDto, { limit: 2, cursor: first.answer.nextCursor })));
      const dated = await sentBy(() => historyService.history(BOOK, BIG, dto(CustomerHistoryQueryDto, { limit: 2, from: '2026-06-01', to: '2026-06-01' })));
      const reads = [...first.statements, ...next.statements, ...dated.statements].filter((s) => /FROM "public"\."customer_audit_logs"/.test(s.sql));
      assert.ok(reads.length >= 5, `${reads.length} reads: two pages, two counts and the cursor's ranges`);
      for (const s of reads) await expectPlan(s.sql, s.params, { index: HISTORY_INDEX }, { keep: only(HISTORY_INDEX), bitmap: false }, true);
    });
    await check("GET /customers/:id/history: every entry once by cursor, newest first (ties by id), counted on the first page, each with the actor's name; another book's customer is 404", async () => {
      const want = await idsBy(`SELECT id FROM customer_audit_logs WHERE "customerId" = $1 ORDER BY "createdAt" DESC, id DESC`, [BIG]);
      assert.ok(want.length >= 5, `${want.length} entries`);
      const got: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page: any = await historyService.history(BOOK, BIG, dto(CustomerHistoryQueryDto, { limit: 2, ...(cursor ? { cursor } : {}) }));
        if (!pages) {
          assert.strictEqual(page.pagination.totalItems, want.length);
          assert.strictEqual(page.items[0].actorName, `Staff ${page.items[0].actorId}`);
          assert.ok(typeof page.items[0].at === 'string' && 'detail' in page.items[0] && 'refs' in page.items[0]);
        }
        got.push(...page.items.map((i: any) => i.id));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor && pages < 20);
      assert.deepStrictEqual(got, want);
      await refusedWith(historyService.history(OTHER, BIG, dto(CustomerHistoryQueryDto, {})), 'CUSTOMER_NOT_FOUND', 404);
      await refusedWith(historyService.history(BOOK, tid('no-such-customer'), dto(CustomerHistoryQueryDto, {})), 'CUSTOMER_NOT_FOUND', 404);
    });
    await indexCheck("customer_prices keeps no index of customerId alone (a proven duplicate, 5-16): the foreign key's check by customerId alone reads the unique (companyId, customerId, itemId) with an Index Cond on customerId (a skip scan over the two books in PostgreSQL 18); every read of the service names the book first", async () => {
      assert.ok(!indexTable.has('customer_prices_customerId_idx'), 'the duplicate index is gone');
      // What PostgreSQL's foreign-key trigger runs when a customer row would go (ri_triggers.c, RI_FKey_restrict): customers are deactivated, never deleted
      const fkCheck = `SELECT 1 FROM ONLY "public"."customer_prices" x WHERE "customerId" OPERATOR(pg_catalog.=) $1 FOR KEY SHARE OF x`;
      await expectPlan(fkCheck, [BIG], { index: 'customer_prices_companyId_customerId_itemId_key', sort: 'any' }, { keep: only('customer_prices_companyId_customerId_itemId_key') }, true);
      // The service's own reads name the book and the customer: the unique key and the partial indexes lead with both
      await expectPlan(`SELECT id FROM customer_prices WHERE "companyId" = $1 AND "customerId" = $2::uuid AND "itemId" = ANY($3::uuid[])`, [BOOK, BIG, [ITEM(1), ITEM(2)]], { index: 'customer_prices_companyId_customerId_itemId_key', sort: 'any' }, { keep: only('customer_prices_companyId_customerId_itemId_key') }, true);
    });
    await indexCheck("GET /office-cash/entries?to= (0.2.0 Q22): the book's balance is stored and a later page carries its own, so the one sum left (what moved after that day) is an index-only scan on office_cash_entries_companyId_at_cashIn_cashOut_idx", async () => {
      const { statements } = await sentBy(() => office.entries(BOOK, { limit: LIMIT, to: '2026-06-01' } as any));
      const sums = statements.filter((s) => /SUM\(e\."cashIn" - e\."cashOut"\)/.test(s.sql));
      assert.strictEqual(sums.length, 1, `${sums.length} sums`);
      const SUM_INDEX = 'office_cash_entries_companyId_at_cashIn_cashOut_idx';
      const plan = await planOf(sums[0].sql, sums[0].params, { keep: only(SUM_INDEX), bitmap: false });
      assertPlan(plan, { index: SUM_INDEX, sort: 'any' });
      assert.ok(nodesOf(plan).some((n) => n['Node Type'] === 'Index Only Scan'), `not index-only:\n${describe(plan)}`);
    });
    // 0.2.0 step 5-19a: each figure GET /metrics reads from this database (src/modules/health/metric-gauges.ts), explained with
    // sequential scans off and alone on its tables (the other indexes that are not unique dropped in the rolled-back transaction, so
    // a tie at ten rows cannot hide a misfit): the plan uses the indexes the figure names, by an index condition or a partial
    // index's predicate, and reads no table whole; then run as the controller sends it
    for (const gauge of DB_GAUGES) {
      const names = gauge.indexes.map((c) => c.split('|').join(' or ')).join(' and ');
      await indexCheck(`GET /metrics ${gauge.name} reads ${names} (alone), and runs`, async () => {
        await pg.query('BEGIN');
        try {
          await pg.query(`SET LOCAL lock_timeout = '5s'`);
          const tables = [...new Set([...gauge.sql.matchAll(/FROM (\w+) WHERE/g)].map((m) => m[1]))];
          const keep = gauge.indexes.flatMap((c) => c.split('|'));
          const { rows: indexes } = await pg.query(
            `SELECT c.relname AS name, i.indpred IS NOT NULL AS partial FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
              WHERE i.indrelid = ANY($1::regclass[]) AND NOT i.indisunique AND NOT i.indisprimary`,
            [tables],
          );
          for (const { name } of indexes) if (!keep.includes(name)) await pg.query(`DROP INDEX "${name}"`);
          await pg.query('SET LOCAL enable_seqscan = off');
          const { rows } = await pg.query(`EXPLAIN (FORMAT JSON) ${gauge.sql}`, [METRICS_COUNT_CAP]);
          const plan = JSON.stringify(rows[0]['QUERY PLAN']);
          for (const choice of gauge.indexes) {
            const used = choice.split('|').filter((index) => plan.includes(`"Index Name":"${index}"`));
            assert.ok(used.length > 0, `${choice} not used: ${plan}`);
            const partial = used.every((index) => indexes.find((i) => i.name === index)?.partial);
            assert.ok(partial || plan.includes('"Index Cond"'), `${choice}: no index condition: ${plan}`);
          }
          assert.ok(!plan.includes('"Node Type":"Seq Scan"'), `a table read whole: ${plan}`);
          const statement = gaugeStatement(gauge); // as the controller sends it: the cap bound at each $n
          const { rows: got } = await pg.query(statement.text, statement.values);
          assert.ok(Number.isInteger(got[0]?.n) && got[0].n >= 0, `not a count: ${JSON.stringify(got)}`);
        } finally {
          await pg.query('ROLLBACK');
        }
      });
    }
    await indexCheck('GET /metrics: an outbox event not yet published, 100 s old, is counted and aged (rolled back)', async () => {
      const figure = async (suffix: string) => {
        const gauge = DB_GAUGES.find((g) => g.name.endsWith(suffix))!;
        const statement = gaugeStatement(gauge);
        return (await pg.query(statement.text, statement.values)).rows[0].n as number;
      };
      await pg.query('BEGIN');
      try {
        await pg.query(`INSERT INTO outbox_events (id, topic, key, value, "createdAt") VALUES (gen_random_uuid(), 'test.metrics', 'metrics', '{}', now() - interval '100 seconds')`);
        assert.ok((await figure('_outbox_unpublished')) >= 1);
        assert.ok((await figure('_outbox_oldest_seconds')) >= 99);
      } finally {
        await pg.query('ROLLBACK');
      }
    });

    await check('The keys agree: nameKeyOf in the code is what the unique index holds', async () => {
      const { rows } = await pg.query(`SELECT name, "nameKey" FROM collection_owners WHERE "companyId" = $1`, [BOOK]);
      assert.ok(rows.length > 10);
      for (const r of rows) assert.strictEqual(r.nameKey, nameKeyOf(r.name));
    });
  } finally {
    await prisma.$disconnect().catch(() => undefined);
    await orders.onModuleDestroy().catch(() => undefined);
    await pg.end().catch(() => undefined);
  }
}

const SUP = { id: tid('usr-arun'), code: 'A', name: 'Arun', email: 'a@x', roleId: tid('r'), roleCode: 'ADMIN', roleName: 'Admin', permissions: ['*'], sessionId: 's', companies: ['CTL', 'FS'] } as unknown as RequestUser;

main()
  .then(() => {
    const failed = results.filter(([, ok]) => !ok);
    console.log(`\n${indexChecks} index checks, ${results.length - indexChecks} behaviour checks`);
    console.log(`${results.length - failed.length} of ${results.length} checks passed`);
    process.exit(failed.length ? 1 : 0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
