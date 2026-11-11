import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { CreditNotesService, ReturnFlagAcknowledgedEvent, ReturnInspectedEvent } from './credit-notes.service';

/**
 * Consumes inventory-stock-events: choice.inventory.return_inspected and return_flag_acknowledged copy what the godown found onto
 * the note. Its own group, so a missing topic stops only this. Goods not received are only flagged: the credit stands.
 */
@Injectable()
export class CreditNoteEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CreditNoteEventsConsumer.name);
  private consumer?: RetryingConsumer;

  constructor(
    private readonly config: ConfigService,
    private readonly kafka: KafkaConsumerService,
    private readonly creditNotes: CreditNotesService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') return;
    const group = this.config.get<string>('KAFKA_GROUP_ID', 'customer-receivables-group');
    this.consumer = this.kafka.startConsumer({ groupId: `${group}-credit-notes`, topics: [KAFKA_TOPICS.INVENTORY_STOCK_EVENTS], eachMessage: (payload) => this.handle(payload) });
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  private async handle({ topic, message }: EachMessagePayload) {
    if (!message.value) return;
    let value: any;
    try {
      value = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn(`Skipping non-JSON message on ${topic}`);
      return;
    }
    const eventType = message.headers?.eventType?.toString() ?? value.eventType;
    if (eventType === KAFKA_EVENTS.RETURN_INSPECTED) await this.creditNotes.handleReturnInspected(value as ReturnInspectedEvent);
    if (eventType === KAFKA_EVENTS.RETURN_FLAG_ACKNOWLEDGED) await this.creditNotes.handleReturnFlagAcknowledged(value as ReturnFlagAcknowledgedEvent);
  }
}
