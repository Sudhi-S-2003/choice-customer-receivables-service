/**
 * analytics' credit-note sweeps on volume, on a real PostgreSQL (S3-BUILD-CONTRACT.md 7.5 and 7.6, background-jobs.md 1a). Under a
 * made-up company: 2 000 customers, 30 000 notes (25 500 issued, 6 000 of them reversed, the rest waiting or rejected; issue and
 * reversal times with ties) and 10 000 allocations to as many bills, then ANALYZE. As the reader role, through
 * v_analytics_credit_notes, each sweep's chunk, built as analytics builds it (sale-facts.service.ts sourceReadSql):
 *
 *   NOTES_ISSUED    WHERE issued_at IS NOT NULL AND (issued_at, credit_note_id) > ($1, $2) [AND ... <= ($3, $4)]
 *                   ORDER BY issued_at, credit_note_id LIMIT 100        a range of credit_notes_issuedAt_id_issued_idx
 *   NOTES_REVERSED  WHERE reversed_at IS NOT NULL AND (reversed_at, credit_note_id) > ($1, $2) [AND ... <= ($3, $4)]
 *                   ORDER BY reversed_at, credit_note_id LIMIT 100      a range of credit_notes_reversedAt_id_reversed_idx
 *
 * Custom and generic plans: a range of the index, no Seq Scan on credit_notes or its allocations, no Sort, inside the chunk's time
 * budget. The overlap re-read (bounded by ($3, $4)) is still a range of the index with no Seq Scan on credit_notes; for a small
 * window the planner may sort the bounded rows. Two consecutive pages after a mark neither repeat nor skip a row while notes are issued or reversed between
 * them.
 *
 * Throwaway databases only. It writes rows under its own made-up company and removes them afterwards, and it refuses port 5432
 * and any database whose name does not say it is throwaway. The URL's user must be able to SET ROLE to the reader role (the
 * database owner as a superuser, on a throwaway database). Prepare it as for the credit-notes exercise:
 *
 *   CUSTOMER_DATABASE_URL=<url> npx prisma migrate deploy
 *   CUSTOMER_DATABASE_URL=<url> npm run db:views
 *   CREDIT_NOTE_SWEEP_TEST_DATABASE_URL=<url> npm run test:credit-note-sweep-db
 */
import * as assert from 'assert';
import { Client } from 'pg';

const url = process.env.CREDIT_NOTE_SWEEP_TEST_DATABASE_URL;
const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;
const READER = 'choice_customer_reader';
const NOTES = 30000;
const CUSTOMERS = 2000;
const ALLOCATIONS = 10000;
// One chunk's read, from EXPLAIN ANALYZE: 100 rows off an index range take about a millisecond; the budget leaves room for a busy box
const CHUNK_BUDGET_MS = 100;

/** The two sweeps over the view: its watermark column, the table column behind it, and the partial index that serves it. */
const SWEEPS = [
  { name: 'NOTES_ISSUED', time: 'issued_at', column: 'issuedAt', index: 'credit_notes_issuedAt_id_issued_idx' },
  { name: 'NOTES_REVERSED', time: 'reversed_at', column: 'reversedAt', index: 'credit_notes_reversedAt_id_reversed_idx' },
] as const;
type Sweep = (typeof SWEEPS)[number];

/** A chunk read as analytics builds it: "t IS NOT NULL" first (what the partial index holds), then the mark, then the overlap bound. */
function chunkSql(s: Sweep, bounded = false): string {
  const where = [`${s.time} IS NOT NULL`, `(${s.time}, credit_note_id) > ($1::timestamptz, $2::text)`];
  if (bounded) where.push(`(${s.time}, credit_note_id) <= ($3::timestamptz, $4::text)`);
  return `SELECT credit_note_id AS id, ${s.time} AS t FROM v_analytics_credit_notes WHERE ${where.join(' AND ')} ORDER BY ${s.time}, credit_note_id LIMIT 100`;
}

function refuseUnsafeDatabase() {
  if (!url) {
    console.error('Set CREDIT_NOTE_SWEEP_TEST_DATABASE_URL to a throwaway database.');
    process.exit(2);
  }
  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  if ((parsed.port || '5432') === '5432') {
    console.error('Refused: this test never runs against port 5432.');
    process.exit(2);
  }
  if (!THROWAWAY.test(database) && process.env.CREDIT_NOTE_SWEEP_TEST_I_MEAN_IT !== database) {
    console.error(`Refused: "${database}" does not look like a throwaway database. Name it with scratch, throwaway, tmp, temp or test, or set CREDIT_NOTE_SWEEP_TEST_I_MEAN_IT to its name.`);
    process.exit(2);
  }
}

const results: { name: string; ok: boolean; error?: string }[] = [];

async function check(name: string, run: () => Promise<unknown>) {
  try {
    await run();
    results.push({ name, ok: true });
  } catch (err: any) {
    results.push({ name, ok: false, error: err?.message ?? String(err) });
  }
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

/** Every node of an EXPLAIN (FORMAT JSON) plan. */
function nodesOf(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

/** One line per node, indented, for the log. */
function describe(plan: PlanNode, depth = 0): string[] {
  const on = plan['Index Name'] ? ` using ${plan['Index Name']}` : '';
  const rel = plan['Relation Name'] ? ` on ${plan['Relation Name']}` : '';
  return [`${'  '.repeat(depth)}${plan['Node Type']}${on}${rel}`, ...(plan.Plans ?? []).flatMap((p) => describe(p, depth + 1))];
}

/**
 * The plan reads the notes as a range of the sweep's partial index, with no sequential scan on credit_notes or its allocations,
 * and no sort: the order is the index's. A read bounded on both sides (the overlap re-read) may sort its bounded rows, which the
 * planner prefers for a small window.
 */
function assertIndexRange(plan: PlanNode, index: string, boundedRead = false) {
  const nodes = nodesOf(plan);
  const text = describe(plan).join('\n');
  assert.ok(
    nodes.some((n) => /^Index (Only )?Scan$/.test(n['Node Type']) && n['Index Name'] === index && n['Relation Name'] === 'credit_notes'),
    `the plan does not read ${index}:\n${text}`,
  );
  for (const table of ['credit_notes', 'credit_note_allocations']) {
    assert.ok(!nodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === table), `Seq Scan on ${table}:\n${text}`);
  }
  if (!boundedRead) {
    assert.ok(!nodes.some((n) => n['Node Type'] === 'Sort' || n['Node Type'] === 'Incremental Sort'), `a sort: the order must be the index's:\n${text}`);
  }
}

async function main() {
  refuseUnsafeDatabase();
  const owner = new Client({ connectionString: url });
  const reader = new Client({ connectionString: url });
  await owner.connect();
  await reader.connect();
  await reader.query(`SET ROLE ${READER}`);
  const run = Date.now().toString(36);
  const companyId = `CVOL${run}`;
  const prefix = `cvol${run}-`;
  const base = '2026-06-01T00:00:00Z';
  const log: string[] = [];

  try {
    // ------------------------------------------------------------------ Volume
    await owner.query('BEGIN');
    await owner.query(
      `INSERT INTO customers (id, "companyId", code, name, "customerType", address, area, pincode, "distanceKm", phone, "stateCode", "creditLimit", "currentOutstanding", "creditDays")
       SELECT $1::text || 'cus-' || lpad(g::text, 5, '0'), $2::text, 'CV' || g, 'Volume customer ' || g, 'RETAIL', 'a', 'b', '695001', 1, '1', '32', 0, 0, 30
       FROM generate_series(1, $3::int) g`,
      [prefix, companyId, CUSTOMERS],
    );
    // One in ten waiting and one in twenty rejected (never issued); one in five reversed (issued first, so it keeps its issuedAt).
    // Issue times come in threes and reversal times in pairs, so ties are broken by the id
    await owner.query(
      `INSERT INTO credit_notes (id, "companyId", "cnNo", kind, status, "customerId", reason, "isInterState", subtotal, "cgstAmount", "sgstAmount", "igstAmount",
                                 total, "approvalReasons", "sourceRequestId", "createdBy", "createdAt", "issuedAt", "reversedAt")
       SELECT $1::text || lpad(g::text, 6, '0'), $2::text,
              CASE WHEN g % 10 = 0 OR g % 20 = 1 THEN NULL ELSE 'CV/CN-' || g END,
              'GOODS_RETURN',
              (CASE WHEN g % 10 = 0 THEN 'AWAITING_APPROVAL' WHEN g % 20 = 1 THEN 'REJECTED' WHEN g % 5 = 3 THEN 'REVERSED' ELSE 'ISSUED' END)::"CreditNoteStatus",
              $1::text || 'cus-' || lpad((1 + g % $4::int)::text, 5, '0'), 'GOODS_RETURNED', false, 100, 2.5, 2.5, 0, 105, '[]'::jsonb, $1::text || 'req-' || g, 'usr-test',
              $3::timestamptz + make_interval(secs => g * 60),
              CASE WHEN g % 10 = 0 OR g % 20 = 1 THEN NULL ELSE $3::timestamptz + make_interval(secs => (g - g % 3) * 60 + 30) END,
              CASE WHEN g % 5 = 3 THEN $3::timestamptz + make_interval(secs => (g - g % 10) * 60 + 3645) END
       FROM generate_series(1, $5::int) g`,
      [prefix, companyId, base, CUSTOMERS, NOTES],
    );
    // Each allocated note settles its own bill (credit_note_allocations.billId references customer_bills)
    await owner.query(
      `INSERT INTO customer_bills (id, "companyId", "customerId", ref, "billDate", "dueDate", amount, pending)
       SELECT 'bill-' || n.id, n."companyId", n."customerId", 'CW-' || right(n.id, 6), DATE '2026-06-01', DATE '2026-07-01', 105, 0
       FROM credit_notes n WHERE n."companyId" = $1 AND n."issuedAt" IS NOT NULL ORDER BY n.id LIMIT $2::int`,
      [companyId, ALLOCATIONS],
    );
    await owner.query(
      `INSERT INTO credit_note_allocations (id, "creditNoteId", "billId", ref, amount, source, "createdBy")
       SELECT n.id || '-a', n.id, 'bill-' || n.id, 'CW-' || right(n.id, 6), 105, 'ISSUE', 'usr-test'
       FROM credit_notes n WHERE n."companyId" = $1 AND n."issuedAt" IS NOT NULL ORDER BY n.id LIMIT $2::int`,
      [companyId, ALLOCATIONS],
    );
    await owner.query('COMMIT');
    await owner.query('ANALYZE customers, customer_bills, credit_notes, credit_note_allocations');
    const counts = (await owner.query(
      `SELECT count(*)::int AS notes, count(*) FILTER (WHERE "issuedAt" IS NOT NULL)::int AS issued, count(*) FILTER (WHERE "reversedAt" IS NOT NULL)::int AS reversed,
              (SELECT count(*)::int FROM credit_note_allocations a JOIN credit_notes m ON m.id = a."creditNoteId" WHERE m."companyId" = $1) AS allocations
       FROM credit_notes WHERE "companyId" = $1`,
      [companyId],
    )).rows[0];
    log.push(`volume: ${CUSTOMERS} customers, ${counts.notes} notes (${counts.issued} issued, ${counts.reversed} reversed), ${counts.allocations} allocations`);

    for (const s of SWEEPS) {
      // A mark in the middle of this run's rows for the sweep, and an overlap bound 300 rows further on
      const markAt = async (offset: number) =>
        (await owner.query(
          `SELECT "${s.column}" AS t, id FROM credit_notes WHERE "companyId" = $1 AND "${s.column}" IS NOT NULL ORDER BY "${s.column}", id OFFSET $2::int LIMIT 1`,
          [companyId, offset],
        )).rows[0] as { t: Date; id: string };
      const total = s.name === 'NOTES_ISSUED' ? counts.issued : counts.reversed;
      const mark = await markAt(Math.floor(total / 2));
      const bound = await markAt(Math.floor(total / 2) + 300);
      const markParams = [mark.t.toISOString(), mark.id];
      const boundParams = [...markParams, bound.t.toISOString(), bound.id];
      const sql = chunkSql(s);

      // ---------------------------------------------------------------- The plans, through the view, as the reader
      await check(`${s.name}: the chunk through v_analytics_credit_notes, as ${READER}: a range of ${s.index} (custom plan), no Seq Scan, no Sort`, async () => {
        const plan = (await reader.query(`EXPLAIN (FORMAT JSON) ${sql}`, markParams)).rows[0]['QUERY PLAN'][0].Plan as PlanNode;
        log.push(`${s.name} custom plan:`, ...describe(plan).map((l) => `  ${l}`));
        assertIndexRange(plan, s.index);
      });

      await check(`${s.name}: the overlap re-read (bounded by ($3, $4)): still a range of ${s.index}, no Seq Scan on credit_notes (a sort of the bounded rows allowed)`, async () => {
        const plan = (await reader.query(`EXPLAIN (FORMAT JSON) ${chunkSql(s, true)}`, boundParams)).rows[0]['QUERY PLAN'][0].Plan as PlanNode;
        log.push(`${s.name} bounded plan:`, ...describe(plan).map((l) => `  ${l}`));
        assertIndexRange(plan, s.index, true);
      });

      await check(`${s.name}: the chunk as a prepared statement's generic plan: still a range of ${s.index}`, async () => {
        await reader.query('SET plan_cache_mode = force_generic_plan');
        await reader.query(`PREPARE sweep_chunk(timestamptz, text) AS ${sql}`);
        const plan = (await reader.query(`EXPLAIN (FORMAT JSON) EXECUTE sweep_chunk('${markParams[0]}', '${markParams[1]}')`)).rows[0]['QUERY PLAN'][0].Plan as PlanNode;
        log.push(`${s.name} generic plan:`, ...describe(plan).map((l) => `  ${l}`));
        assertIndexRange(plan, s.index);
        await reader.query('DEALLOCATE sweep_chunk');
        await reader.query('RESET plan_cache_mode');
      });

      await check(`${s.name}: a chunk finishes inside its budget (${CHUNK_BUDGET_MS} ms, EXPLAIN ANALYZE) and reads 100 rows`, async () => {
        const times: number[] = [];
        for (let i = 0; i < 5; i += 1) {
          const out = (await reader.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, markParams)).rows[0]['QUERY PLAN'][0];
          assert.strictEqual(out.Plan['Actual Rows'], 100);
          times.push(out['Execution Time']);
        }
        log.push(`${s.name} chunk execution times (ms): ${times.map((t) => t.toFixed(2)).join(', ')}`);
        assert.ok(Math.max(...times) < CHUNK_BUDGET_MS, `slowest ${Math.max(...times)} ms`);
      });

      // ---------------------------------------------------------------- Keyset pages while notes arrive
      await check(`${s.name}: two consecutive pages after a mark neither repeat nor skip a row while notes are ${s.name === 'NOTES_ISSUED' ? 'issued and inserted' : 'reversed'} between them`, async () => {
        const page1 = (await reader.query(sql, markParams)).rows as { id: string; t: Date }[];
        assert.strictEqual(page1.length, 100);
        const last1 = page1[page1.length - 1];
        const at = (ms: number) => new Date(last1.t.getTime() + ms).toISOString();
        let ahead: string[];
        let notThere: string[];

        if (s.name === 'NOTES_ISSUED') {
          // Between the pages, as the business goes on:
          //  - ahead of the cursor: a note issued at the cursor's very moment (a tie, broken by an id after it), one issued a little
          //    later, and a waiting note of this run approved now (its issuedAt set inside page 2's range): all three in page 2;
          //  - behind the cursor: a note issued before it (a late commit). The cursor has passed it, so page 2 must not show it
          //    (no repeat); analytics' overlap re-read behind the watermark is what catches such rows;
          //  - a new waiting note, never issued: in no page.
          const insert = (id: string, issuedAt: string | null, status: string) =>
            owner.query(
              `INSERT INTO credit_notes (id, "companyId", "cnNo", kind, status, "customerId", reason, "isInterState", subtotal, "cgstAmount", "sgstAmount", "igstAmount",
                                         total, "approvalReasons", "sourceRequestId", "createdBy", "createdAt", "issuedAt")
               VALUES ($1, $2, $3, 'GOODS_RETURN', $4::"CreditNoteStatus", $5, 'GOODS_RETURNED', false, 100, 2.5, 2.5, 0, 105, '[]'::jsonb, $1, 'usr-test', now(), $6::timestamptz)`,
              [id, companyId, issuedAt ? `CV/CN-${id}` : null, status, `${prefix}cus-00001`, issuedAt],
            );
          const tieAhead = `${last1.id}z`;
          const later = `${prefix}later`;
          const behind = `${prefix}behind`;
          const waiting = `${prefix}waiting`;
          await insert(tieAhead, last1.t.toISOString(), 'ISSUED');
          await insert(later, at(20 * 1000), 'ISSUED');
          await insert(behind, at(-30 * 60 * 1000), 'ISSUED');
          await insert(waiting, null, 'AWAITING_APPROVAL');
          const approved = (await owner.query(
            `UPDATE credit_notes SET status = 'ISSUED', "issuedAt" = $2::timestamptz, "cnNo" = 'CV/CN-approved'
             WHERE id = (SELECT id FROM credit_notes WHERE "companyId" = $1 AND "issuedAt" IS NULL AND status = 'AWAITING_APPROVAL' AND id <> $3 ORDER BY id LIMIT 1)
             RETURNING id`,
            [companyId, at(40 * 1000), waiting],
          )).rows[0].id as string;
          ahead = [tieAhead, later, approved];
          notThere = [behind, waiting];
        } else {
          // Between the pages, the supervisor reverses three issued notes of this run:
          //  - one at the cursor's very moment, with an id after the cursor's (a tie): in page 2;
          //  - one a little later: in page 2;
          //  - one dated before the cursor (a late commit): the cursor has passed it, so page 2 must not show it;
          //  - an issued note never reversed: in no page.
          const reverse = (afterId: string, reversedAt: string) =>
            owner.query(
              `UPDATE credit_notes SET status = 'REVERSED', "reversedAt" = $3::timestamptz, "reversedBy" = 'usr-test', "reversalReason" = 'Volume test'
               WHERE id = (SELECT id FROM credit_notes WHERE "companyId" = $1 AND status = 'ISSUED' AND "reversedAt" IS NULL AND id > $2 ORDER BY id LIMIT 1)
               RETURNING id`,
              [companyId, afterId, reversedAt],
            ).then((r) => r.rows[0].id as string);
          const tie = await reverse(last1.id, last1.t.toISOString());
          const later = await reverse(tie, at(20 * 1000));
          const behind = await reverse(later, at(-30 * 60 * 1000));
          const never = (await owner.query(
            `SELECT id FROM credit_notes WHERE "companyId" = $1 AND status = 'ISSUED' AND "reversedAt" IS NULL AND id > $2 ORDER BY id LIMIT 1`,
            [companyId, behind],
          )).rows[0].id as string;
          ahead = [tie, later];
          notThere = [behind, never];
        }

        const page2 = (await reader.query(sql, [last1.t.toISOString(), last1.id])).rows as { id: string; t: Date }[];
        assert.strictEqual(page2.length, 100);
        const ids2 = page2.map((r) => r.id);
        // No repeat: no row of page 1 comes back
        const seen = new Set(page1.map((r) => r.id));
        assert.deepStrictEqual(ids2.filter((id) => seen.has(id)), [], 'a row repeated');
        assert.strictEqual(new Set(ids2).size, 100, 'a row twice in page 2');
        // No skip: page 2 is exactly every row after page 1's last and up to its own last, in order, read from the table with a
        // closed range (another shape of query than the sweep)
        const last2 = page2[page2.length - 1];
        const between = (await owner.query(
          `SELECT id FROM credit_notes WHERE "${s.column}" IS NOT NULL AND ("${s.column}", id) > ($1::timestamptz, $2::text) AND ("${s.column}", id) <= ($3::timestamptz, $4::text) ORDER BY "${s.column}", id`,
          [last1.t.toISOString(), last1.id, last2.t.toISOString(), last2.id],
        )).rows.map((r) => r.id as string);
        assert.deepStrictEqual(ids2, between, 'page 2 skipped or reordered a row');
        // What arrived ahead of the cursor is in page 2; what is behind it, or does not qualify, is not
        for (const id of ahead) assert.ok(ids2.includes(id), `${id} is missing from page 2`);
        for (const id of notThere) assert.ok(!ids2.includes(id), `${id} is in page 2`);
        // The tie at the cursor's moment comes before any later row
        assert.ok(page2[ids2.indexOf(ahead[0])].t.getTime() === last1.t.getTime(), 'the tie keeps the cursor\'s moment');
        log.push(`${s.name} pages: page 1 ${page1[0].id}..${last1.id}, page 2 ${ids2[0]}..${last2.id}; page 2 took ${ahead.length} new rows, left out ${notThere.length}`);
      });
    }
  } finally {
    // Only this run's made-up company (allocations go with their notes)
    await owner.query('ROLLBACK').catch(() => undefined);
    await owner.query('DELETE FROM credit_notes WHERE "companyId" = $1', [companyId]);
    await owner.query('DELETE FROM customer_bills WHERE "companyId" = $1', [companyId]);
    await owner.query('DELETE FROM customers WHERE "companyId" = $1', [companyId]);
    await reader.end();
    await owner.end();
  }

  for (const line of log) console.log(line);
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? `\n      ${r.error}` : ''}`);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
