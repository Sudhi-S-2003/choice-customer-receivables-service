/**
 * GET /metrics and readiness (0.2.0 step 5-19a, PLATFORM.md section 2), without a database or a broker: stand-ins for Prisma,
 * Redis and kafkajs.
 *  - 401 without the right METRICS_TOKEN, 200 with it (and without one set), in the text format;
 *  - every family customer-receivables-service publishes is rendered, each database figure run with the cap after its statement timeout;
 *  - a figure that fails is left out and counted in receivables_metrics_read_errors, never failing the scrape;
 *  - the consumers' lag after a batch, their state (off, down, ok) and each park counted, as kafkajs reports them;
 *  - /readyz reports the consumers and stays ready on PostgreSQL and Redis alone (a broker outage never takes the API down);
 *  - CACHING.md C5: one log line per read of the company settings' memory copy (miss, hit, error) and its counts;
 *  - the house module metrics-registry.ts is the same file in every service (its md5).
 *
 *   npx ts-node test/metrics-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { KafkaConsumerService } from '../src/infrastructure/messaging/kafka-consumer.service';
import { METRIC, METRIC_PREFIX, METRICS } from '../src/infrastructure/metrics/metrics';
import { HealthController } from '../src/modules/health/health.controller';
import { COUNT_CAP, DB_GAUGES } from '../src/modules/health/metric-gauges';
import { MetricsController } from '../src/modules/health/metrics.controller';
import { SettingsSnapshotService } from '../src/infrastructure/settings/settings-snapshot.service';

/** The house module's md5, the same in every service (step 5-19). */
const REGISTRY_MD5 = 'a9c7d3f4a1b4f4bf376aac68fe442078';
/** The database figures of this service. */
const EXPECTED = ['receivables_outbox_unpublished', 'receivables_outbox_oldest_seconds', 'receivables_failed_events_parked', 'receivables_jobs_parked', 'receivables_jobs_failing'];
const TOKEN = 'test-metrics-token-0123456789';

Logger.overrideLogger(false);

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => unknown) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, String(err?.message ?? err)]);
  }
}

class Reply {
  status = 0;
  headers: Record<string, string> = {};
  body: any;
  code(n: number) {
    this.status = n;
    return this;
  }
  header(k: string, v: string) {
    this.headers[k.toLowerCase()] = v;
    return this;
  }
  send(b: any) {
    this.body = b;
    return this;
  }
}

/** A statement's text back as metric-gauges.ts writes it: Prisma numbers each bound value, $1, $2 and on. */
const asWritten = (text: string) => text.replace(/\$\d+/g, '$1');

/** A controller over a stand-in database: every figure is 7, except the one named failing, which throws as a timeout would. */
function metricsController(opts: { token?: string; failing?: string; kafka?: 'ok' | 'down' | 'off' } = {}) {
  const ran: { sql: string; values: unknown[] }[] = [];
  const prisma = {
    $transaction: async (run: (tx: any) => Promise<unknown>) =>
      run({
        // Prisma's tagged statements (the house rule allows no Unsafe SQL): the text as PostgreSQL gets it and its values
        $executeRaw: async (query: { text: string; values: unknown[] }) => {
          ran.push({ sql: query.text, values: query.values });
          return 0;
        },
        $queryRaw: async (query: { text: string; values: unknown[] }) => {
          ran.push({ sql: query.text, values: query.values });
          if (DB_GAUGES.find((g) => g.sql === asWritten(query.text))?.name === opts.failing) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: 'P2010' });
          return [{ n: 7 }];
        },
      }),
  };
  const kafka = { readiness: () => opts.kafka ?? 'ok' };
  const config = { get: (key: string) => (key === 'METRICS_TOKEN' ? opts.token : undefined) };
  return { controller: new MetricsController(prisma as any, kafka as any, config as any), ran };
}

async function scrape(controller: MetricsController, authorization?: string) {
  const reply = new Reply();
  await controller.metrics(authorization, reply as any);
  return reply;
}

/** A kafkajs consumer stand-in: its events can be fired by the test. */
function fakeConsumer() {
  const handlers = new Map<string, ((e: any) => void)[]>();
  const events = { GROUP_JOIN: 'consumer.group_join', CRASH: 'consumer.crash', DISCONNECT: 'consumer.disconnect', END_BATCH_PROCESS: 'consumer.end_batch_process' };
  return {
    events,
    on: (event: string, cb: (e: any) => void) => handlers.set(event, [...(handlers.get(event) ?? []), cb]),
    fire: (event: string, payload: any = {}) => (handlers.get(event) ?? []).forEach((cb) => cb({ payload })),
    connect: async () => undefined,
    subscribe: async () => undefined,
    run: async () => undefined,
    disconnect: async () => undefined,
  };
}

async function main() {
  await check('metrics-registry.ts is the house module, byte for byte (md5 equal in every service)', () => {
    const md5 = createHash('md5').update(readFileSync(join(__dirname, '..', 'src', 'infrastructure', 'metrics', 'metrics-registry.ts'))).digest('hex');
    assert.strictEqual(md5, REGISTRY_MD5);
  });

  await check('the database figures are this service\'s, each with its prefix, a cap and the indexes it reads', () => {
    assert.deepStrictEqual(DB_GAUGES.map((g) => g.name), EXPECTED);
    for (const g of DB_GAUGES) {
      assert.ok(g.name.startsWith(`${METRIC_PREFIX}_`), g.name);
      assert.ok(/LIMIT \$1::int/.test(g.sql), `${g.name}: no cap`);
      assert.ok(g.indexes.length > 0, `${g.name}: no index named`);
    }
  });

  await check('with METRICS_TOKEN set: no header and a wrong token are 401, nothing read', async () => {
    const { controller, ran } = metricsController({ token: TOKEN });
    for (const auth of [undefined, 'Bearer wrong', `Bearer ${TOKEN}x`, TOKEN, `bearer ${TOKEN}`]) {
      const reply = await scrape(controller, auth);
      assert.strictEqual(reply.status, 401, String(auth));
      assert.strictEqual(reply.body, 'unauthorized\n');
    }
    assert.strictEqual(ran.length, 0);
  });

  await check('with the right token: 200 in the text format, every family rendered once with HELP and TYPE', async () => {
    METRICS.set(METRIC.LAG[0], METRIC.LAG[1], { topic: 'test.topic', partition: '0' }, 3);
    const { controller } = metricsController({ token: TOKEN });
    const reply = await scrape(controller, `Bearer ${TOKEN}`);
    assert.strictEqual(reply.status, 200);
    assert.strictEqual(reply.headers['content-type'], 'text/plain; version=0.0.4; charset=utf-8');
    const text: string = reply.body;
    for (const name of EXPECTED) {
      assert.ok(text.includes(`# TYPE ${name} gauge\n`), `${name}: no TYPE`);
      assert.ok(text.includes(`\n${name} 7\n`), `${name}: not 7`);
    }
    assert.ok(text.includes(`\n${METRIC_PREFIX}_kafka_ready 1\n`));
    assert.ok(text.includes(`\n${METRIC_PREFIX}_metrics_read_errors 0\n`));
    assert.ok(text.includes(`${METRIC.LAG[0]}{topic="test.topic",partition="0"} 3`));
    for (const line of text.split('\n').filter((l) => l.startsWith('# TYPE '))) {
      const name = line.split(' ')[2];
      assert.ok(name.startsWith(`${METRIC_PREFIX}_`) || name.startsWith('cache_'), `${name}: not this service's prefix`);
      assert.strictEqual(text.split(`# TYPE ${name} `).length, 2, `${name}: TYPE twice`);
    }
  });

  await check('each database figure runs once, after SET LOCAL statement_timeout = 2s, with the cap bound at each $n (never in the text)', async () => {
    const { controller, ran } = metricsController();
    await controller.collect();
    assert.strictEqual(ran.length, DB_GAUGES.length * 2);
    DB_GAUGES.forEach((g, i) => {
      assert.strictEqual(ran[i * 2].sql, `SET LOCAL statement_timeout = '2s'`);
      assert.deepStrictEqual(ran[i * 2].values, []);
      assert.strictEqual(asWritten(ran[i * 2 + 1].sql), g.sql);
      const slots = g.sql.split('$1').length - 1;
      assert.ok(slots > 0, `${g.name}: no $1`);
      assert.deepStrictEqual(ran[i * 2 + 1].values, Array(slots).fill(COUNT_CAP));
      assert.ok(!ran[i * 2 + 1].sql.includes(String(COUNT_CAP)), `${g.name}: the cap written into the text`);
    });
    assert.ok(!readFileSync('src/modules/health/metrics.controller.ts', 'utf8').includes(['Raw', 'Unsafe'].join('')), 'Unsafe SQL');
  });

  await check('without METRICS_TOKEN the route answers (inside the cluster only), as metricsAllowed says', async () => {
    const reply = await scrape(metricsController().controller);
    assert.strictEqual(reply.status, 200);
  });

  await check('a figure that fails is left out and counted, and the scrape still answers 200', async () => {
    const failing = EXPECTED[0];
    const { controller } = metricsController({ token: TOKEN, failing });
    const reply = await scrape(controller, `Bearer ${TOKEN}`);
    assert.strictEqual(reply.status, 200);
    assert.ok(!reply.body.includes(`# TYPE ${failing} `), 'the failed figure is rendered');
    assert.ok(reply.body.includes(`\n${METRIC_PREFIX}_metrics_read_errors 1\n`));
    for (const name of EXPECTED.slice(1)) assert.ok(reply.body.includes(`\n${name} 7\n`), name);
  });

  await check('consumers down: kafka_ready 0', async () => {
    const g = await metricsController({ kafka: 'down' }).controller.collect();
    assert.ok(g.render().includes(`\n${METRIC_PREFIX}_kafka_ready 0\n`));
  });

  await check('the consumers as kafkajs reports them: off with none, down until the join, ok in the group, lag after a batch, each park counted', async () => {
    const kafka = new KafkaConsumerService({ get: (_k: string, d?: string) => d } as any);
    assert.strictEqual(kafka.readiness(), 'off');
    const fake = fakeConsumer();
    kafka.createConsumer = () => fake as any;
    kafka.startConsumer({ groupId: 'test-group', topics: ['test.lag'], eachMessage: async () => undefined });
    assert.strictEqual(kafka.readiness(), 'down');
    await new Promise((r) => setImmediate(r));
    fake.fire(fake.events.GROUP_JOIN);
    assert.strictEqual(kafka.readiness(), 'ok');
    fake.fire(fake.events.END_BATCH_PROCESS, { topic: 'test.lag', partition: 2, offsetLag: '41' });
    assert.ok(METRICS.render().includes(`${METRIC.LAG[0]}{topic="test.lag",partition="2"} 41`));
    fake.fire(fake.events.DISCONNECT);
    assert.strictEqual(kafka.readiness(), 'down');
    const told: unknown[] = [];
    kafka.onParked((e) => void told.push(e));
    await (kafka as any).parked({ id: 'x' });
    assert.ok(METRICS.render().includes(`\n${METRIC.PARKED[0]} 1\n`));
    assert.strictEqual(told.length, 1);
    await kafka.stopAll();
  });

  await check('/readyz reports the consumers and stays ready on PostgreSQL and Redis; PostgreSQL down is 503', async () => {
    const ready = async (pg: boolean, kafkaState: 'ok' | 'down' | 'off') => {
      const health = new HealthController(
        { $queryRaw: async () => (pg ? 1 : Promise.reject(Object.assign(new Error('down'), { code: 'P1001' }))) } as any,
        { ping: async () => 'PONG' } as any,
        { readiness: () => kafkaState } as any,
      );
      const reply = new Reply();
      await health.readiness(reply as any);
      return reply;
    };
    for (const state of ['ok', 'down', 'off'] as const) {
      const reply = await ready(true, state);
      assert.strictEqual(reply.status, 200, state);
      assert.deepStrictEqual(reply.body.checks, { postgres: 'ok', redis: 'ok', kafka: state });
    }
    const down = await ready(false, 'ok');
    assert.strictEqual(down.status, 503);
    assert.deepStrictEqual(down.body.checks, { postgres: 'down', redis: 'ok', kafka: 'ok' });
  });

  await check('C5: one log line per read of the settings memory copy, miss then hit then error, and their counts', async () => {
    const lines: string[] = [];
    const settings = (queryRaw: () => Promise<unknown>) => {
      const svc = new SettingsSnapshotService(
        { get: (_k: string, d?: string) => d } as any,
        { $queryRaw: queryRaw, $executeRaw: async () => 0 } as any,
        {} as any,
        {} as any,
      );
      (svc as any).logger = { log: (m: string) => lines.push(m), warn: () => undefined, error: () => undefined };
      return svc;
    };
    // No snapshot stored: the read is made (a miss) and refused 503; the second, within the memory's seconds, is a hit
    const empty = settings(async () => []);
    await assert.rejects(empty.current('CTL'));
    await assert.rejects(empty.current('CTL'));
    // The database refusing: an error
    await assert.rejects(settings(async () => Promise.reject(new Error('connection refused'))).current('CTL'));
    assert.deepStrictEqual(lines.map((l) => l.replace(/ \d+ms$/, ' Nms')), ['cache settings miss Nms', 'cache settings hit Nms', 'cache settings error Nms']);
    const text = METRICS.render();
    for (const outcome of ['miss', 'hit', 'error']) assert.ok(text.includes(`cache_reads_total{cache="settings",outcome="${outcome}"} 1`), outcome);
    assert.ok(text.includes('cache_read_ms_count{cache="settings"} 3'));
  });

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
