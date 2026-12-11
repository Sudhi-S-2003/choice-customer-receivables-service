/**
 * This service's names for GET /metrics (0.2.0 step 5-19a, PLATFORM.md section 2), beside the house module metrics-registry.ts (the
 * same file in every service, never edited here). This copy's own counts are set where things happen: the Kafka consumers' lag
 * after each batch and each event parked (kafka-consumer.service.ts)
 * and each read of the company settings' memory copy (settings-snapshot.service.ts, through cacheRead: cache_reads_total and
 * cache_read_ms, CACHING.md C5). The database figures are read when asked (modules/health/metric-gauges.ts). Labels are codes,
 * never data.
 */
export { cacheRead, METRICS, METRICS_CONTENT_TYPE, MetricsRegistry, metricsAllowed } from './metrics-registry';

/** The prefix of every name this service publishes (Prometheus adds the service and pod labels). */
export const METRIC_PREFIX = 'receivables';

export const METRIC = {
  LAG: ['receivables_kafka_consumer_lag', 'Messages behind the newest, per topic and partition, after the last batch (this copy)'],
  PARKED: ['receivables_events_parked_total', 'Kafka messages this copy parked in failed_events'],
} as const;
