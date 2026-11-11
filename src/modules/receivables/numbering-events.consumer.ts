import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { NUMBERED_SERIES } from '../../common/constants/business.constants';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';

const TOPIC = 'compliance-numbering-events';
const NUMBERING_CHANGED = 'choice.compliance.numbering_changed';

/**
 * The supervisor set a next number on compliance's numbering screen; this service mints RCT, CN, CMD, CTR and PCV. Its own
 * group, so a missing topic stops only this. The floor is what was really issued, so a number minted after compliance
 * checked it can never be issued twice, and a replay changes nothing further.
 */
@Injectable()
export class NumberingEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NumberingEventsConsumer.name);
  private consumer?: RetryingConsumer;

  constructor(
    private readonly config: ConfigService,
    private readonly kafka: KafkaConsumerService,
    private readonly prisma: PrismaService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') return;
    const group = this.config.get<string>('KAFKA_GROUP_ID', 'customer-receivables-group');
    this.consumer = this.kafka.startConsumer({ groupId: `${group}-numbering`, topics: [TOPIC], eachMessage: (payload) => this.handle(payload) });
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  private async handle({ message }: EachMessagePayload) {
    if (!message.value) return;
    let event: { eventType?: string; companyId: string; key: string; fy: string; next: number; tallyCutover?: boolean };
    try {
      event = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn(`Skipping non-JSON message on ${TOPIC}`);
      return;
    }
    const eventType = message.headers?.eventType?.toString() ?? event.eventType;
    if (eventType !== NUMBERING_CHANGED || !NUMBERED_SERIES.includes(event.key)) return;
    const key = `${event.key}:${event.companyId}:${event.fy}`;
    const last = event.next - 1;
    const issued = event.tallyCutover ? last : 0;
    await this.prisma.$executeRaw`
      INSERT INTO document_sequences (key, "lastValue", "highestIssued", "updatedAt")
      VALUES (${key}, ${last}, ${issued}, now() AT TIME ZONE 'UTC')
      ON CONFLICT (key) DO UPDATE
        SET "highestIssued" = GREATEST(document_sequences."highestIssued", EXCLUDED."highestIssued"),
            "lastValue" = GREATEST(document_sequences."highestIssued", EXCLUDED."highestIssued", ${last}),
            "updatedAt" = now() AT TIME ZONE 'UTC'`;
  }
}
