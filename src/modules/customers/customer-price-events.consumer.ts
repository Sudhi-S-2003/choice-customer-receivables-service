import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { COMPANIES, CUSTOMER_AUDIT_ACTIONS, KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import { businessToday } from '../../common/utils/date.util';
import { countOf } from '../../common/utils/plural.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { bring, requestPrices } from './customer-price-work';
import { NIL_UUID } from '../../common/utils/uuidv7.util';

/** The items, or taxa, one event names at most. */
const MAX_NAMED = 1_000;
const textList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64).slice(0, MAX_NAMED) : []);

/**
 * What customers' prices stand on changed (P6e): inventory's list prices, items and level fallbacks, and an order that found a saved
 * price behind its base. Each only asks for a refresh (price_refreshes), written as the event is consumed, which is the same however often an event is delivered. Its own
 * consumer group, so nothing here holds back the receipts' events; a new one reads from the beginning, so no event sent while it was away is lost.
 */
@Injectable()
export class CustomerPriceEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CustomerPriceEventsConsumer.name);
  private consumer?: RetryingConsumer;

  constructor(
    private readonly config: ConfigService,
    private readonly kafka: KafkaConsumerService,
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryReaderService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') return;
    const group = this.config.get<string>('KAFKA_GROUP_ID', 'customer-receivables-group');
    this.consumer = this.kafka.startConsumer({
      groupId: `${group}-prices`,
      topics: [KAFKA_TOPICS.INVENTORY_STOCK_EVENTS, KAFKA_TOPICS.ORDER_LIFECYCLE],
      fromBeginning: true,
      eachMessage: (payload) => this.handleMessage(payload),
    });
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  private async handleMessage({ topic, message }: EachMessagePayload) {
    if (!message.value) return;
    let event: any;
    try {
      event = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn(`Skipping non-JSON message on ${topic}`);
      return;
    }
    // Rethrown, so kafkajs retries the message
    await this.handle(message.headers?.eventType?.toString() ?? event.eventType, event);
  }

  async handle(eventType: string, event: any) {
    switch (eventType) {
      case KAFKA_EVENTS.LIST_PRICE_CHANGED:
        return this.listPriceChanged(event);
      case KAFKA_EVENTS.ITEMS_CHANGED:
        return this.itemsChanged(event);
      case KAFKA_EVENTS.PRICE_LEVEL_CHANGED:
        if (this.company(event) && typeof event.levelCode === 'string') await requestPrices(this.prisma, 'LEVEL', event.companyId, [event.levelCode], 'LEVEL', `the fallback of ${event.levelCode} changed`, event.by ?? 'system');
        return;
      case KAFKA_EVENTS.CUSTOMER_PRICE_STALE:
        return this.stale(event);
      default:
        return;
    }
  }

  /** A price that starts later is the daily run's. A level's first price for an item may be a base customers' rules waited for. */
  private async listPriceChanged(event: any) {
    if (!this.company(event) || !Array.isArray(event.changes)) return;
    const today = businessToday();
    const now = (event.changes as any[]).filter((c) => typeof c?.itemId === 'string' && String(c.effectiveFrom) <= today).slice(0, MAX_NAMED);
    const first = new Set(now.filter((c) => c.oldRate === null || c.oldRate === undefined).map((c) => c.itemId as string));
    const by = event.by ?? 'system';
    await requestPrices(this.prisma, 'ITEM', event.companyId, now.map((c) => c.itemId as string).filter((id) => !first.has(id)), 'BASE', 'base price changed', by);
    for (const levelCode of new Set(now.filter((c) => first.has(c.itemId)).map((c) => String(c.levelCode)))) {
      await requestPrices(this.prisma, 'ITEM', event.companyId, now.filter((c) => first.has(c.itemId) && String(c.levelCode) === levelCode).map((c) => c.itemId as string), 'BASE', 'base price set', by, [levelCode]);
    }
  }

  /** The item master is every company's. A merged brand or category moves every rule on it: its customers are asked for. */
  private async itemsChanged(event: any) {
    const itemIds = textList(event.itemIds);
    const named = textList(event.taxonIds);
    // A into B, then B into C: the event names B and C, and a rule may still be on A
    const taxonIds = [...new Set([...named, ...(await this.inventory.aliasesOf(named))])];
    for (const companyId of COMPANIES) await requestPrices(this.prisma, 'ITEM', companyId, itemIds, 'ITEM', 'item changed', 'system', true);
    if (!taxonIds.length) return;
    // A merge is one person's act, now and then: the customers with a rule on it, a page at a time
    for (let after = NIL_UUID; ; ) {
      const rows = await this.prisma.$queryRaw<{ companyId: string; customerId: string }[]>`
        SELECT DISTINCT r."companyId", r."customerId" FROM customer_price_rules r
         WHERE r."scopeId" = ANY(${taxonIds}::uuid[]) AND r.active AND r."customerId" > ${after}::uuid ORDER BY 2, 1 LIMIT ${MAX_NAMED}`;
      for (const companyId of COMPANIES) {
        await requestPrices(this.prisma, 'CUSTOMER', companyId, rows.filter((r) => r.companyId === companyId).map((r) => r.customerId), 'ITEM', 'a brand or category was merged', 'system');
      }
      if (rows.length < MAX_NAMED) return;
      after = rows[rows.length - 1].customerId;
    }
  }

  /** An order's lines whose saved price was behind: put right now, in one transaction. */
  private async stale(event: any) {
    if (!this.company(event) || typeof event.customerId !== 'string') return;
    const pairs = textList(event.itemIds).slice(0, 200).map((itemId) => ({ customerId: event.customerId as string, itemId }));
    await this.prisma.$transaction(
      async (tx) => {
        const { changed } = await bring(tx, this.inventory, event.companyId, pairs, { why: 'an order found the price behind', by: 'system' });
        if (!changed) return;
        const customer = await tx.customer.findUnique({ where: { id: event.customerId }, select: { name: true, code: true } });
        await tx.customerAuditLog.create({
          data: {
            companyId: event.companyId,
            action: CUSTOMER_AUDIT_ACTIONS.PRICES_RECALCULATED,
            customerId: event.customerId,
            detail: `${customer ? `${customer.name} (${customer.code})` : event.customerId}: an order found prices behind: ${countOf(changed, 'customer price')} worked out again`,
            actorId: 'system',
            actorRole: 'SYSTEM',
          },
        });
      },
      { timeout: 15_000 },
    );
  }

  private company(event: any): boolean {
    if (COMPANIES.includes(event?.companyId)) return true;
    this.logger.error('Price event skipped: no company');
    return false;
  }
}
