import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { KAFKA_EVENTS, KAFKA_TOPICS, TALLY_KINDS, TALLY_OUTCOME_EVENTS } from '../../common/constants/business.constants';
import { TallyOutcomeEvent } from '../../common/utils/tally-request.util';
import { isUuid } from '../../common/utils/uuidv7.util';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { ReceiptReversalService } from '../receivables/receipt-reversal.service';
import { OfficeCashService, OfficeVoucherType } from '../office-cash/office-cash.service';
import { CreditNotesService } from '../credit-notes/credit-notes.service';
import { TallyNumbersService } from './tally-numbers.service';

const OUTCOMES = new Set<string>(Object.values(TALLY_OUTCOME_EVENTS));
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The office-cash vouchers by their Tally kind (contract 1a refs CASH_TO_MD, CONTRA, PETTY_CASH). */
const OFFICE_KINDS: Record<string, OfficeVoucherType> = {
  [TALLY_KINDS.CASH_TO_MD]: 'MD',
  [TALLY_KINDS.CONTRA]: 'CONTRA',
  [TALLY_KINDS.PETTY_CASH]: 'PETTY',
};

/**
 * Consumes tally-sync-events (0.2.0 piece 13a, contract 1b): the outcome of a Cancel or Alter this service asked of Tally for a
 * receipt (RECEIPT), an office-cash voucher (CASH_TO_MD, CONTRA, PETTY_CASH) or a credit note (CREDIT_NOTE). Each is applied in
 * one transaction, idempotent by its eventId (stored on the document): a second delivery does nothing. Other kinds (CN_REFUND
 * among them: a refund is never cancelled on its own) and other event types are skipped. Its own group, from the oldest message
 * (a new topic of 0.2.0); a message that keeps failing is parked with an alert (KafkaConsumerService, parked-events.ts).
 *
 * 0.2.0 step 4-3: voucher.numbered (contract 7.3) on the same topic gives a receipt, a credit note (and its cash refund, CN_REFUND)
 * or an office cash voucher saved unnumbered Tally's number, and fills this service's copies of a sale's invoice number (SALES)
 * (TallyNumbersService). Outcomes are routed as before; any other event type is skipped.
 */
@Injectable()
export class TallyOutcomesConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TallyOutcomesConsumer.name);
  private consumer?: RetryingConsumer;

  constructor(
    private readonly config: ConfigService,
    private readonly kafka: KafkaConsumerService,
    private readonly receipts: ReceiptReversalService,
    private readonly officeCash: OfficeCashService,
    private readonly creditNotes: CreditNotesService,
    // Tally's numbers (0.2.0 step 4-3). A test that builds the consumer by hand may leave it out: voucher.numbered is then skipped
    private readonly numbers?: TallyNumbersService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') return;
    const group = this.config.get<string>('KAFKA_GROUP_ID', 'customer-receivables-group');
    this.consumer = this.kafka.startConsumer({
      groupId: `${group}-tally-outcomes`,
      topics: [KAFKA_TOPICS.TALLY_SYNC_EVENTS],
      fromBeginning: true,
      eachMessage: (payload) => this.handle(payload),
    });
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  async handle({ topic, message }: EachMessagePayload): Promise<void> {
    if (!message.value) return;
    let event: TallyOutcomeEvent & Record<string, unknown>;
    try {
      event = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn(`Skipping non-JSON message on ${topic}`);
      return;
    }
    if (!event || typeof event !== 'object') return;
    const eventType = message.headers?.eventType?.toString() ?? event.eventType;
    if (eventType === KAFKA_EVENTS.TALLY_VOUCHER_NUMBERED) {
      await this.numbered(topic, event);
      return;
    }
    if (eventType === KAFKA_EVENTS.TALLY_VOUCHER_STANDING) {
      const { companyId, kind, docId, standing } = event;
      if (typeof standing === 'string') await this.numbers?.applyStanding({ companyId, kind, docId, standing });
      return;
    }
    if (!OUTCOMES.has(eventType)) return;
    if (await this.apply({ ...event, eventType })) this.logger.log(`${eventType} ${event.kind}:${event.docId} (${event.eventId})`);
  }

  /**
   * voucher.numbered (contract 7.3, 0.2.0 step 4-3): Tally's number for a document this service saved unnumbered, or for a sale whose
   * invoice number it keeps copies of (TallyNumbersService). A message without its eventId, company, kind, document or number is skipped.
   */
  private async numbered(topic: string, value: Record<string, unknown>): Promise<void> {
    if (!this.numbers) return;
    if (typeof value?.eventId !== 'string' || typeof value.companyId !== 'string' || typeof value.kind !== 'string' || typeof value.docId !== 'string' || typeof value.number !== 'string') {
      this.logger.warn(`Skipping a ${KAFKA_EVENTS.TALLY_VOUCHER_NUMBERED} event without its eventId, company, kind, document or number on ${topic}`);
      return;
    }
    const outcome = await this.numbers.applyNumbered({
      eventId: value.eventId,
      companyId: value.companyId,
      kind: value.kind,
      docId: value.docId,
      number: value.number,
      docNo: typeof value.docNo === 'string' ? value.docNo : null,
      erpRef: text(value.erpRef),
      voucherType: text(value.voucherType),
      date: text(value.date),
      masterId: text(value.masterId),
      alterId: text(value.alterId),
      guid: text(value.guid),
      jobId: text(value.jobId),
      at: text(value.at),
      previousNumber: text(value.previousNumber),
      removedDocIds: Array.isArray(value.removedDocIds) ? value.removedDocIds.filter(isUuid) : [],
    });
    if (outcome === 'APPLIED' || outcome === 'MISMATCH') this.logger.log(`${KAFKA_EVENTS.TALLY_VOUCHER_NUMBERED} ${value.kind}:${value.docId} ${outcome} (${value.eventId})`);
  }

  /** One outcome to its owner. False: not this service's kind, or not a usable event. */
  async apply(event: TallyOutcomeEvent): Promise<boolean> {
    if (!event?.eventId || !event.companyId || !event.docId) return false;
    if (event.kind === TALLY_KINDS.RECEIPT) await this.receipts.applyTallyOutcome(event);
    else if (event.kind === TALLY_KINDS.CREDIT_NOTE) await this.creditNotes.applyTallyOutcome(event);
    else if (OFFICE_KINDS[event.kind]) await this.officeCash.applyTallyOutcome(event, OFFICE_KINDS[event.kind]);
    else return false;
    return true;
  }
}
