import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AsyncLocalStorage } from 'async_hooks';
import { hostname } from 'os';
import { performance } from 'perf_hooks';
import { Pool } from 'pg';
import {
  handleSettingsMessage,
  SETTINGS_TICK_MS,
  SETTINGS_TOPIC,
  SETTINGS_VIEW_SQL,
  SettingsRefresher,
  SettingsSnapshotReader,
  SnapshotDb,
  VersionedSettings,
} from '../../common/settings/settings-snapshot';
import { PrismaService } from '../database/prisma.service';
import { KafkaConsumerService, RetryingConsumer } from '../messaging/kafka-consumer.service';
import { OutboxService } from '../messaging/outbox.service';
import { cacheRead } from '../metrics/metrics';

/** One current() call: whether it read the database (the memory copy was missing or old) and whether that read failed. */
const settingsRead = new AsyncLocalStorage<{ read: boolean; failed: boolean }>();

/**
 * The reader's database, watched (CACHING.md C5, step 5-19a): a read here is the memory copy's miss, a failure its error. The
 * reader (common/settings/settings-snapshot.ts, the same file in every service) is not changed; it reads only through this.
 */
function watchedDb(prisma: PrismaService): SnapshotDb {
  return {
    async $queryRaw<T = unknown>(query: Parameters<SnapshotDb['$queryRaw']>[0]): Promise<T> {
      const seen = settingsRead.getStore();
      if (seen) seen.read = true;
      try {
        return await prisma.$queryRaw<T>(query);
      } catch (err) {
        if (seen) seen.failed = true;
        throw err;
      }
    },
    $executeRaw: (query) => prisma.$executeRaw(query),
  };
}

const SERVICE = 'customer-receivables-service';

/**
 * This service's copy of compliance's company settings, as last known good (0.2.0 D2-47, common/settings/settings-snapshot.ts).
 * A request reads only the snapshot (current), never compliance. Every copy ticks; one per minute refreshes from
 * v_system_settings and decides the alerts. The consumer stores choice.compliance.settings_changed at once.
 *   SETTINGS_REFRESH_ENABLED=false stops the ticks (tests); KAFKA_CONSUMER_ENABLED=false the consumer, as for every consumer.
 *   Without COMPLIANCE_READ_DATABASE_URL there is no refresh (one log line at start): only the events fill the snapshot.
 */
@Injectable()
export class SettingsSnapshotService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SettingsSnapshotService.name);
  private readonly pool: Pool | null;
  private readonly reader: SettingsSnapshotReader;
  private readonly refresher: SettingsRefresher;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private consumer?: RetryingConsumer;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly kafka: KafkaConsumerService,
    outbox: OutboxService,
  ) {
    const url = config.get<string>('COMPLIANCE_READ_DATABASE_URL')?.trim();
    this.pool = url
      ? new Pool({ connectionString: url, max: 2, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 2_000, query_timeout: 5_000, application_name: `${SERVICE}-settings` })
      : null;
    this.pool?.on('error', (err) => this.logger.error(`Compliance settings pool error: ${err.message}`));
    this.reader = new SettingsSnapshotReader(watchedDb(prisma), this.logger);
    this.refresher = new SettingsRefresher(prisma, {
      service: SERVICE,
      copy: config.get<string>('POD_NAME') ?? hostname(),
      readView: async () => {
        if (!this.pool) throw new Error('COMPLIANCE_READ_DATABASE_URL is not set');
        return (await this.pool.query(SETTINGS_VIEW_SQL)).rows;
      },
      publish: (tx, message) => outbox.add(tx, message as any),
      logger: this.logger,
    });
  }

  /**
   * The company's settings for this request: the snapshot, or 503 SETTINGS_UNAVAILABLE. Call before a transaction opens.
   * CACHING.md C5: one log line per read of the memory copy, `cache settings <hit|miss|error> <ms>ms` (hit: the copy was
   * fresh; miss: the row was read; error: that read failed), counted for GET /metrics.
   */
  async current(companyId: string): Promise<VersionedSettings> {
    const seen = { read: false, failed: false };
    const started = performance.now();
    try {
      return await settingsRead.run(seen, () => this.reader.current(companyId));
    } finally {
      cacheRead(this.logger, 'settings', seen.failed ? 'error' : seen.read ? 'miss' : 'hit', performance.now() - started);
    }
  }

  onApplicationBootstrap() {
    if (!this.pool) {
      this.logger.warn('COMPLIANCE_READ_DATABASE_URL is not set: the settings snapshot is not refreshed, only the settings_changed events fill it');
    } else if (this.config.get<string>('SETTINGS_REFRESH_ENABLED', 'true') !== 'false') {
      void this.tick();
      this.timer = setInterval(() => void this.tick(), SETTINGS_TICK_MS);
      this.timer.unref?.();
    }
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') return;
    const group = this.config.get<string>('KAFKA_GROUP_ID', 'customer-receivables-group');
    this.consumer = this.kafka.startConsumer({
      groupId: `${group}-settings`,
      topics: [SETTINGS_TOPIC],
      eachMessage: async ({ message }) => {
        const outcome = await handleSettingsMessage(this.prisma, message.value?.toString() ?? null, message.headers?.eventType?.toString(), this.logger);
        if (outcome !== 'SKIPPED') this.reader.forget(message.key?.toString());
      },
    });
  }

  private async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.refresher.tick();
    } catch (err: any) {
      this.logger.warn(`Settings refresh tick failed: ${err?.message ?? err}`);
    } finally {
      this.ticking = false;
    }
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    await this.consumer?.stop();
    await this.pool?.end();
  }
}
