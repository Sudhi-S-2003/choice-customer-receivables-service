import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { ERROR_CODES, MRP_PRICE_LEVEL } from '../../common/constants/business.constants';

export interface CatalogItem {
  id: string;
  sku: string;
  name: string;
  primaryUom: string;
  mrp: Prisma.Decimal;
}

/** What a credit note line needs of an item: an on-account note takes its GST from here. */
export interface CreditItemFacts {
  id: string;
  sku: string;
  name: string;
  primaryUom: string;
  hsnCode: string | null;
  gstRate: Prisma.Decimal;
}

/**
 * Direct read-only access to choice_inventory_db (AGENT.md §3.5): the published contract views
 * v_catalog_items and v_item_prices, as the read-only role. Never the owner's tables, never writes.
 */
@Injectable()
export class InventoryReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(InventoryReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('INVENTORY_READ_DATABASE_URL'),
      max: Number(config.get<string>('INVENTORY_READ_POOL_MAX', '10')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'customer-receivables-service',
    });
    this.pool.on('error', (err) => this.logger.error(`Inventory read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async findCatalogItems(itemIds: string[]): Promise<Map<string, CatalogItem>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, sku, name, primary_uom, mrp FROM v_catalog_items WHERE item_id = ANY($1::text[])`,
      [itemIds],
    );
    return new Map(
      rows.map((r) => [
        r.item_id,
        { id: r.item_id, sku: r.sku, name: r.name, primaryUom: r.primary_uom, mrp: new Prisma.Decimal(r.mrp) },
      ]),
    );
  }

  async creditItemFacts(itemIds: string[]): Promise<Map<string, CreditItemFacts>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, sku, name, primary_uom, hsn_code, gst_rate FROM v_catalog_items WHERE item_id = ANY($1::text[])`,
      [itemIds],
    );
    return new Map(
      rows.map((r) => [
        r.item_id,
        { id: r.item_id, sku: r.sku, name: r.name, primaryUom: r.primary_uom, hsnCode: r.hsn_code, gstRate: new Prisma.Decimal(r.gst_rate) },
      ]),
    );
  }

  /**
   * The price in force today per item at a price level, in this company's lists. An item with no price is left
   * out. MRP is no list: it is the item's MRP, and an MRP of 0 means none.
   */
  async levelPrices(companyId: string, level: string, items: CatalogItem[]): Promise<Map<string, Prisma.Decimal>> {
    if (items.length === 0) return new Map();
    if (level === MRP_PRICE_LEVEL) {
      return new Map(items.filter((i) => i.mrp.gt(0)).map((i) => [i.id, i.mrp]));
    }
    const rows = await this.query(
      `SELECT item_id, unit_price FROM v_item_prices
        WHERE company_id = $1 AND price_level = $2 AND item_id = ANY($3::text[])`,
      [companyId, level, items.map((i) => i.id)],
    );
    return new Map(rows.map((r) => [r.item_id, new Prisma.Decimal(r.unit_price)]));
  }

  private async query(sql: string, params: unknown[]): Promise<any[]> {
    try {
      const { rows } = await this.pool.query(sql, params);
      return rows;
    } catch (err: any) {
      this.logger.error(`choice_inventory_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Inventory data is temporarily unavailable',
      });
    }
  }
}
