import { Controller, Get, Headers, Logger, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { FastifyReply } from 'fastify';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { KafkaConsumerService } from '../../infrastructure/messaging/kafka-consumer.service';
import { METRIC_PREFIX, METRICS, METRICS_CONTENT_TYPE, MetricsRegistry, metricsAllowed } from '../../infrastructure/metrics/metrics';
import { DB_GAUGES, gaugeStatement } from './metric-gauges';

/** The minimum a database figure needs: one transaction with a statement timeout and one read, both tagged (no Unsafe SQL). */
export interface MetricsDb {
  $transaction<R>(run: (tx: MetricsTx) => Promise<R>): Promise<R>;
}
export interface MetricsTx {
  $executeRaw(query: Prisma.Sql): Promise<number>;
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

/**
 * GET /metrics (0.2.0 step 5-19a, PLATFORM.md section 2), in the Prometheus text format: this service's database figures
 * (metric-gauges.ts: the outbox's depth and age, and where they apply the events parked and the jobs parked or failing), the
 * Kafka consumers' readiness, this copy's own counts (the consumers' lag after each batch, events parked, cache reads) and the
 * figures that could not be read. Counts and codes only, never data. The same file in the six services of step 5-19a.
 *
 * Protected as notification's is: the gateway routes no /metrics path and the network policy admits only the callers it names,
 * so it is reachable inside the cluster only; with METRICS_TOKEN set the scraper must also send it as a bearer token
 * (metricsAllowed). Every database figure is bounded: capped at COUNT_CAP, along the index its filter has (test/index-plans-db.ts
 * explains each), under a 2 s statement timeout; a figure that fails is left out and counted, never failing the scrape.
 */
@ApiExcludeController()
@Public()
@Controller()
export class MetricsController {
  private readonly logger = new Logger(MetricsController.name);
  private readonly token: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly kafka: KafkaConsumerService,
    config: ConfigService,
  ) {
    this.token = (config.get<string>('METRICS_TOKEN') ?? '').trim();
  }

  @Get('metrics')
  async metrics(@Headers('authorization') authorization: string | undefined, @Res() reply: FastifyReply) {
    if (!metricsAllowed(this.token, authorization)) {
      reply.code(401).header('content-type', 'text/plain').send('unauthorized\n');
      return;
    }
    const gauges = await this.collect();
    reply.code(200).header('content-type', METRICS_CONTENT_TYPE).send(METRICS.render([gauges]));
  }

  /** The figures read now, beside this copy's own (METRICS). */
  async collect(): Promise<MetricsRegistry> {
    const g = new MetricsRegistry();
    const db = this.prisma as unknown as MetricsDb;
    let errors = 0;
    for (const gauge of DB_GAUGES) {
      try {
        const value = await db.$transaction(async (tx) => {
          await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '2s'`);
          const rows = await tx.$queryRaw<{ n: number | null }[]>(gaugeStatement(gauge));
          return Number(rows[0]?.n ?? 0);
        });
        g.set(gauge.name, gauge.help, {}, value);
      } catch (err: any) {
        errors += 1;
        this.logger.debug(`The figure ${gauge.name} was not read: ${err?.code ?? err?.name}`);
      }
    }
    const kafka = this.kafka.readiness();
    g.set(`${METRIC_PREFIX}_kafka_ready`, '1 while a consumer of this copy is in its group, or this copy consumes nothing', {}, kafka === 'down' ? 0 : 1);
    g.set(`${METRIC_PREFIX}_metrics_read_errors`, 'Figures of this scrape that could not be read', {}, errors);
    return g;
  }
}
