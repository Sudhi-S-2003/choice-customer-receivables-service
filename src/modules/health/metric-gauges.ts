import { Prisma } from '@prisma/client';

/**
 * The figures GET /metrics reads from this service's database (0.2.0 step 5-19a, PLATFORM.md section 2). Each is one statement
 * that returns one row { n }, with $1 the cap: a count stops at COUNT_CAP (past it the figure says "at least"), each filter is
 * served by the indexes named beside it (test/index-plans-db.ts explains every one with sequential scans off and runs it), and
 * the controller runs it under a 2 s statement timeout. Counts only, never data.
 */
export interface DbGauge {
  name: string;
  help: string;
  sql: string;
  /** The indexes its plan must use (test/index-plans-db.ts): every entry, each entry any one of its names split by |. */
  indexes: string[];
}

/** A count stops here: past it, the figure says "at least" (the house capped count). */
export const COUNT_CAP = 100_000;

export const DB_GAUGES: DbGauge[] = [
  // The outbox (outbox-relay.service.ts): events written with their change and not yet handed to Kafka, and the oldest one's
  // age, through the indexes the relay reads: few rows while the broker answers; the age reads at most COUNT_CAP of them
  {
    name: 'receivables_outbox_unpublished',
    help: 'Outbox events not yet published, capped at 100000',
    sql: `SELECT count(*)::int AS n FROM (SELECT 1 FROM outbox_events WHERE "publishedAt" IS NULL LIMIT $1::int) t`,
    indexes: ['outbox_events_publishedAt_nextAttemptAt_idx|outbox_events_unpublished_topic_key_seq_idx|outbox_events_unpublished_seq_idx'],
  },
  {
    name: 'receivables_outbox_oldest_seconds',
    help: 'Age in seconds of the oldest outbox event not yet published (0 when none)',
    sql: `SELECT COALESCE(GREATEST(0, floor(EXTRACT(EPOCH FROM now() - min(t."createdAt")))), 0)::int AS n FROM (SELECT "createdAt" FROM outbox_events WHERE "publishedAt" IS NULL LIMIT $1::int) t`,
    indexes: ['outbox_events_publishedAt_nextAttemptAt_idx|outbox_events_unpublished_topic_key_seq_idx|outbox_events_unpublished_seq_idx'],
  },
  // Kafka messages a handler could not take, parked and not yet replayed or dismissed (parked-events.ts; the alert rule reads
  // every name ending in _failed_events_parked)
  {
    name: 'receivables_failed_events_parked',
    help: 'Kafka messages parked and not yet replayed or dismissed, capped at 100000',
    sql: `SELECT count(*)::int AS n FROM (SELECT 1 FROM failed_events WHERE status = 'PARKED' LIMIT $1::int) t`,
    indexes: ['failed_events_status_parkedAt_id_idx'],
  },
  // The house job runner (common/jobs/job-runner.ts): a cursor or chunk parks after JOB_MAX_ATTEMPTS failures in a row and
  // waits for a resume; one that failed and will be tried again is failing. Parked: the metrics' own partial indexes (the init
  // migration, after the runner's block), empty while nothing is parked. Failing: the runner's claim indexes, which hold only
  // the work still to do
  {
    name: 'receivables_jobs_parked',
    help: 'Job cursors and chunks parked after repeated failures, waiting for a resume, capped at 100000 each',
    sql: `SELECT ((SELECT count(*) FROM (SELECT 1 FROM job_cursors WHERE "parkedAt" IS NOT NULL LIMIT $1::int) a) + (SELECT count(*) FROM (SELECT 1 FROM job_chunks WHERE status = 'PARKED' LIMIT $1::int) b))::int AS n`,
    indexes: ['job_cursors_parked_idx', 'job_chunks_parked_idx'],
  },
  {
    name: 'receivables_jobs_failing',
    help: 'Job cursors and chunks that failed and will be tried again (not parked), capped at 100000 each',
    sql: `SELECT ((SELECT count(*) FROM (SELECT 1 FROM job_cursors WHERE done = false AND "parkedAt" IS NULL AND attempts > 0 LIMIT $1::int) a) + (SELECT count(*) FROM (SELECT 1 FROM job_chunks WHERE status = 'PENDING' AND attempts > 0 LIMIT $1::int) b))::int AS n`,
    indexes: ['job_cursors_claim_idx', 'job_chunks_claim_idx'],
  },
];

/**
 * A figure as the controller sends it: the cap bound as a value at each $1 (never written into the text), through Prisma's
 * tagged form, as the house rule allows no Unsafe SQL. test/index-plans-db.ts runs this same statement on PostgreSQL.
 */
export function gaugeStatement(gauge: DbGauge): Prisma.Sql {
  const parts = gauge.sql.split('$1');
  return Prisma.sql(parts, ...parts.slice(1).map(() => COUNT_CAP));
}
