/**
 * The masters of P6 wave 1 on PostgreSQL itself (choice-doc plans/0.1.0/P6-BUILD-CONTRACT.md sections 2 and 3): collection owners
 * (M1), the customer loose ends (M3: prices, the CSV's active column, the sister mark), a new customer's channel, and
 * notification's reads of v_customer_contact. The services are the real ones over a real database; only the readers of other
 * services' data are stand-ins. Races are real: several writers at once, one outcome. With tens of thousands of customers and
 * owners, after ANALYZE, every list and look-up read uses its index and no Seq Scan on a growing table, EXPLAINed on the
 * statements Prisma really sends (and, for notification, through the view as the reader role). The init and the views are
 * applied first. notification's pages of customers are read in each state the table can be in (analysed and never vacuumed, every
 * row updated since, analysed again, vacuumed), with one book imported in bulk before the others: autovacuum is off for the table.
 *
 * Throwaway databases only: it fills the database it is given, so it refuses port 5432, a name that does not say it is throwaway,
 * and a database that already has this service's tables. For example:
 *
 *   docker network create master-test
 *   docker run -d --name master-pg --network master-test -e POSTGRES_PASSWORD=test -e PGPORT=5433 postgres:16-alpine
 *   docker exec master-pg psql -p 5433 -U postgres -c "CREATE DATABASE scratch_master"
 *   docker run --rm --network master-test -v <repo>:/app -v <node_modules volume>:/app/node_modules -w /app \
 *     -e MASTER_DATA_TEST_DATABASE_URL=postgresql://postgres:test@master-pg:5433/scratch_master choice-node26-openssl \
 *     sh -c "npx prisma generate && npm run test:master-data-db"
 *   docker rm -f master-pg && docker network rm master-test
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { CustomerChannel, CustomerType, Prisma, PrismaClient } from '@prisma/client';
import { OwnersService } from '../src/modules/customers/owners.service';
import { CustomersService } from '../src/modules/customers/customers.service';
import { CustomerPricesService } from '../src/modules/customers/customer-prices.service';
import { ANALYZE_FROM_ROWS, CustomerImportService } from '../src/modules/customers/customer-import.service';
import { CUSTOMER_CSV_COLUMNS } from '../src/modules/customers/customer-master.rules';
import { parseCsv, toCsv } from '../src/common/utils/csv.util';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { BUSINESS_ZONE } from '../src/common/utils/date.util';
import { nameKeyOf } from '../src/common/utils/name-key.util';

Logger.overrideLogger(false);

const url = process.env.MASTER_DATA_TEST_DATABASE_URL;
const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;
const CUSTOMERS = 30_000;
const OWNERS = 20_000;
const BULK = 5_000; // A book imported before the others: its ids come first

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => Promise<unknown>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack ?? String(err)]);
  }
}

const SUP = { id: 'usr-arun', code: 'A', name: 'Arun', email: 'a@x', roleId: 'r', roleCode: 'ADMIN', roleName: 'Admin', permissions: ['*'], sessionId: 's', companies: ['CTL', 'FS'] } as unknown as RequestUser;

/** The refusal's code, for the checks that expect one. */
async function refusedWith(run: () => Promise<unknown>, status: number, code: string): Promise<any> {
  let body: any;
  await assert.rejects(run, (e: any) => {
    body = e.getResponse?.();
    assert.strictEqual(e.getStatus?.(), status, JSON.stringify(body ?? e.message));
    assert.strictEqual(body.error, code, JSON.stringify(body));
    return true;
  });
  return body;
}

function nodes(plan: any): any[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}
const GROWING = ['customers', 'customer_bills', 'collection_owners', 'customer_audit_logs'];

async function main() {
  if (!url) {
    console.error('Set MASTER_DATA_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the comment at the top of this file).');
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
  const captured: { query: string; params: string }[] = [];
  const prisma = new PrismaClient({ datasources: { db: { url: `${url}?connection_limit=20` } }, log: [{ emit: 'event', level: 'query' }] });
  (prisma as any).$on('query', (e: any) => captured.push({ query: e.query, params: e.params }));

  const standing: any = { rules: async () => ({ warnPct: 80, overdueGraceDays: 30 }), loadOpenBills: async () => new Map() };
  const staff: any = { namesOf: async (ids: string[]) => new Map(ids.filter(Boolean).map((id) => [id, `Staff ${id}`])) };
  const catalog: any = {
    findCatalogItems: async (ids: string[]) => new Map(ids.map((id) => [id, { id, name: `Item ${id}`, mrp: new Prisma.Decimal(0), brandId: null, categoryId: null, dormant: false }])),
    itemPrices: async () => new Map(), taxa: async () => new Map(), priceLevels: async () => new Map(),
  };
  const owners = new OwnersService(prisma as any, staff);
  const customers = new CustomersService(prisma as any, standing, {} as any, catalog);
  const prices = new CustomerPricesService(prisma as any, catalog, staff);
  const importer = new CustomerImportService(prisma as any, customers);
  const fields = (over: Record<string, unknown> = {}) => ({
    name: 'Hotel Sea Pearl', tallyName: null, customerType: CustomerType.HORECA, gstin: null, address: 'Beach Road', area: 'Kovalam', pincode: '695527', stateCode: '32', distanceKm: 12,
    phone: '+91 98470 12345', email: null, creditLimit: 0, creditDays: 0, priceLevelId: null, priceLevelCode: null, ...over,
  });
  let seq = 0;
  const makeCustomer = async (over: Record<string, unknown> = {}) =>
    prisma.customer.create({ data: { ...(fields() as any), distanceKm: new Prisma.Decimal(12), creditLimit: new Prisma.Decimal(0), currentOutstanding: new Prisma.Decimal(0), companyId: 'CTL', code: `T-${++seq}`, seriesPrefix: 'CW', ...over } });
  const auditsOf = (action: string, where: Record<string, unknown> = {}) => prisma.customerAuditLog.findMany({ where: { action, ...where }, orderBy: { createdAt: 'asc' } });

  const planOf = async (sql: string, params: unknown[], role?: string) => {
    if (role) await pg.query(`SET ROLE ${role}`);
    try {
      const { rows } = await pg.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
      return nodes(rows[0]['QUERY PLAN'][0].Plan);
    } finally {
      if (role) await pg.query('RESET ROLE');
    }
  };
  /** The statement's plan, and that it reads no growing table by Seq Scan. */
  const assertIndexed = (plan: any[], index: string | string[] | null, label: string) => {
    const seq = plan.filter((n) => n['Node Type'] === 'Seq Scan' && GROWING.includes(n['Relation Name']));
    assert.deepStrictEqual(seq.map((n) => n['Relation Name']), [], `${label}: no Seq Scan on a growing table`);
    const used = plan.map((n) => n['Index Name']).filter(Boolean);
    if (index !== null) for (const one of [index].flat()) assert.ok(used.includes(one), `${label}: uses ${one}, used ${JSON.stringify(used)}`);
  };
  /** Runs a service call and explains each SELECT it sent on `table`, as the service's own role sends it. */
  const explainCalls = async (table: string, run: () => Promise<unknown>, label: string) => {
    captured.length = 0;
    await run();
    const selects = captured.filter((c) => /^SELECT/.test(c.query) && c.query.includes(table) && !c.query.includes('OVER (') && !c.query.includes('pg_advisory'));
    assert.ok(selects.length > 0, `${label}: some SELECT on ${table}`);
    // The list and its count go out together: told apart by what they read
    const planned = async (c: { query: string; params: string }) => planOf(c.query, JSON.parse(c.params));
    const list = selects.find((c) => c.query.includes('ORDER BY') && c.query.includes('LIMIT'));
    const count = selects.find((c) => c.query.includes('COUNT(') && !c.query.includes('ORDER BY'));
    assert.ok(list && count, `${label}: the list and its count were sent`);
    return { list: await planned(list!), count: await planned(count!) };
  };

  try {
    await check(`The init and the views apply, and ${CUSTOMERS.toLocaleString('en-IN')} customers and ${OWNERS.toLocaleString('en-IN')} owners load`, async () => {
      const { rows } = await pg.query(`SELECT to_regclass('public.customers') AS t`);
      if (rows[0].t !== null) throw new Error('This database already has tables: give the test a throwaway database.');
      await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));
      await pg.query(readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').split('choice_customer_db').join(database));
      await pg.query(`INSERT INTO collection_owners (id, "companyId", name, "nameKey", "tallyGroup", active, "updatedAt")
                      SELECT 'own-' || g, CASE WHEN g % 5 = 0 THEN 'FS' ELSE 'CTL' END, 'Owner ' || g, 'owner ' || g, 'GROUP-' || g, g % 7 <> 0, now() FROM generate_series(1, ${OWNERS}) g`);
      await pg.query('ALTER TABLE customers SET (autovacuum_enabled = false)');
      await pg.query('ALTER TABLE customer_bills SET (autovacuum_enabled = false)');
      await pg.query(`INSERT INTO customers (id, "companyId", code, name, "customerType", "sisterCompany", address, area, pincode, "distanceKm", phone, "stateCode", "creditLimit", "currentOutstanding", "creditDays", email, active, "updatedAt")
                      SELECT 'a-' || lpad(g::text, 6, '0'), 'BLK', 'B' || g, 'Bulk ' || g, CASE WHEN g % 1000 = 0 THEN 'SUPERMARKET' ELSE (ARRAY['HORECA','RETAIL','WALKIN','HORECA'])[1 + g % 4] END::"CustomerType", NULL, 'a', 'b', '682001', 1, '9847' || g, '32', CASE WHEN g > ${BULK} * 4 / 5 THEN 50000 ELSE 0 END, 0, 0,
                             CASE WHEN g % 25 = 0 THEN NULL ELSE 'b' || g || '@x.in' END, g % 10 <> 9, now() FROM generate_series(1, ${BULK}) g`);
      await pg.query(`INSERT INTO customers (id, "companyId", code, name, "customerType", "sisterCompany", address, area, pincode, "distanceKm", phone, "stateCode", "creditLimit", "currentOutstanding", "creditDays", email, active, "updatedAt")
                      SELECT 'v-' || lpad(g::text, 6, '0'), CASE WHEN g % 5 = 0 THEN 'CTL' ELSE 'FS' END, 'C' || g, 'Customer ' || g,
                             CASE WHEN g % 1000 = 0 THEN 'SUPERMARKET' ELSE (ARRAY['HORECA','RETAIL','WALKIN','HORECA'])[1 + g % 4] END::"CustomerType", NULL, 'a', 'b', '682001', 1, '9847' || g, '32', CASE WHEN g % 3 = 0 THEN 50000 ELSE 0 END, 0, 0,
                             CASE WHEN g % 50 IN (5, 10) THEN NULL WHEN g % 50 = 25 THEN '   ' ELSE 'c' || g || '@x.in' END, g % 10 <> 9, now()
                      FROM generate_series(1, ${CUSTOMERS}) g`);
      // The owners vacuumed too, as autovacuum does; the customers only analysed, for the states below
      await pg.query('VACUUM ANALYZE collection_owners');
      // Bills: the bulk book's opening ones, all open, two a customer, three in five due on one date; the others' with one in eight open. 200 due dates each
      await pg.query(`INSERT INTO customer_bills (id, "companyId", "customerId", ref, opening, "billDate", "dueDate", amount, pending)
                      SELECT 'a-b' || lpad(g::text, 6, '0'), 'BLK', 'a-' || lpad((1 + g % ${BULK})::text, 6, '0'), 'OB-' || g, true, DATE '2026-03-31', CASE WHEN g % 5 < 3 THEN DATE '2026-04-30' ELSE DATE '2026-04-01' + (g * 7) % 200 END, 1000, 1000 FROM generate_series(1, ${BULK} * 2) g`);
      await pg.query(`INSERT INTO customer_bills (id, "companyId", "customerId", ref, "billDate", "dueDate", amount, pending)
                      SELECT 'v-b' || lpad(g::text, 6, '0'), c."companyId", c.id, 'CW-' || g, DATE '2026-03-01' + g % 200, DATE '2026-04-01' + g % 200, 1000, CASE WHEN g % 8 = 0 THEN 400 ELSE 0 END
                      FROM generate_series(1, ${CUSTOMERS} * 3) g JOIN customers c ON c.id = 'v-' || lpad((1 + g % ${CUSTOMERS})::text, 6, '0')`);
      await pg.query('ANALYZE customers, customer_bills');
    });

    // ---------------------------------------------------------------- notification's pages, in each state of the table
    const without = `active AND sister_company IS NULL AND (email IS NULL OR btrim(email) = '')`;
    const typedSql = `SELECT v.customer_id, v.name, v.email, v.active FROM v_customer_contact v WHERE v.customer_id = ANY(ARRAY(
        SELECT k.customer_id FROM unnest(COALESCE($2::"CustomerType"[], enum_range(NULL::"CustomerType"))) AS t(type) CROSS JOIN LATERAL (
          SELECT customer_id FROM v_customer_contact
           WHERE active AND sister_company IS NULL AND (company_id, customer_type_key, customer_id) > ($1, t.type, $3) AND (company_id, customer_type_key) <= ($1, t.type)
           ORDER BY company_id, customer_type_key, customer_id LIMIT $4) k
         ORDER BY k.customer_id LIMIT $4)) ORDER BY v.customer_id`;
    const withoutSql = `SELECT customer_id, name, email FROM v_customer_contact WHERE company_id >= $1 AND company_id <= $1 AND ${without} ORDER BY company_id, customer_id OFFSET $2 LIMIT $3`;
    const asReader = async (sql: string, params: unknown[]) => {
      await pg.query('SET ROLE choice_customer_reader');
      try {
        return (await pg.query(sql, params)).rows;
      } finally {
        await pg.query('RESET ROLE');
      }
    };
    const explained = async (sql: string, params: unknown[]) => nodes((await asReader(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params))[0]['QUERY PLAN'][0].Plan);
    const TYPED_INDEX = 'customers_companyId_customerType_id_active_idx';
    const TYPES = ['HORECA', 'RETAIL', 'SUPERMARKET', 'WALKIN'];
    const SETS: (string[] | null)[] = [['SUPERMARKET'], ['RETAIL'], ['HORECA', 'RETAIL'], null];
    const typedIsExact = async (state: string, company: string, types: string[] | null, after: string) => {
      const label = `${state}: ${company} ${types?.join('+') ?? 'every type'} after '${after}'`;
      const all = await explained(typedSql, [company, types, after, 100]);
      // The page's customers by key: an index scan of it, or (the planner has no statistics of id) a bitmap of the same keys
      const scans = all.filter((n) => (n['Relation Name'] === 'customers' && n['Node Type'] !== 'Bitmap Heap Scan') || n['Index Name']);
      assert.deepStrictEqual(scans.map((n) => n['Index Name']).sort(), [TYPED_INDEX, 'customers_pkey'].sort(), label);
      const ids = scans.find((n) => n['Index Name'] === TYPED_INDEX);
      assert.match(ids['Index Cond'], /ROW\("companyId", "customerType", id\) > ROW\(/, label);
      assert.match(ids['Index Cond'], /ROW\("companyId", "customerType"\) <= ROW\(/, label);
      assert.ok(!ids.Filter, `${label}: nothing is filtered after the index`);
      assert.ok(ids['Actual Loops'] === (types ?? TYPES).length && ids['Actual Rows'] <= 100, `${label}: at most a page per type`);
      const byKey = scans.find((n) => n['Index Name'] === 'customers_pkey');
      assert.match(byKey['Index Cond'], /^\(id = ANY/, label);
      const bitmaps = all.filter((n) => n['Relation Name'] === 'customers' && n['Node Type'] === 'Bitmap Heap Scan');
      // A bitmap's index entries are counted before the rows are seen: two versions of a row at most in these states
      for (const n of [byKey, ...bitmaps]) assert.ok(n['Actual Rows'] <= (n['Node Type'] === 'Bitmap Index Scan' ? 200 : 100) && !n['Rows Removed by Filter'], `${label}: the page's customers by key (${n['Node Type']} ${n['Actual Rows']})`);
    };
    const withoutIsExact = async (state: string, company: string) => {
      const all = await explained(withoutSql, [company, 50, 25]);
      const scans = all.filter((n) => n['Relation Name'] === 'customers' || n['Index Name']);
      assert.deepStrictEqual(scans.map((n) => n['Index Name']), ['customers_companyId_id_no_email_idx'], `${state}: ${company} without e-mail`);
      assert.match(scans[0]['Index Cond'], /"companyId" >= .*"companyId" <= /);
      assert.ok(!scans[0].Filter && scans[0]['Actual Rows'] <= 75 && !all.some((n) => /Sort/.test(n['Node Type'])), `${state}: ${company} without e-mail reads the page and what it skips`);
    };
    const countsAreIndexed = async (state: string, company: string, types: string[] | null) => {
      const reached = `company_id = $1 AND active AND sister_company IS NULL${types ? ' AND customer_type_key = ANY($2::"CustomerType"[])' : ''}`;
      const all = await explained(`SELECT (SELECT count(*)::int FROM v_customer_contact WHERE ${reached}) AS total, (SELECT count(*)::int FROM v_customer_contact WHERE ${reached} AND (email IS NULL OR btrim(email) = '')) AS without_email`, types ? [company, types] : [company]);
      const label = `${state}: ${company} count of ${types?.join('+') ?? 'every type'}`;
      // A count reads its customers, and never another book's. Once vacuumed it is index-only, by type on the typed index; before that
      // the index makes no difference to it, and another of the book's may be chosen
      assertIndexed(all, null, label);
      const { rows: book } = await pg.query('SELECT count(*)::int AS n FROM customers WHERE "companyId" = $1', [company]);
      const bound = all.filter((n) => n['Index Name']);
      assert.ok(bound.length >= 2, label);
      for (const n of bound) {
        assert.match(n['Index Cond'] ?? '', /"companyId" = /, `${label}: ${n['Index Name']}`);
        // Index entries of rows since updated count too: two versions of a row at most in these states
        assert.ok(n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0) <= 2 * book[0].n, `${label}: ${n['Index Name']} read ${n['Actual Rows']}`);
      }
      if (state === 'vacuumed and analysed' && types) assertIndexed(all, TYPED_INDEX, label);
    };
    const walkEquals = async (company: string, types: string[] | null) => {
      const walk: string[] = [];
      for (;;) {
        const rows = await asReader(typedSql, [company, types, walk[walk.length - 1] ?? '', 100]);
        if (!rows.length) break;
        walk.push(...rows.map((r) => r.customer_id as string));
      }
      const { rows: whole } = await pg.query(`SELECT id FROM customers WHERE "companyId" = $1 AND active AND "sisterCompany" IS NULL AND ($2::"CustomerType"[] IS NULL OR "customerType" = ANY($2::"CustomerType"[])) ORDER BY id`, [company, types]);
      assert.ok(whole.length > 100 || types?.[0] === 'SUPERMARKET', `${company} ${types}: ${whole.length} customers to walk`);
      assert.deepStrictEqual(walk, whole.map((r) => r.id), `${company} ${types ?? 'every type'}`);
    };
    // The pages other services read a book by, on the whole key of an index of that book
    const TALLY_PAGE = (view: string) => `SELECT * FROM ${view} WHERE (company_id, customer_id) > ($1, $2) AND company_id <= $1 ORDER BY company_id, customer_id LIMIT $3`;
    const CREDIT_PAGE = `SELECT customer_id, credit_limit, current_outstanding FROM v_customer_credit_snapshot WHERE credit_limit > 0 AND (company_id, customer_id) > ($1, $2) AND company_id <= $1 ORDER BY company_id, customer_id LIMIT $3`;
    const OVERDUE_PAGE = `SELECT bill_id, customer_id, bill_ref, bill_date, due_date, pending FROM v_customer_open_bills WHERE (company_id, due_date, bill_id) > ($1, $3::date, $4) AND (company_id, due_date) < ($1, $2::date) ORDER BY company_id, due_date, bill_id LIMIT $5`;
    const pageIsExact = async (label: string, sql: string, params: unknown[], table: string, index: string, limit: number) => {
      const all = await explained(sql, params);
      const reads = all.filter((n) => n['Relation Name'] === table);
      // The credit page's overdue figures are one read of the customer's own open bills per row of the page
      assert.deepStrictEqual(reads.map((n) => n['Index Name']), [index], `${label}: ${JSON.stringify(all.map((n) => n['Index Name'] ?? n['Node Type']))}`);
      const read = reads[0];
      assert.ok(!read.Filter && read['Actual Rows'] <= limit && read['Actual Loops'] === 1, `${label}: read ${read['Actual Rows']}, filter ${read.Filter}`);
      assert.match(read['Index Cond'], /ROW\("companyId", /, label);
      assert.ok(!all.some((n) => /Sort/.test(n['Node Type']) && n['Actual Loops'] === 1), `${label}: the index gives the order`);
      for (const n of all.filter((x) => x['Relation Name'] === 'customer_bills' && table !== 'customer_bills')) {
        assert.ok(/^customer_bills_customerId/.test(n['Index Name'] ?? '') || n['Node Type'] === 'Bitmap Heap Scan', `${label}: ${n['Index Name']}`);
        assert.ok(n['Actual Loops'] <= limit && n['Actual Rows'] <= 10, label);
      }
    };
    const pageStates = async (state: string) => {
      for (const [company, cursors] of [['BLK', ['', 'a-002500', 'a-004950']], ['FS', ['', 'v-010000', 'v-029900']], ['CTL', ['', 'v-010000', 'v-029900']]] as [string, string[]][]) {
        for (const after of cursors) {
          for (const view of ['v_tally_customers', 'v_tally_customer_balances']) await pageIsExact(`${state}: ${view} ${company} after '${after}'`, TALLY_PAGE(view), [company, after, 500], 'customers', 'customers_companyId_id_idx', 500);
          await pageIsExact(`${state}: credit customers ${company} after '${after}'`, CREDIT_PAGE, [company, after, 100], 'customers', 'customers_companyId_id_credit_idx', 100);
        }
        for (const [due, bill] of [['-infinity', ''], ['2026-04-30', 'a-b005000'], ['2026-06-15', 'm'], ['2026-07-31', '']]) {
          await pageIsExact(`${state}: overdue bills ${company} after ${due}`, OVERDUE_PAGE, [company, '2026-08-01', due, bill, 100], 'customer_bills', 'customer_bills_companyId_dueDate_id_open_idx', 100);
        }
        // What reads all of a book's open bills: no other book's, nor a settled one
        for (const [label, index, sql] of [
          ['buckets', 'customer_bills_companyId_open_idx', `SELECT CASE WHEN "dueDate" >= DATE '2026-08-01' THEN 0 WHEN "dueDate" >= DATE '2026-07-25' THEN 1 ELSE 2 END AS bucket, SUM(pending) AS amount, COUNT(*)::int AS bills FROM customer_bills WHERE "companyId" = $1 AND pending > 0 GROUP BY 1`],
          ["analytics' dashboard", 'customer_bills_companyId_open_idx', 'SELECT COALESCE(SUM(pending) FILTER (WHERE overdue_days > 0), 0) AS overdue, COUNT(DISTINCT customer_id) FILTER (WHERE overdue_days > 0)::int AS overdue_customers FROM v_analytics_open_bills WHERE company_id = $1'],
        ]) {
          const plan = await planOf(sql, [company]);
          assertIndexed(plan, index, `${state}: ageing ${label} of ${company}`);
          assert.ok(plan.every((n) => !n['Index Name'] || n['Index Name'] === index), `${state}: ageing ${label} of ${company}`);
        }
        // To the end: exactly the book's rows, in order, none twice
        const walk = async (sql: string, first: unknown[], next: (row: any) => unknown[], key: string, limit: number) => {
          const seen: string[] = [];
          for (let cursor = first; ; ) {
            const rows = await asReader(sql, [company, ...cursor, limit]);
            if (!rows.length) return seen;
            seen.push(...rows.map((r) => r[key] as string));
            cursor = next(rows[rows.length - 1]);
          }
        };
        const ids = async (sql: string) => (await pg.query(sql, [company])).rows.map((r) => r.id as string);
        for (const view of ['v_tally_customers', 'v_tally_customer_balances']) assert.deepStrictEqual(await walk(TALLY_PAGE(view), [''], (r) => [r.customer_id], 'customer_id', 500), await ids('SELECT id FROM customers WHERE "companyId" = $1 ORDER BY id'));
        const credit = await ids('SELECT id FROM customers WHERE "companyId" = $1 AND "creditLimit" > 0 ORDER BY id');
        assert.ok(credit.length > 500);
        assert.deepStrictEqual(await walk(CREDIT_PAGE, [''], (r) => [r.customer_id], 'customer_id', 100), credit);
        const overdue = await ids(`SELECT id FROM customer_bills WHERE "companyId" = $1 AND pending > 0 AND "dueDate" < DATE '2026-08-01' ORDER BY "dueDate", id`);
        assert.ok(overdue.length > 500);
        const iso = (d: any) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d));
        assert.deepStrictEqual(await walk(OVERDUE_PAGE, ['2026-08-01', '-infinity', ''], (r) => ['2026-08-01', iso(r.due_date), r.bill_id], 'bill_id', 100), overdue);
      }
    };
    const STATES: [string, () => Promise<unknown>][] = [
      ['analysed, never vacuumed', async () => undefined],
      ['every row updated since', () => pg.query('UPDATE customers SET area = area; UPDATE customer_bills SET amount = amount')],
      ['updated, then analysed', () => pg.query('ANALYZE customers, customer_bills')],
      ['vacuumed and analysed', () => pg.query('VACUUM ANALYZE customers, customer_bills')],
    ];
    for (const [state, reach] of STATES) {
      await check(`notification's pages on a table ${state}: a page by types (a rare one, a common one, two, every one; first, middle and last page) reads at most a page per type on the typed index and the page's customers by key, on a book imported in bulk and on a mixed one; "without e-mail" reads its own index in order; the counts are indexed; no page repeats or skips a customer`, async () => {
        await reach();
        const { rows: seen } = await pg.query(`SELECT s.vacuum_count + s.autovacuum_count AS vacuums, c.relallvisible AS visible FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.relname = 'customers'`);
        if (state !== 'vacuumed and analysed') assert.deepStrictEqual([Number(seen[0].vacuums), seen[0].visible], [0, 0], 'the table was never vacuumed');
        for (const [company, cursors] of [['BLK', ['', 'a-002500', 'a-004950']], ['CTL', ['', 'v-010000', 'v-029900']]] as [string, string[]][]) {
          for (const types of SETS) {
            for (const after of cursors) await typedIsExact(state, company, types, after);
            await countsAreIndexed(state, company, types);
            await walkEquals(company, types);
          }
          await withoutIsExact(state, company);
        }
      });
      await check(`The pages other services read a book by, on a table ${state}: tally-sync's customers and their balances on (companyId, id), notification's credit customers on their own partial index and its overdue bills on (companyId, dueDate, id) of open bills; at most a page read, nothing filtered, no sort, in a bulk-imported book (most of its bills due on one date), a large and a small one; each walk is exactly the book's rows; the sums over a book's open bills on its own index`, () => pageStates(state));
    }
    await pg.query('DELETE FROM customer_bills');
    await pg.query(`DELETE FROM customers WHERE "companyId" = 'BLK'`);
    for (const table of ['customers', 'customer_bills']) {
      await pg.query(`VACUUM FULL ${table}`);
      await pg.query(`VACUUM ANALYZE ${table}`);
    }

    // ---------------------------------------------------------------- reads at volume
    await check("GET /owners: the default list by name, by Tally group and each count reads an index of collection_owners that starts with the company and 'active' (no Seq Scan); includeInactive by name reads (companyId, name, id); a search reads the trigram indexes", async () => {
      const base = { skip: 0, limit: 25, page: 1 } as any;
      const page = await explainCalls('collection_owners', () => owners.listOwners('FS', { ...base } as any), 'default');
      assertIndexed(page.list, 'collection_owners_companyId_active_name_id_idx', 'default list');
      assert.ok(!page.list.some((n) => /Sort/.test(n['Node Type'])), 'name order from the index');
      assertIndexed(page.count, null, 'default count');
      const desc = await explainCalls('collection_owners', () => owners.listOwners('FS', { ...base, sortBy: 'name', sortOrder: 'desc' } as any), 'name desc');
      assertIndexed(desc.list, 'collection_owners_companyId_active_name_id_idx', 'name desc');
      assert.ok(!desc.list.some((n) => /Sort/.test(n['Node Type'])), 'backward, no sort');
      const group = await explainCalls('collection_owners', () => owners.listOwners('FS', { ...base, sortBy: 'tallyGroup', sortOrder: 'asc' } as any), 'by group');
      assertIndexed(group.list, 'collection_owners_companyId_active_tallyGroup_id_idx', 'by group');
      const inactive = await explainCalls('collection_owners', () => owners.listOwners('FS', { ...base, includeInactive: true } as any), 'all');
      assertIndexed(inactive.list, 'collection_owners_companyId_name_id_idx', 'includeInactive');
      const search = await explainCalls('collection_owners', () => owners.listOwners('FS', { ...base, search: 'Owner 19999' } as any), 'search');
      assertIndexed(search.list, ['collection_owners_name_trgm', 'collection_owners_tally_group_trgm'], 'search');
    });

    await check('The owner look-ups: a name by (companyId, nameKey), a Tally group by the hand-kept index in capitals, the customers of an owner by the indexes of the owner', async () => {
      const plan = await planOf('SELECT id FROM collection_owners WHERE "companyId" = $1 AND "nameKey" = $2', ['FS', 'owner 19999']);
      assertIndexed(plan, 'collection_owners_companyId_nameKey_key', 'name');
      const group = await planOf(`SELECT id, name, active FROM collection_owners WHERE "companyId" = $1 AND upper("tallyGroup") = upper($2) AND id <> $3 LIMIT 1`, ['FS', 'Group-19999', '']);
      assertIndexed(group, 'collection_owners_companyId_tallyGroup_ci', 'group');
      const inUse = await planOf('SELECT COUNT(*) FROM customers WHERE "companyId" = $1 AND "ownerId" = $2 AND active', ['CTL', 'own-1']);
      assertIndexed(inUse, null, 'in use');
      // Either of the owner's two: with the inactive ones, or the active ones alone
      assert.ok(inUse.some((n) => ['customers_companyId_ownerId_name_id_idx', 'customers_companyId_active_ownerId_name_id_idx'].includes(n['Index Name'])), 'in use: an index of the owner');
    });

    await check('the reader role reads every contract view, and no table: each refused with 42501', async () => {
      const { rows: views } = await pg.query(`SELECT table_name AS name FROM information_schema.views WHERE table_schema = 'public' ORDER BY 1`);
      const { rows: tables } = await pg.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`);
      const declared = [...readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').matchAll(/CREATE OR REPLACE VIEW (\w+) AS/g)].map((m) => m[1]).sort();
      assert.deepStrictEqual(views.map((v) => v.name).sort(), declared);
      assert.ok(tables.length > 20, `${tables.length} tables`);
      // As set-business-zone.js leaves it after the views (until then the function refuses)
      await pg.query(`CREATE OR REPLACE FUNCTION business_time_zone() RETURNS text LANGUAGE sql STABLE AS $fn$ SELECT '${BUSINESS_ZONE}'::text $fn$`);
      await pg.query('SET ROLE choice_customer_reader');
      try {
        for (const { name } of views) await pg.query(`SELECT * FROM ${name} LIMIT 1`);
        for (const { name } of tables) await assert.rejects(pg.query(`SELECT * FROM "${name}" LIMIT 1`), (e: any) => e.code === '42501', name);
        // Nor does it write through a view
        await assert.rejects(pg.query(`UPDATE v_customer_contact SET name = 'x'`), (e: any) => e.code === '42501');
      } finally {
        await pg.query('RESET ROLE');
      }
    });

    await check("notification's other reads through v_customer_contact as choice_customer_reader: a customer by id, by ids, and a notice's chosen customers by their keys; the view's appended columns", async () => {
      const byId = await planOf('SELECT customer_id, active FROM v_customer_contact WHERE customer_id = $1', ['v-000001'], 'choice_customer_reader');
      assertIndexed(byId, 'customers_pkey', 'by id');
      const byIds = await planOf('SELECT customer_id, active FROM v_customer_contact WHERE customer_id = ANY($1::text[])', [['v-000001', 'v-000002']], 'choice_customer_reader');
      assertIndexed(byIds, 'customers_pkey', 'by ids');
      const chosen = await planOf('SELECT customer_id FROM v_customer_contact WHERE company_id = $1 AND active AND customer_id = ANY($2::text[]) AND customer_id > $3 ORDER BY customer_id LIMIT $4', ['CTL', ['v-000005', 'v-000010'], '', 100], 'choice_customer_reader');
      // By their keys, alone or after the book's
      assertIndexed(chosen, null, 'chosen customers');
      const read = chosen.find((n) => n['Index Name'])!;
      assert.ok(['customers_pkey', 'customers_companyId_id_idx'].includes(read['Index Name']) && /\bid = ANY/.test(read['Index Cond']), `chosen customers: ${read['Index Name']} ${read['Index Cond']}`);
      const { rows: columns } = await pg.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'v_customer_contact' ORDER BY ordinal_position`);
      assert.deepStrictEqual(columns.slice(-2).map((c) => c.column_name), ['active', 'customer_type_key'], 'active, then customer_type_key, are appended last');
      const { rows: without3 } = await pg.query(`SELECT count(*)::int AS n FROM v_customer_contact WHERE company_id = 'CTL' AND ${without}`);
      assert.ok(without3[0].n > 100, `${without3[0].n} customers without an address`);
    });

    // ---------------------------------------------------------------- M1: collection owners
    await check('Owner create: default Tally group is the name in capitals, the name is unique per book spaces and case aside (an inactive owner keeps its name), the Tally group is unique in any case and never Sundry Debtors; each refusal writes nothing', async () => {
      const a = await owners.createOwner(SUP, 'CTL', { name: 'Lekha  K'.replace('  ', ' ') } as any);
      assert.deepStrictEqual([a.name, a.tallyGroup, a.active], ['Lekha K', 'LEKHA K', true]);
      const [audit] = await auditsOf('OWNER_CREATED', { ownerId: a.id });
      assert.match(audit.detail, /Collection owner Lekha K added, Tally group LEKHA K/);
      await refusedWith(() => owners.createOwner(SUP, 'CTL', { name: '  LEKHA k ' } as any), 409, 'NAME_TAKEN');
      await refusedWith(() => owners.createOwner(SUP, 'CTL', { name: 'Someone new', tallyGroup: 'lekha K' } as any), 409, 'TALLY_GROUP_TAKEN');
      await refusedWith(() => owners.createOwner(SUP, 'CTL', { name: 'Nobody', tallyGroup: ' sundry  DEBTORS ' } as any), 400, 'TALLY_GROUP_RESERVED');
      // The other book's owners do not count
      const other = await owners.createOwner(SUP, 'FS', { name: 'Lekha K', tallyGroup: 'FS LEKHA' } as any);
      assert.notStrictEqual(other.id, a.id);
      assert.strictEqual((await prisma.collectionOwner.count({ where: { companyId: 'CTL', nameKey: 'lekha k' } })), 1);
      await owners.setActive(SUP, 'CTL', a.id, false, { reason: 'Left the company' });
      const taken = await refusedWith(() => owners.createOwner(SUP, 'CTL', { name: 'lekha K', tallyGroup: 'NEW GROUP' } as any), 409, 'NAME_TAKEN');
      assert.match(taken.message, /\(inactive\)/);
    });

    await check('Two creates of one name at once, spelled apart by case and spacing: one owner, the other 409 NAME_TAKEN, in each of 8 rounds', async () => {
      for (let i = 0; i < 8; i += 1) {
        const [x, y] = await Promise.allSettled([
          owners.createOwner(SUP, 'CTL', { name: `Race ${i}`, tallyGroup: `RACE-${i}-A` } as any),
          owners.createOwner(SUP, 'CTL', { name: `race  ${i}`.replace('  ', ' '), tallyGroup: `RACE-${i}-B` } as any),
        ]);
        assert.deepStrictEqual([x.status, y.status].sort(), ['fulfilled', 'rejected'], JSON.stringify([x, y].map((r: any) => r.reason?.getResponse?.() ?? r.value?.name)));
        const refused = [x, y].find((r) => r.status === 'rejected') as any;
        assert.strictEqual(refused.reason.getResponse().error, 'NAME_TAKEN');
      }
      assert.strictEqual(await prisma.collectionOwner.count({ where: { companyId: 'CTL', nameKey: { startsWith: 'race ' } } }), 8);
    });

    await check('Owner edit: a rename never changes the Tally group; a Tally group change queues every customer of the owner to move (and clears the move of one already there), audited with how many; case or spacing alone moves nobody; NO_CHANGES on an empty body', async () => {
      const own = await owners.createOwner(SUP, 'CTL', { name: 'Divya', tallyGroup: 'DIVYA' } as any);
      const inGroup = await makeCustomer({ ownerId: own.id, tallyGroup: 'DIVYA' });
      const elsewhere = await makeCustomer({ ownerId: own.id, tallyGroup: 'OLD', tallyGroupPending: 'DIVYA' });
      const alreadyNew = await makeCustomer({ ownerId: own.id, tallyGroup: 'DIVYA NEW', tallyGroupPending: 'DIVYA' });
      const noGroup = await makeCustomer({ ownerId: own.id, tallyGroup: null });
      const renamed = await owners.updateOwner(SUP, 'CTL', own.id, { name: 'Divya S', title: 'Sales' } as any);
      assert.deepStrictEqual([renamed.name, renamed.title, renamed.tallyGroup], ['Divya S', 'Sales', 'DIVYA']);
      const [row] = await prisma.collectionOwner.findMany({ where: { id: own.id } });
      assert.strictEqual(row.nameKey, 'divya s');
      const changed = await owners.updateOwner(SUP, 'CTL', own.id, { tallyGroup: 'DIVYA NEW' } as any);
      assert.strictEqual(changed.tallyGroup, 'DIVYA NEW');
      const now = await prisma.customer.findMany({ where: { id: { in: [inGroup.id, elsewhere.id, alreadyNew.id, noGroup.id] } } });
      const pendingOf = (id: string) => now.find((c) => c.id === id)!.tallyGroupPending;
      assert.deepStrictEqual([pendingOf(inGroup.id), pendingOf(elsewhere.id), pendingOf(alreadyNew.id), pendingOf(noGroup.id)], ['DIVYA NEW', 'DIVYA NEW', null, 'DIVYA NEW']);
      const edits = await auditsOf('OWNER_UPDATED', { ownerId: own.id });
      assert.match(edits[0].detail, /Collection owner Divya: name Divya → Divya S; title — → Sales$/);
      assert.match(edits[1].detail, /Tally group DIVYA → DIVYA NEW \(3 customers move at the next Tally sync\)/);
      await owners.updateOwner(SUP, 'CTL', own.id, { tallyGroup: 'Divya NEW' } as any);
      assert.match((await auditsOf('OWNER_UPDATED', { ownerId: own.id }))[2].detail, /\(0 customers move at the next Tally sync\)/);
      await refusedWith(() => owners.updateOwner(SUP, 'CTL', own.id, {} as any), 400, 'NO_CHANGES');
      await refusedWith(() => owners.updateOwner(SUP, 'CTL', 'own-none', { name: 'X Y' } as any), 404, 'OWNER_NOT_FOUND');
      await refusedWith(() => owners.updateOwner(SUP, 'FS', own.id, { name: 'X Y' } as any), 404, 'OWNER_NOT_FOUND');
    });

    await check('Owner deactivate: 409 OWNER_IN_USE while active customers belong to it (with how many; an inactive customer does not count), then audited once for 8 at once; inactive: out of the list, refused for a customer and a staff link; reactivates', async () => {
      const own = await owners.createOwner(SUP, 'CTL', { name: 'Vishnu', tallyGroup: 'VISHNU' } as any);
      const [c1, c2, gone] = [await makeCustomer({ ownerId: own.id }), await makeCustomer({ ownerId: own.id }), await makeCustomer({ ownerId: own.id, active: false })];
      const busy = await refusedWith(() => owners.setActive(SUP, 'CTL', own.id, false, { reason: 'Left' }), 409, 'OWNER_IN_USE');
      assert.deepStrictEqual(busy.details, { ownerId: own.id, customers: 2 });
      const free = await owners.createOwner(SUP, 'CTL', { name: 'Meera', tallyGroup: 'MEERA' } as any);
      await customers.assignOwner(SUP, 'CTL', { customerIds: [c1.id, c2.id], ownerId: free.id, reason: 'Handed over' });
      const rounds = await Promise.allSettled(Array.from({ length: 8 }, () => owners.setActive(SUP, 'CTL', own.id, false, { reason: 'Left the company' })));
      assert.ok(rounds.every((r) => r.status === 'fulfilled'));
      assert.strictEqual((await auditsOf('OWNER_DEACTIVATED', { ownerId: own.id })).length, 1);
      const list = async (extra: object) => (await owners.listOwners('CTL', { skip: 0, limit: 100, page: 1, search: 'Vishnu', ...extra } as any)).items.map((o: any) => o.id);
      assert.deepStrictEqual(await list({}), []);
      assert.deepStrictEqual(await list({ includeInactive: true }), [own.id]);
      await refusedWith(() => customers.assignOwner(SUP, 'CTL', { customerIds: [c1.id], ownerId: own.id, reason: 'Back again' }), 409, 'OWNER_INACTIVE');
      await refusedWith(() => owners.linkStaff(SUP, 'CTL', own.id, { staffUserId: 'usr-new' }), 409, 'OWNER_INACTIVE');
      const back = await refusedWith(() => customers.setActive(SUP, 'CTL', gone.id, true, { reason: 'Opened again' }), 409, 'OWNER_INACTIVE');
      assert.match(back.message, /Vishnu is an inactive collection owner/);
      await customers.assignOwner(SUP, 'CTL', { customerIds: [gone.id], ownerId: free.id, reason: 'New owner' });
      await customers.setActive(SUP, 'CTL', gone.id, true, { reason: 'Opened again' });
      const revived = await owners.setActive(SUP, 'CTL', own.id, true, { reason: 'Came back' });
      assert.deepStrictEqual([revived.active, revived.deactivatedAt, revived.deactivateReason], [true, null, null]);
      assert.strictEqual((await auditsOf('OWNER_REACTIVATED', { ownerId: own.id })).length, 1);
    });

    await check('An assignment and a deactivation of the same owner at once, 15 rounds: never an active customer under an inactive owner, and never a 500', async () => {
      for (let i = 0; i < 15; i += 1) {
        const own = await owners.createOwner(SUP, 'CTL', { name: `Busy ${i}`, tallyGroup: `BUSY-${i}` } as any);
        const c = await makeCustomer();
        const [a, b] = await Promise.allSettled([
          customers.assignOwner(SUP, 'CTL', { customerIds: [c.id], ownerId: own.id, reason: 'Assign race' }),
          owners.setActive(SUP, 'CTL', own.id, false, { reason: 'Deactivate race' }),
        ]);
        const refusals = [a, b].filter((r) => r.status === 'rejected').map((r: any) => r.reason.getResponse?.().error ?? r.reason.message);
        assert.ok(refusals.every((code) => ['OWNER_INACTIVE', 'OWNER_IN_USE'].includes(code)), JSON.stringify(refusals));
        assert.strictEqual(refusals.length, 1, 'one of the two is refused, never both and never neither');
      }
      const { rows } = await pg.query(`SELECT count(*)::int AS n FROM customers c JOIN collection_owners o ON o.id = c."ownerId" WHERE c.active AND NOT o.active`);
      assert.strictEqual(rows[0].n, 0);
    });

    // ---------------------------------------------------------------- M3
    await check('A deactivated customer takes no price change: set and remove are 409 CUSTOMER_INACTIVE and write nothing; an active one does; a deactivation racing a price set never leaves a price written after it', async () => {
      const c = await makeCustomer();
      await prices.set(SUP, 'CTL', c.id, 'item-1', { price: 100, reason: 'Agreed' });
      await customers.setActive(SUP, 'CTL', c.id, false, { reason: 'Closed' });
      const set = await refusedWith(() => prices.set(SUP, 'CTL', c.id, 'item-1', { price: 120, reason: 'Agreed' }), 409, 'CUSTOMER_INACTIVE');
      assert.match(set.message, /is deactivated: reactivate it/);
      await refusedWith(() => prices.remove(SUP, 'CTL', c.id, 'item-1', { reason: 'Gone' }), 409, 'CUSTOMER_INACTIVE');
      assert.strictEqual(await prisma.customerPriceChange.count({ where: { customerId: c.id } }), 1);
      await customers.setActive(SUP, 'CTL', c.id, true, { reason: 'Opened' });
      await prices.remove(SUP, 'CTL', c.id, 'item-1', { reason: 'Gone' });
      for (let i = 0; i < 10; i += 1) {
        const d = await makeCustomer();
        const [p, off] = await Promise.allSettled([prices.set(SUP, 'CTL', d.id, 'item-1', { price: 50 + i, reason: 'Agreed' }), customers.setActive(SUP, 'CTL', d.id, false, { reason: 'Closed' })]);
        assert.strictEqual(off.status, 'fulfilled');
        if (p.status === 'rejected') assert.strictEqual((p as any).reason.getResponse().error, 'CUSTOMER_INACTIVE');
        const { rows: after } = await pg.query(`SELECT count(*)::int AS n FROM customer_price_changes ch JOIN customer_audit_logs l ON l."customerId" = ch."customerId" AND l.action = 'CUSTOMER_DEACTIVATED' WHERE ch."customerId" = $1 AND ch."changedAt" > l."createdAt"`, [d.id]);
        assert.strictEqual(after[0].n, 0, 'no price change after the deactivation');
      }
    });

    await check('The sister mark: one customer per sister company in a book (409 SISTER_CUSTOMER_TAKEN naming it; two at once give one), never the book itself, never on a deactivated customer; the mark takes the owner, series and shelf life off; it comes off again, and the name is never read', async () => {
      const owner = await owners.createOwner(SUP, 'CTL', { name: 'Anil', tallyGroup: 'ANIL' } as any);
      const a = await makeCustomer({ ownerId: owner.id, channel: 'RETAIL', channelSource: 'MANUAL', seriesPrefix: 'CR', minShelfLifeDays: 30, name: 'Food Solutions', tallyGroupPending: 'ANIL' });
      const b = await makeCustomer({ name: 'Lulu Hypermarket Food Solutions' });
      const marked = await customers.setSisterCompany(SUP, 'CTL', a.id, { sisterCompany: 'FS', reason: 'It is our sister' });
      assert.deepStrictEqual([marked.sisterCompany, marked.ownerId, marked.channel, marked.seriesPrefix, marked.minShelfLifeDays, marked.tallyGroupPending], ['FS', null, 'INSTITUTIONAL', 'CW', 0, null]);
      const [line] = await auditsOf('CUSTOMER_SISTER_COMPANY_CHANGED', { customerId: a.id });
      assert.match(line.detail, /sister company — → FS \(collection owner Anil removed; channel Retail → Institutional \(series CW\); minimum shelf life 30 days → none\): It is our sister/);
      await customers.setSisterCompany(SUP, 'CTL', a.id, { sisterCompany: 'FS', reason: 'Again' });
      assert.strictEqual((await auditsOf('CUSTOMER_SISTER_COMPANY_CHANGED', { customerId: a.id })).length, 1, 'the same mark again is no change');
      const taken = await refusedWith(() => customers.setSisterCompany(SUP, 'CTL', b.id, { sisterCompany: 'FS', reason: 'Also' }), 409, 'SISTER_CUSTOMER_TAKEN');
      assert.deepStrictEqual(taken.details, { customerId: a.id });
      await refusedWith(() => customers.setSisterCompany(SUP, 'CTL', b.id, { sisterCompany: 'CTL', reason: 'Itself' }), 400, 'SISTER_SELF');
      await customers.setSisterCompany(SUP, 'CTL', a.id, { sisterCompany: null, reason: 'Not any more' });
      const [one, two] = await Promise.allSettled([
        customers.setSisterCompany(SUP, 'CTL', a.id, { sisterCompany: 'FS', reason: 'First' }),
        customers.setSisterCompany(SUP, 'CTL', b.id, { sisterCompany: 'FS', reason: 'Second' }),
      ]);
      assert.deepStrictEqual([one.status, two.status].sort(), ['fulfilled', 'rejected']);
      assert.strictEqual(([one, two].find((r) => r.status === 'rejected') as any).reason.getResponse().error, 'SISTER_CUSTOMER_TAKEN');
      assert.strictEqual(await prisma.customer.count({ where: { companyId: 'CTL', sisterCompany: 'FS' } }), 1);
      const off = await makeCustomer({ active: false });
      await refusedWith(() => customers.setSisterCompany(SUP, 'FS' === 'FS' ? 'CTL' : 'CTL', off.id, { sisterCompany: 'FS', reason: 'Closed one' }), 409, 'CUSTOMER_INACTIVE');
      // Taking the mark off a deactivated customer is allowed
      const sister = await prisma.customer.findFirstOrThrow({ where: { companyId: 'CTL', sisterCompany: 'FS' } });
      await customers.setActive(SUP, 'CTL', sister.id, false, { reason: 'Closed' });
      await customers.setSisterCompany(SUP, 'CTL', sister.id, { sisterCompany: null, reason: 'Off' });
    });

    await check('A new customer is Institutional on the form\'s default, the name never read ("Lulu Hypermarket" too); a chosen channel bills on its own series; channelSource says which', async () => {
      const lulu = await customers.createCustomer(SUP, 'CTL', { code: 'LULU-1', ...fields({ name: 'Lulu Hypermarket', customerType: CustomerType.RETAIL }) } as any);
      const kept = await prisma.customer.findUniqueOrThrow({ where: { companyId_code: { companyId: 'CTL', code: 'LULU-1' } } });
      assert.deepStrictEqual([lulu.channel, kept.channel, kept.channelSource, kept.seriesPrefix], ['INSTITUTIONAL', CustomerChannel.INSTITUTIONAL, 'DEFAULT', 'CW']);
      await customers.createCustomer(SUP, 'CTL', { code: 'LULU-2', ...fields({ name: 'Any name' }), channel: CustomerChannel.LULU } as any);
      const chosen = await prisma.customer.findUniqueOrThrow({ where: { companyId_code: { companyId: 'CTL', code: 'LULU-2' } } });
      assert.deepStrictEqual([chosen.channel, chosen.channelSource, chosen.seriesPrefix], ['LULU', 'MANUAL', 'CLU']);
      const fs = await customers.createCustomer(SUP, 'FS', { code: 'LULU-3', ...fields(), channel: CustomerChannel.RETAIL } as any);
      assert.strictEqual(fs.seriesPrefix, 'FR');
    });

    await check("The customer CSV: exported with active and sister_company, imported unedited as NO_CHANGES; active = no deactivates and yes reactivates with the reason CSV; a new row with active = no is added deactivated; a row of the sister ledger or a wrong sister mark is refused; all or nothing", async () => {
      const book = 'FS';
      // A book of its own, small: the volume rows stay out of the file by living in CTL and FS with codes starting C
      const mk = (code: string, over: Record<string, unknown> = {}) => makeCustomer({ companyId: book, code, name: `Book ${code}`, ...over });
      const [p, q, r] = [await mk('CSV-1'), await mk('CSV-2', { active: false }), await mk('CSV-3')];
      const sister = await mk('CSV-S', { sisterCompany: 'CTL' });
      const inactiveOwner = await owners.createOwner(SUP, book, { name: 'Off duty', tallyGroup: 'OFF DUTY' } as any);
      const stuck = await mk('CSV-4', { active: false, ownerId: inactiveOwner.id });
      await owners.setActive(SUP, book, inactiveOwner.id, false, { reason: 'Left' });
      const file = (codes: string[]) => {
        // The exported rows of the codes named, as the export writes them
        return (all: string) => {
          const grid = parseCsv(all);
          return toCsv(grid[0], grid.slice(1).filter((x) => codes.includes(x[0])));
        };
      };
      const exported = (await importer.exportCsv(book)).csv;
      const header = parseCsv(exported)[0];
      assert.deepStrictEqual(header.slice(-2), ['active', 'sister_company']);
      assert.deepStrictEqual(header, [...CUSTOMER_CSV_COLUMNS]);
      const rowOf = (code: string) => parseCsv(exported).find((x) => x[0] === code)!;
      assert.deepStrictEqual([rowOf('CSV-1').slice(-2), rowOf('CSV-2').slice(-2), rowOf('CSV-S').slice(-2)], [['yes', ''], ['no', ''], ['yes', 'CTL']]);
      const codes = ['CSV-1', 'CSV-2', 'CSV-3', 'CSV-S', 'CSV-4'];
      const asIs = file(codes)(exported);
      await refusedWith(() => importer.importCsv(SUP, book, asIs), 400, 'NO_CHANGES');
      const edit = (code: string, column: string, value: string) => (csv: string) => {
        const grid = parseCsv(csv);
        const i = grid[0].indexOf(column);
        const line = grid.slice(1).find((x) => x[0] === code)!;
        line[i] = value;
        return toCsv(grid[0], grid.slice(1));
      };
      const steps = [edit('CSV-1', 'active', 'no'), edit('CSV-2', 'active', 'yes')].reduce((csv, fn) => fn(csv), asIs);
      const done = await importer.importCsv(SUP, book, steps);
      assert.deepStrictEqual(done, { created: 0, updated: 2 });
      assert.deepStrictEqual([(await prisma.customer.findUniqueOrThrow({ where: { id: p.id } })).active, (await prisma.customer.findUniqueOrThrow({ where: { id: q.id } })).active], [false, true]);
      const [off] = await auditsOf('CUSTOMER_DEACTIVATED', { customerId: p.id });
      assert.strictEqual(off.reason, 'CSV');
      assert.strictEqual((await auditsOf('CUSTOMER_REACTIVATED', { customerId: q.id }))[0].reason, 'CSV');
      // A new row, inactive: added and deactivated in the same file
      const row = (over: Record<string, string>) => {
        const values = Object.fromEntries(CUSTOMER_CSV_COLUMNS.map((c) => [c, '']));
        Object.assign(values, { code: 'CSV-NEW', name: 'Added by file', customer_type: 'HORECA', address: 'a', area: 'b', pincode: '682001', state_code: '32', phone: '9847012345', active: 'no' }, over);
        return toCsv([...CUSTOMER_CSV_COLUMNS], [CUSTOMER_CSV_COLUMNS.map((c) => values[c])]);
      };
      assert.deepStrictEqual(await importer.importCsv(SUP, book, row({})), { created: 1, updated: 0 });
      const added = await prisma.customer.findUniqueOrThrow({ where: { companyId_code: { companyId: book, code: 'CSV-NEW' } } });
      assert.deepStrictEqual([added.active, added.channel, added.sisterCompany], [false, 'INSTITUTIONAL', null]);
      assert.strictEqual((await auditsOf('CUSTOMER_DEACTIVATED', { customerId: added.id }))[0].reason, 'CSV');
      // Refused rows: said in the preview, and nothing of the file is applied
      const refused = async (csv: string, text: RegExp) => {
        const preview: any = await importer.previewImport(SUP, book, csv, { skip: 0, limit: 25, page: 1 } as any);
        assert.ok(preview.invalid >= 1 && preview.items.some((i: any) => text.test(i.error ?? '')), JSON.stringify(preview.items.map((i: any) => i.error)));
        await refusedWith(() => importer.importCsv(SUP, book, csv), 400, 'ROWS_REFUSED');
      };
      const before = await prisma.customer.findUniqueOrThrow({ where: { id: r.id } });
      const sisterChanged = edit('CSV-S', 'name', 'Another name')(edit('CSV-3', 'active', 'no')(file(codes)((await importer.exportCsv(book)).csv)));
      await refused(sisterChanged, /is the sister company's ledger/);
      assert.deepStrictEqual((await prisma.customer.findUniqueOrThrow({ where: { id: r.id } })).active, before.active, 'all or nothing: the good row was not applied');
      const sisterOff = edit('CSV-S', 'active', 'no')(file(codes)((await importer.exportCsv(book)).csv));
      await refused(sisterOff, /is the sister company's ledger/);
      await refused(edit('CSV-3', 'sister_company', 'CTL')(file(codes)((await importer.exportCsv(book)).csv)), /sister mark is set on the customer's page/);
      await refused(edit('CSV-3', 'active', 'maybe')(file(codes)((await importer.exportCsv(book)).csv)), /active: "maybe" is not yes or no/);
      await refused(edit('CSV-4', 'active', 'yes')(file(codes)((await importer.exportCsv(book)).csv)), /its collection owner Off duty is inactive/);
      assert.strictEqual((await prisma.customer.findUniqueOrThrow({ where: { id: stuck.id } })).active, false);
      assert.ok(sister.id);
    });

    await check(`A customer CSV that touched ${ANALYZE_FROM_ROWS} customers or more has the table analysed after it commits, once, and logs it; a smaller one does not; a busy table (5 seconds at most) or a database user that may not analyse it is logged, and the import stands`, async () => {
      const logged: [string, string][] = [];
      const touched = `Customer CSV (CTL), ${ANALYZE_FROM_ROWS.toLocaleString('en-IN')} customers touched: ANALYZE customers`;
      const listen = (service: CustomerImportService) => ((service as any).logger = { log: (m: string) => logged.push(['log', m]), warn: (m: string) => logged.push(['warn', m]) });
      listen(importer);
      const grid = (phone: string, count: number, from = 1) =>
        toCsv([...CUSTOMER_CSV_COLUMNS], Array.from({ length: count }, (_, i) => {
          const values: Record<string, string> = { code: `BULK-${from + i}`, name: `Bulk customer ${from + i}`, customer_type: 'RETAIL', address: 'a', area: 'b', pincode: '682001', state_code: '32', phone, active: 'yes' };
          return CUSTOMER_CSV_COLUMNS.map((c) => values[c] ?? '');
        }));
      const stats = async () => {
        const { rows } = await pg.query(`SELECT s.analyze_count::int AS n, c.reltuples::int AS tuples FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.relname = 'customers'`);
        return rows[0] as { n: number; tuples: number };
      };
      const first = await stats();
      assert.deepStrictEqual(await importer.importCsv(SUP, 'CTL', grid('9847000001', ANALYZE_FROM_ROWS - 1)), { created: ANALYZE_FROM_ROWS - 1, updated: 0 });
      assert.deepStrictEqual([(await stats()).n - first.n, logged.length], [0, 0], 'one short of the number: nothing');
      // Changed and added customers count together; what is analysed is the committed file
      assert.deepStrictEqual(await importer.importCsv(SUP, 'CTL', grid('9847000002', ANALYZE_FROM_ROWS)), { created: 1, updated: ANALYZE_FROM_ROWS - 1 });
      const second = await stats();
      assert.strictEqual(second.n - first.n, 1);
      const { rows: whole } = await pg.query('SELECT count(*)::int AS n FROM customers');
      assert.strictEqual(second.tuples, whole[0].n, 'the new rows were committed before it ran');
      assert.deepStrictEqual(logged.splice(0).map(([level, m]) => [level, m.replace(/\d+ ms$/, 'N ms')]), [['log', `${touched} took N ms`]]);
      // A VACUUM or another ANALYZE holds the table: waited for 5 seconds, then left
      await pg.query('BEGIN');
      await pg.query('LOCK TABLE customers IN SHARE UPDATE EXCLUSIVE MODE');
      const started = Date.now();
      try {
        assert.deepStrictEqual(await importer.importCsv(SUP, 'CTL', grid('9847000003', ANALYZE_FROM_ROWS)), { created: 0, updated: ANALYZE_FROM_ROWS });
      } finally {
        await pg.query('ROLLBACK');
      }
      assert.ok(Date.now() - started >= 5_000);
      assert.deepStrictEqual(logged.splice(0), [['warn', `${touched} failed (55P03): left to autoanalyze`]]);
      assert.strictEqual((await stats()).n, second.n);
      assert.strictEqual(await prisma.customer.count({ where: { companyId: 'CTL', code: { startsWith: 'BULK-' }, phone: { contains: '9847000003' } } }), ANALYZE_FROM_ROWS, 'the import stands');
      // A user with the rows but not the table: PostgreSQL only warns
      await pg.query(`CREATE ROLE scratch_writer LOGIN PASSWORD 'scratch'`);
      const other = new URL(url!);
      other.username = 'scratch_writer';
      other.password = 'scratch';
      const limited = new PrismaClient({ datasources: { db: { url: other.toString() } } });
      try {
        await pg.query('GRANT USAGE ON SCHEMA public TO scratch_writer');
        await pg.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO scratch_writer');
        const service = new CustomerImportService(limited as any, new CustomersService(limited as any, standing, {} as any, catalog));
        listen(service);
        assert.deepStrictEqual(await service.importCsv(SUP, 'CTL', grid('9847000004', ANALYZE_FROM_ROWS)), { created: 0, updated: ANALYZE_FROM_ROWS });
        assert.deepStrictEqual(logged.splice(0), [['warn', `${touched} was skipped by PostgreSQL (the database user may not analyse the table): left to autoanalyze`]]);
        assert.strictEqual((await stats()).n, second.n);
      } finally {
        await limited.$disconnect();
        await pg.query('DROP OWNED BY scratch_writer');
        await pg.query('DROP ROLE scratch_writer');
      }
      // A refused file analyses nothing
      await refusedWith(() => importer.importCsv(SUP, 'CTL', grid('9847000004', ANALYZE_FROM_ROWS)), 400, 'NO_CHANGES');
      assert.deepStrictEqual([logged.length, (await stats()).n], [0, second.n]);
    });

    await check('The keys agree: nameKeyOf in the code is what the unique index holds', async () => {
      const { rows } = await pg.query(`SELECT name, "nameKey" FROM collection_owners WHERE "companyId" = 'CTL'`);
      for (const r of rows) assert.strictEqual(r.nameKey, nameKeyOf(r.name));
    });
  } finally {
    await prisma.$disconnect();
    await pg.end();
  }

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed on PostgreSQL`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();
