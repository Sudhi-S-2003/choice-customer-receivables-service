import { ConflictException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PriceRefresh, Prisma } from '@prisma/client';
import { COMPANIES, CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, JOBS, KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import { rawPage } from '../../common/dto/list-plan';
import { CursorRunSpec, CursorStep, JobDb, jobParkedMessage, JobRunner, JobTx, ParkEvent, Semaphore } from '../../common/jobs/job-runner';
import { CHANNEL_LEVEL, CUSTOMER_LEVEL, levelPrice, MAX_LEVEL_CHAIN, PRICE_DECIMALS, PriceLevels, priceNumber } from '../../common/utils/customer-price.util';
import { addDays, BUSINESS_ZONE, BusinessDate, businessToday, startOfBusinessDay, toDbDate, wallClock } from '../../common/utils/date.util';
import { toNumber } from '../../common/utils/money.util';
import { countOf } from '../../common/utils/plural.util';
import { NIL_UUID, uuidv7 } from '../../common/utils/uuidv7.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { activeRules, bring, itemBook, lockPrices, NOTHING, Reconciled, reconcile, requestPrices } from './customer-price-work';
import { refreshView } from './customer-prices.service';
import { PriceRefreshesQueryDto } from './dto/customer-price.dto';

/** This service as the house park alert names it (the Kafka client id). */
export const SERVICE_NAME = 'customer-receivables-service';
/** Who the trail names for what a job worked out. */
const JOB_ACTOR = 'system';
/** The refreshes one round of a copy takes: customers' own first, then levels, then items, the oldest first (price_refreshes_next_idx). */
const REFRESHES_AT_ONCE = 5;
const ROUNDS_A_TICK = 200;
/** The last check found a row left behind: started over this often, then it fails and parks, for a person to see. */
const MAX_CHECKS = 3;
/** A refresh that has waited this long is alerted, whatever holds it: an owner that is away for hours is no failure the runner counts. */
const LATE_MINUTES = 15;
/** The unfinished daily runs a tick looks at beside the day's. */
const OLDER_DAYS = 10;
/** Finished runs and refreshes stop mattering after this long. */
const KEEP_DAYS = 90;
const PRUNE_CHUNK = 1_000;

/** The daily run's position: which pass (0 rules that start, 1 rules that ended, then one a company, then the prune), and the last key of it. */
interface DailyCursor {
  from: BusinessDate;
  pass: number;
  date?: string;
  key?: string;
}


/** What a rule may stand on when the price of these levels changes: the levels, those that fall back to one of them, and the customer's own. */
function basesOn(levels: PriceLevels, codes: string[]): string[] {
  const reaches = (code: string) => {
    let next: string | null = code;
    for (let i = 0; next !== null && i < MAX_LEVEL_CHAIN; i++) {
      if (codes.includes(next)) return true;
      next = levels.get(next)?.fallbackCode ?? null;
    }
    return false;
  };
  return [...[...levels.keys()].filter(reaches), CUSTOMER_LEVEL];
}

/**
 * The price jobs (P6e), on the house job runner (exactly once however many copies tick):
 *
 * - `customer-price-refresh`: each unfinished row of price_refreshes is a run (runKey its id). A step brings its next 100 (customer,
 *   item) pairs to what they should be (reconcile, set by set, against the base prices in force as it writes) and commits with its
 *   place. ITEM walks the item's worked-out rows and, when it must look wider, the customers who have rules; CUSTOMER walks the item
 *   master when the customer has rules, else its worked-out rows; LEVEL asks for the customers whose prices may stand on the level.
 *   A refresh is DONE only when a last look finds no row left behind; asked for again meanwhile it starts over. Five failures park it:
 *   STOPPED, with the house alert, until a person resumes it. A finished one leaves one line on the trail (how many prices moved), and,
 *   for an item, one note when a price moved by rateAlertPct or more.
 * - `customer-price-daily`, run key the business date: the rules that start or ended since the last run, and the list prices that
 *   start, are asked for. A missed day is made up by the next run.
 *
 * Nothing waits for them: an order compares a saved price with its base in force and works it out itself when the job has not come.
 */
@Injectable()
export class CustomerPriceJobsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CustomerPriceJobsService.name);
  private timers: NodeJS.Timeout[] = [];
  private readonly enabled: boolean;
  private readonly everyMs: number;
  private readonly dailyEveryMs: number;
  private readonly dailyAfterMinutes: number;
  readonly refreshRunner: JobRunner;
  readonly dailyRunner: JobRunner;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryReaderService,
    private readonly settings: ComplianceSettingsReaderService,
    private readonly outbox: OutboxService,
  ) {
    this.enabled = config.get<string>('PRICE_JOBS_ENABLED', 'true') !== 'false';
    this.everyMs = Number(config.get<string>('PRICE_REFRESH_EVERY_MS', '5000'));
    this.dailyEveryMs = Number(config.get<string>('PRICE_DAILY_EVERY_MS', '600000'));
    // 00:05 on the business zone's clock
    this.dailyAfterMinutes = Number(config.get<string>('PRICE_DAILY_AFTER_MINUTES', '5'));
    // A test that runs several workers in one process names each, and each then has its own loop and connections, as a copy would
    const worker = config.get<string>('JOB_WORKER_NAME') || undefined;
    const common = {
      worker,
      connections: worker ? new Semaphore(2) : undefined,
      onPark: (event: ParkEvent, tx: JobTx) => this.alert(event, tx),
      logger: { log: (m: string) => this.logger.log(m), warn: (m: string) => this.logger.warn(m), error: (m: string) => this.logger.error(m) },
    };
    this.refreshRunner = new JobRunner(prisma as unknown as JobDb, { job: JOBS.PRICE_REFRESH, ...common });
    this.dailyRunner = new JobRunner(prisma as unknown as JobDb, { job: JOBS.PRICE_DAILY, ...common });
  }

  onApplicationBootstrap() {
    if (!this.enabled) {
      this.logger.log('Price jobs disabled via PRICE_JOBS_ENABLED=false');
      return;
    }
    this.timers = [setInterval(() => void this.tick(), this.everyMs), setInterval(() => void this.daily(), this.dailyEveryMs)];
    for (const timer of this.timers) timer.unref();
  }

  onModuleDestroy() {
    for (const timer of this.timers) clearInterval(timer);
    this.refreshRunner.stop();
    this.dailyRunner.stop();
  }

  /**
   * One look at the open refreshes in this copy: the oldest, then the next, while the work goes well (a price list's file may open
   * thousands). A failure waits for the next look. The runner logs its own failures.
   */
  async tick() {
    try {
      for (let round = 0; ; round++) {
        const open = await this.nextRefreshes(REFRESHES_AT_ONCE);
        const result = await this.refreshRunner.tick(open.map((r) => this.refreshRun(r.id)));
        const { worked, idle, failed, transient } = result.outcomes;
        // Idle: a refresh that ended with no price to change, so the next ones are due at once
        if (round === ROUNDS_A_TICK || !(worked || idle) || failed || transient) {
          await this.alertLate();
          return result;
        }
      }
    } catch (err: any) {
      this.logger.error(`Price refresh tick failed: ${err?.code ?? err?.name ?? 'ERROR'}`);
      return null;
    }
  }

  private nextRefreshes(limit: number) {
    return this.prisma.$queryRaw<{ id: string }[]>`SELECT id FROM price_refreshes WHERE state = 'UPDATING' ORDER BY kind, "requestedAt", id LIMIT ${limit}`;
  }

  /** The oldest refresh at work has waited LATE_MINUTES: the house alert, once an hour from all copies (the run's key is the hour). */
  private async alertLate(now: Date = new Date()) {
    const [oldest] = await this.prisma.$queryRaw<{ id: string; requestedAt: Date }[]>`
      SELECT f.id, f."requestedAt"
        FROM unnest(enum_range(NULL::"PriceRefreshKind")) AS k(kind)
       CROSS JOIN LATERAL (SELECT r.id, r."requestedAt" FROM price_refreshes r WHERE r.state = 'UPDATING' AND r.kind = k.kind ORDER BY r."requestedAt", r.id LIMIT 1) f
       ORDER BY f."requestedAt"
       LIMIT 1`;
    if (!oldest || now.getTime() - oldest.requestedAt.getTime() < LATE_MINUTES * 60_000) return;
    await this.prisma.$transaction(async (tx) => {
      const hour = now.toISOString().slice(0, 13);
      const { count } = await tx.jobRun.createMany({ data: [{ job: JOBS.PRICE_LATE, runKey: hour, status: 'DONE', finishedAt: now }], skipDuplicates: true });
      if (!count) return;
      this.logger.error(`ALERT ${JOBS.PRICE_REFRESH} ${oldest.id} has waited since ${oldest.requestedAt.toISOString()}`);
      const message = jobParkedMessage(SERVICE_NAME, {
        job: JOBS.PRICE_REFRESH,
        runId: oldest.id,
        runKey: oldest.id,
        kind: 'cursor',
        key: 0,
        attempts: 0,
        errorCode: 'PRICE_REFRESH_LATE',
        parkedAt: now.toISOString(),
      });
      await this.outbox.add(tx, { topic: message.topic, key: message.key, headers: { ...message.headers }, value: { ...message.value } });
    });
  }

  /** One look at the clock in this copy: the day's run, if due, and any earlier one that is not done (resumed, or cut off at midnight). */
  async daily(now: Date = new Date()) {
    const { date, minutes } = wallClock(BUSINESS_ZONE, now);
    if (minutes < this.dailyAfterMinutes) return null;
    try {
      const older = await this.prisma.jobRun.findMany({ where: { job: JOBS.PRICE_DAILY, status: 'RUNNING', runKey: { lt: date } }, orderBy: { startedAt: 'desc' }, select: { runKey: true }, take: OLDER_DAYS });
      return await this.dailyRunner.tick([...older.map((r) => this.dailyRun(r.runKey)), this.dailyRun(date)]);
    } catch (err: any) {
      this.logger.error(`Price daily tick ${date} failed: ${err?.code ?? err?.name ?? 'ERROR'}`);
      return null;
    }
  }

  // ------------------------------------------------------------------ A refresh

  refreshRun(id: string): CursorRunSpec<Record<string, never>> {
    return {
      kind: 'cursors',
      runKey: id,
      initial: () => [{}],
      step: async (tx, cursor, limit) => {
        const { rows, done } = await this.work(tx as unknown as Prisma.TransactionClient, id, limit);
        return { cursor, rows, done };
      },
      lag: async () => (await this.prisma.priceRefresh.findUnique({ where: { id }, select: { startedAt: true } }))?.startedAt ?? null,
    };
  }

  /** The next chunk of a refresh, in the step's transaction. Its row is held, so being asked for again waits for the commit. */
  async work(tx: Prisma.TransactionClient, id: string, limit: number): Promise<{ rows: number; done: boolean }> {
    const [refresh] = await tx.$queryRaw<PriceRefresh[]>`SELECT * FROM price_refreshes WHERE id = ${id}::uuid FOR UPDATE`;
    if (!refresh || refresh.state === 'DONE') return { rows: 0, done: true };
    if (refresh.kind === 'LEVEL') return this.workLevel(tx, refresh, limit);
    return refresh.kind === 'ITEM' ? this.workItem(tx, refresh, limit) : this.workCustomer(tx, refresh, limit);
  }

  /** The customers of a company whose prices may stand on a level: each is asked for. */
  private async workLevel(tx: Prisma.TransactionClient, refresh: PriceRefresh, limit: number) {
    const rows = await tx.$queryRaw<{ id: string; priced: boolean }[]>`
      SELECT c.id, (EXISTS (SELECT 1 FROM customer_price_rules r WHERE r."customerId" = c.id AND r.active)
                    OR EXISTS (SELECT 1 FROM customer_prices p WHERE p."companyId" = c."companyId" AND p."customerId" = c.id AND p.kind <> 'FIXED')) AS priced
        FROM customers c
       WHERE c."companyId" = ${refresh.companyId} AND c.id > ${refresh.afterKey}::uuid
       ORDER BY c.id
       LIMIT ${limit}`;
    await requestPrices(tx, 'CUSTOMER', refresh.companyId, rows.filter((r) => r.priced).map((r) => r.id), 'LEVEL', refresh.why, refresh.requestedBy);
    return this.advance(tx, refresh, rows.length < limit, rows[rows.length - 1]?.id ?? refresh.afterKey, rows.length, NOTHING);
  }

  private async workItem(tx: Prisma.TransactionClient, refresh: PriceRefresh, limit: number) {
    const rules = refresh.phase === 1;
    const on = rules && refresh.levelCodes.length ? basesOn(await this.inventory.priceLevels(refresh.companyId), refresh.levelCodes) : null;
    const rows = rules
      ? // The customers who have rules; after a level's first price, those whose rules may stand on it
        await tx.$queryRaw<{ customerId: string }[]>`
          SELECT DISTINCT r."customerId"
            FROM customer_price_rules r
           WHERE r."companyId" = ${refresh.companyId} AND r.active AND r."customerId" > ${refresh.afterKey}::uuid ${on ? Prisma.sql`AND r."baseLevelCode" = ANY(${on}::text[])` : Prisma.empty}
           ORDER BY 1
           LIMIT ${limit}`
      : // The item's worked-out rows
        await tx.$queryRaw<{ customerId: string }[]>`
          SELECT p."customerId"
            FROM customer_prices p
           WHERE p."companyId" = ${refresh.companyId} AND p."itemId" = ${refresh.key}::uuid AND p.kind <> 'FIXED' AND p."customerId" > ${refresh.afterKey}::uuid
           ORDER BY p."customerId"
           LIMIT ${limit}`;
    const result = await bring(tx, this.inventory, refresh.companyId, rows.map((r) => ({ customerId: r.customerId, itemId: refresh.key })), { why: refresh.why, by: refresh.requestedBy });
    const through = rows.length < limit;
    const next = through ? { ...refresh, phase: 1 } : refresh;
    return this.advance(tx, next, through && (rules || !refresh.wider), through ? NIL_UUID : rows[rows.length - 1].customerId, rows.length, result);
  }

  private async workCustomer(tx: Prisma.TransactionClient, refresh: PriceRefresh, limit: number) {
    await lockPrices(tx, refresh.companyId, [refresh.key]);
    const rules = await activeRules(tx, refresh.companyId, refresh.key);
    const itemIds = rules.length
      ? await this.inventory.itemIdsAfter(refresh.afterKey, limit)
      : (
          await tx.$queryRaw<{ itemId: string }[]>`
            SELECT p."itemId" FROM customer_prices p
             WHERE p."companyId" = ${refresh.companyId} AND p."customerId" = ${refresh.key}::uuid AND p.kind <> 'FIXED' AND p."itemId" > ${refresh.afterKey}::uuid
             ORDER BY p."itemId"
             LIMIT ${limit}`
        ).map((r) => r.itemId);
    const total = refresh.total ?? (rules.length ? await this.inventory.itemCount() : itemIds.length < limit ? itemIds.length : null);
    const book = await itemBook(this.inventory, refresh.companyId, itemIds, rules.flatMap((r) => (r.scopeId ? [r.scopeId] : [])));
    const result = await reconcile(tx, refresh.companyId, itemIds.map((itemId) => ({ customerId: refresh.key, itemId })), book, rules, { why: refresh.why, by: refresh.requestedBy });
    return this.advance(tx, { ...refresh, total }, itemIds.length < limit, itemIds[itemIds.length - 1] ?? refresh.afterKey, itemIds.length, result);
  }


  /** The refresh moves on, starts over (the last look found a row left behind) or ends. */
  private async advance(tx: Prisma.TransactionClient, refresh: PriceRefresh, through: boolean, afterKey: string, rows: number, result: Reconciled): Promise<{ rows: number; done: boolean }> {
    const larger = result.maxPct && (!refresh.maxPct || result.maxPct.abs().gt(new Prisma.Decimal(refresh.maxPct).abs()));
    const move = larger ? { maxPct: result.maxPct, oldBase: result.oldBase, newBase: result.newBase } : { maxPct: refresh.maxPct, oldBase: refresh.oldBase, newBase: refresh.newBase };
    const changed = refresh.changed + result.changed;
    const where = { id: refresh.id };
    if (!through) {
      await tx.priceRefresh.update({ where, data: { phase: refresh.phase, afterKey, done: refresh.done + rows, total: refresh.total, changed, ...move } });
      return { rows, done: false };
    }
    if (await this.leftBehind(tx, refresh)) {
      if (refresh.checks + 1 >= MAX_CHECKS) throw Object.assign(new Error(`Prices of ${refresh.kind} ${refresh.key} stay behind their base`), { code: 'PRICES_LEFT_BEHIND' });
      await tx.priceRefresh.update({ where, data: { phase: 0, afterKey: NIL_UUID, done: 0, total: null, changed, checks: refresh.checks + 1, ...move } });
      return { rows, done: false };
    }
    const done = refresh.done + rows;
    await tx.priceRefresh.update({ where, data: { state: 'DONE', errorCode: null, finishedAt: new Date(), done, total: done, changed, ...move } });
    await this.tell(tx, { ...refresh, changed, ...move });
    return { rows, done: true };
  }

  /** A covered row whose base or rule is not the one in force, by the jobs' own indexes: the first one is enough. */
  private async leftBehind(tx: Prisma.TransactionClient, refresh: PriceRefresh): Promise<boolean> {
    if (refresh.kind === 'ITEM') {
      const book = await itemBook(this.inventory, refresh.companyId, [refresh.key], []);
      const item = book.items.get(refresh.key);
      if (!item) return false;
      const facts = { mrp: item.mrp, levelPrices: book.prices.get(refresh.key) ?? {} };
      const bases = [...book.levels.keys()].map((code) => ({ code, base: levelPrice(facts, code, book.levels)?.price.toFixed(PRICE_DECIMALS) ?? null }));
      // A percentage on the customer's own level stands on that level's price
      const rows = await tx.$queryRaw<{ one: number }[]>`
        SELECT 1 AS one
          FROM customer_prices p
          JOIN customers c ON c.id = p."customerId"
          LEFT JOIN jsonb_to_recordset(${JSON.stringify(bases)}::jsonb) AS v(code text, base numeric)
            ON v.code = CASE p."baseLevelCode" WHEN ${CUSTOMER_LEVEL} THEN COALESCE(c."priceLevelCode", ${JSON.stringify(CHANNEL_LEVEL)}::jsonb ->> c.channel::text) ELSE p."baseLevelCode" END
         WHERE p."companyId" = ${refresh.companyId} AND p."itemId" = ${refresh.key}::uuid AND p.kind <> 'FIXED' AND p."basePrice" IS DISTINCT FROM v.base
         LIMIT 1`;
      return rows.length > 0;
    }
    if (refresh.kind === 'LEVEL') return false;
    // Its bases were read under its lock as each chunk was written, and a base that moved since has its own refresh
    const rows = await tx.$queryRaw<{ one: number }[]>`
      SELECT 1 AS one FROM customer_prices p LEFT JOIN customer_price_rules r ON r.id = p."ruleId"
       WHERE p."companyId" = ${refresh.companyId} AND p."customerId" = ${refresh.key}::uuid AND p.kind <> 'FIXED' AND p.kind = 'RULE'
         AND (r.id IS NULL OR NOT r.active OR r.percent <> p.percent OR r."baseLevelCode" <> p."baseLevelCode")
       LIMIT 1`;
    return rows.length > 0;
  }

  /** What a finished refresh says: one line on the trail, and one note when an item's prices moved by much. */
  private async tell(tx: Prisma.TransactionClient, refresh: PriceRefresh) {
    if (!refresh.changed || refresh.kind === 'LEVEL') return;
    const item = refresh.kind === 'ITEM' ? (await this.inventory.findCatalogItems([refresh.key])).get(refresh.key) : null;
    const customer = refresh.kind === 'CUSTOMER' ? await tx.customer.findUnique({ where: { id: refresh.key }, select: { name: true, code: true } }) : null;
    await tx.customerAuditLog.create({
      data: {
        companyId: refresh.companyId,
        action: CUSTOMER_AUDIT_ACTIONS.PRICES_RECALCULATED,
        customerId: refresh.kind === 'CUSTOMER' ? refresh.key : null,
        detail: `${customer ? `${customer.name} (${customer.code})` : (item?.name ?? refresh.key)}: ${refresh.why}: ${countOf(refresh.changed, 'customer price')} worked out again`,
        actorId: JOB_ACTOR,
        actorRole: 'SYSTEM',
        refs: { refreshId: refresh.id, itemId: refresh.kind === 'ITEM' ? refresh.key : null, changed: refresh.changed, by: refresh.requestedBy },
      },
    });
    if (refresh.kind !== 'ITEM' || !refresh.maxPct) return;
    const maxPct = new Prisma.Decimal(refresh.maxPct);
    if (maxPct.abs().lt(await this.settings.rateAlertPct(refresh.companyId))) return;
    await this.outbox.add(tx, {
      topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
      key: `pricesmoved:${refresh.id}`,
      headers: { eventType: KAFKA_EVENTS.CUSTOMER_PRICES_MOVED },
      value: {
        eventType: KAFKA_EVENTS.CUSTOMER_PRICES_MOVED,
        companyId: refresh.companyId,
        refreshId: refresh.id,
        itemId: refresh.key,
        itemName: item?.name ?? refresh.key,
        customers: refresh.changed,
        oldRate: refresh.oldBase === null ? null : priceNumber(new Prisma.Decimal(refresh.oldBase)),
        newRate: refresh.newBase === null ? null : priceNumber(new Prisma.Decimal(refresh.newBase)),
        maxPct: toNumber(maxPct),
      },
    });
  }

  // ------------------------------------------------------------------ The day

  dailyRun(date: BusinessDate): CursorRunSpec<DailyCursor> {
    return {
      kind: 'cursors',
      runKey: date,
      initial: async () => {
        // From the last day that was done: a day half done is made up
        const last = await this.prisma.jobRun.findFirst({ where: { job: JOBS.PRICE_DAILY, status: 'DONE', runKey: { lt: date } }, orderBy: { startedAt: 'desc' }, select: { runKey: true } });
        return [{ from: last?.runKey ?? addDays(date, -1), pass: 0 }];
      },
      step: (tx, cursor, limit) => this.dailyStep(tx as unknown as Prisma.TransactionClient, date, cursor, limit),
      lag: async () => new Date(startOfBusinessDay(date).getTime() + this.dailyAfterMinutes * 60_000),
    };
  }

  async dailyStep(tx: Prisma.TransactionClient, date: BusinessDate, cursor: DailyCursor, limit: number): Promise<CursorStep<DailyCursor>> {
    const next = (pass: number): DailyCursor => ({ from: cursor.from, pass });
    if (cursor.pass < 2) {
      // Rules that start in (from, today]; then those whose last day is in [from, today), so they are over now
      const rules =
        cursor.pass === 0
          ? await tx.$queryRaw<{ id: string; at: string; companyId: string; customerId: string }[]>`
              SELECT id, "effectiveFrom"::text AS at, "companyId", "customerId" FROM customer_price_rules
               WHERE active AND "effectiveFrom" > ${cursor.from}::date AND "effectiveFrom" <= ${date}::date
                 ${cursor.key ? Prisma.sql`AND ("effectiveFrom", id) > (${cursor.date}::date, ${cursor.key}::uuid)` : Prisma.empty}
               ORDER BY "effectiveFrom", id LIMIT ${limit}`
          : await tx.$queryRaw<{ id: string; at: string; companyId: string; customerId: string }[]>`
              SELECT id, "effectiveTo"::text AS at, "companyId", "customerId" FROM customer_price_rules
               WHERE active AND "effectiveTo" IS NOT NULL AND "effectiveTo" >= ${cursor.from}::date AND "effectiveTo" < ${date}::date
                 ${cursor.key ? Prisma.sql`AND ("effectiveTo", id) > (${cursor.date}::date, ${cursor.key}::uuid)` : Prisma.empty}
               ORDER BY "effectiveTo", id LIMIT ${limit}`;
      for (const companyId of COMPANIES) {
        await requestPrices(tx, 'CUSTOMER', companyId, rules.filter((r) => r.companyId === companyId).map((r) => r.customerId), 'DAILY', cursor.pass === 0 ? 'a rule started' : 'a rule ended', JOB_ACTOR);
      }
      const last = rules[rules.length - 1];
      if (rules.length < limit) return { cursor: next(cursor.pass + 1), rows: rules.length };
      return { cursor: { ...cursor, date: last.at, key: last.id }, rows: rules.length };
    }
    const companyId = COMPANIES[cursor.pass - 2];
    if (!companyId) return this.prune(tx, date, cursor);
    const starts = await this.inventory.priceStarts(companyId, cursor.from, date, cursor.key ? { date: cursor.date!, itemId: cursor.key } : null, limit);
    for (const levelCode of [...new Set(starts.flatMap((s) => s.levelCodes))].sort()) {
      await requestPrices(tx, 'ITEM', companyId, starts.filter((s) => s.levelCodes.includes(levelCode)).map((s) => s.itemId), 'DAILY', 'a list price started', JOB_ACTOR, [levelCode]);
    }
    const last = starts[starts.length - 1];
    if (starts.length < limit) return { cursor: next(cursor.pass + 1), rows: starts.length };
    return { cursor: { ...cursor, date: last.date, key: last.itemId }, rows: starts.length };
  }

  /** The finished refreshes and runs of the last quarter go, a chunk at a time. */
  private async prune(tx: Prisma.TransactionClient, date: BusinessDate, cursor: DailyCursor): Promise<CursorStep<DailyCursor>> {
    const cutoff = toDbDate(addDays(date, -KEEP_DAYS));
    const refreshes = await tx.$executeRaw`DELETE FROM price_refreshes WHERE id IN (SELECT id FROM price_refreshes WHERE state = 'DONE' AND "finishedAt" < ${cutoff} ORDER BY "finishedAt" LIMIT ${PRUNE_CHUNK})`;
    // A run whose copy died between its last step and its close is left RUNNING: it goes too, once its refresh is finished
    const runs = await tx.$executeRaw`
      DELETE FROM job_runs WHERE id IN (
        SELECT j.id FROM job_runs j
         WHERE j.job = ${JOBS.PRICE_REFRESH} AND j."startedAt" < ${cutoff} AND NOT EXISTS (SELECT 1 FROM price_refreshes f WHERE f.id::text = j."runKey" AND f.state <> 'DONE')
         ORDER BY j."startedAt" LIMIT ${PRUNE_CHUNK})`;
    const done = refreshes < PRUNE_CHUNK && runs < PRUNE_CHUNK;
    if (done) await tx.jobRun.deleteMany({ where: { job: { in: [JOBS.PRICE_DAILY, JOBS.PRICE_LATE] }, finishedAt: { lt: cutoff } } });
    return { cursor, rows: refreshes + runs, done };
  }

  // ------------------------------------------------------------------ The status

  /** The refreshes of a book at work or stopped, oldest first; of one customer: its own, any level's, and those of items it has a worked-out price for. */
  async refreshes(companyId: string, query: PriceRefreshesQueryDto, customerId?: string) {
    const where = [
      Prisma.sql`f."companyId" = ${companyId} AND f.state <> 'DONE'`,
      ...(query.state ? [Prisma.sql`f.state = ${query.state}::"PriceRefreshState"`] : []),
      ...(customerId
        ? [
            Prisma.sql`CASE f.kind WHEN 'LEVEL' THEN TRUE WHEN 'CUSTOMER' THEN f.key = ${customerId} ELSE EXISTS (
              SELECT 1 FROM customer_prices p WHERE p."companyId" = ${companyId} AND p."customerId" = ${customerId}::uuid AND p."itemId" = f.key::uuid AND p.kind <> 'FIXED') END`,
          ]
        : []),
    ];
    const { rows, pagination, nextCursor } = await rawPage(
      this.prisma,
      query,
      { from: Prisma.sql`price_refreshes f`, where: Prisma.join(where, ' AND '), sortBy: 'startedAt', column: Prisma.sql`f."startedAt"`, type: 'instant', id: Prisma.sql`f.id`, sortOrder: 'asc' },
      async (ids) => {
        const found = new Map((await this.prisma.priceRefresh.findMany({ where: { id: { in: ids } }, take: ids.length })).map((r) => [r.id, r]));
        return ids.flatMap((id) => (found.has(id) ? [found.get(id)!] : []));
      },
    );
    return { items: rows.map(refreshView), pagination, nextCursor };
  }

  /** A stopped refresh back to work, from where it stood. */
  async resumeRefresh(companyId: string, id: string) {
    const refresh = await this.prisma.priceRefresh.findFirst({ where: { id, companyId } });
    if (!refresh) throw new NotFoundException({ error: ERROR_CODES.REFRESH_NOT_FOUND, message: `Price refresh ${id} not found` });
    if (refresh.state !== 'STOPPED') throw new ConflictException({ error: ERROR_CODES.NOT_PARKED, message: 'This refresh is not stopped.' });
    const run = await this.prisma.jobRun.findUnique({ where: { job_runKey: { job: JOBS.PRICE_REFRESH, runKey: id } }, select: { id: true } });
    if (run) await this.refreshRunner.resumeCursor(run.id, 0);
    await this.backToWork(id);
    return refreshView(await this.prisma.priceRefresh.findUniqueOrThrow({ where: { id } }));
  }

  private backToWork(id: string) {
    return this.prisma.priceRefresh.updateMany({ where: { id, state: 'STOPPED' }, data: { state: 'UPDATING', errorCode: null, checks: 0 } });
  }

  /** `GET /customer-price-jobs`: each job's latest runs, as the runner reports them. */
  async status(limit: number) {
    const today = businessToday();
    return {
      jobs: [
        { job: JOBS.PRICE_REFRESH, runs: await this.refreshRunner.status((await this.nextRefreshes(limit)).map((r) => this.refreshRun(r.id)), limit) },
        { job: JOBS.PRICE_DAILY, runs: await this.dailyRunner.status([this.dailyRun(today)], limit) },
      ],
    };
  }

  /** A run's parked cursor back to work; a refresh's says UPDATING again with it. */
  async resumeCursor(runId: string, partition: number): Promise<boolean> {
    if (!(await this.refreshRunner.resumeCursor(runId, partition))) return false;
    const run = await this.prisma.jobRun.findUnique({ where: { id: runId }, select: { job: true, runKey: true } });
    if (run?.job === JOBS.PRICE_REFRESH) await this.backToWork(run.runKey);
    return true;
  }

  /** The park alert, in its transaction: the refresh says STOPPED with it. */
  private async alert(event: ParkEvent, tx: JobTx) {
    this.logger.error(`ALERT ${event.job} ${event.kind} ${event.key} parked at ${event.parkedAt} (${event.errorCode})`);
    if (event.job === JOBS.PRICE_REFRESH) {
      await (tx as unknown as Prisma.TransactionClient).priceRefresh.updateMany({ where: { id: event.runKey, state: 'UPDATING' }, data: { state: 'STOPPED', errorCode: event.errorCode } });
    }
    const message = jobParkedMessage(SERVICE_NAME, event);
    await this.outbox.add(tx as unknown as Prisma.TransactionClient, { topic: message.topic, key: message.key, headers: { ...message.headers }, value: { ...message.value } });
  }
}
