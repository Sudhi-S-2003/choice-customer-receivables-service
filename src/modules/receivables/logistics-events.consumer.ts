import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import { ReceivablesService, ChargedToAccountEvent, DeliveredEvent } from './receivables.service';

/**
 * Consumes logistics-trip-events and order-lifecycle-events:
 *  - choice.order.charged_to_account -> posts what went on account to the bill-wise ledger
 *  - choice.logistics.delivered      -> mints DELIVERY receipts for driver collections
 */
@Injectable()
export class LogisticsEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private consumer?: RetryingConsumer;
  private readonly logger = new Logger(LogisticsEventsConsumer.name);

  constructor(
    private readonly config: ConfigService,
    private readonly kafkaConsumer: KafkaConsumerService,
    private readonly receivables: ReceivablesService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') {
      this.logger.log('Kafka consumer disabled via KAFKA_CONSUMER_ENABLED=false');
      return;
    }
    // Connect in the background so an unavailable broker never blocks HTTP startup
    this.start();
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  private start() {
    const groupId = this.config.get<string>('KAFKA_GROUP_ID', 'customer-receivables-group');
    this.consumer = this.kafkaConsumer.startConsumer({
      groupId,
      topics: [KAFKA_TOPICS.LOGISTICS_TRIP_EVENTS, KAFKA_TOPICS.ORDER_LIFECYCLE],
      eachMessage: (payload) => this.handleMessage(payload),
    });
  }

  private async handleMessage({ topic, message }: EachMessagePayload) {
    if (!message.value) return;

    let value: any;
    try {
      value = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn(`Skipping non-JSON message on ${topic}`);
      return;
    }

    const eventType = message.headers?.eventType?.toString() ?? value.eventType;

    try {
      switch (eventType) {
        case KAFKA_EVENTS.ORDER_CHARGED_TO_ACCOUNT:
          await this.receivables.handleChargedToAccount(value as ChargedToAccountEvent);
          break;
        case KAFKA_EVENTS.DELIVERED:
          await this.receivables.handleDelivered(value as DeliveredEvent);
          break;
        default:
          break;
      }
    } catch (err: any) {
      // Rethrow so kafkajs retries the message instead of committing its offset
      this.logger.error(`Failed to process ${eventType}: ${err.message}`, err.stack);
      throw err;
    }
  }
}
