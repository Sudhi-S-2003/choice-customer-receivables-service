import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// The pg-reader pattern first: dates as YYYY-MM-DD text, instants as Dates, whatever the process zone
import './pg-types';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { PriceLevelFact } from '../../common/utils/customer-price.util';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';

export interface CatalogItem {
  id: string;
  sku: string;
  name: string;
  primaryUom: string;
  mrp: Prisma.Decimal;
  brandId: string | null;
  categoryId: string | null;
  dormant: boolean;
}

/** A price level of a book (v_price_levels). */
export interface PriceLevelRow extends PriceLevelFact {
  levelId: string;
  active: boolean;
}

/** A brand or category (v_item_taxa); a merged one names its survivor. */
export interface TaxonRow {
  id: string;
  kind: string;
  name: string;
  active: boolean;
  mergedInto: string | null;
}

/** No connection, or no answer in time: the owner is away. Anything else (a grant, a column) is a fault, and the price jobs count it. */
const AWAY = /^(08|53)|^57(P0[1-3]|014)$/;
const isAway = (err: any): boolean =>
  ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(err?.code) ||
  AWAY.test(String(err?.code ?? '')) ||
  /timeout|timed out|connection terminated|connection ended|not queryable/i.test(String(err?.message ?? ''));

/** More levels than a book can have (v_price_levels: at most 45). */
const MAX_LEVELS = 100;
const CATALOG_COLUMNS = 'item_id, sku, name, primary_uom, mrp, brand_id, category_id, dormant';
const toCatalogItem = (r: any): CatalogItem => ({
  id: r.item_id,
  sku: r.sku,
  name: r.name,
  primaryUom: r.primary_uom,
  mrp: new Prisma.Decimal(r.mrp ?? 0),
  brandId: r.brand_id ?? null,
  categoryId: r.category_id ?? null,
  dormant: r.dormant === true,
});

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
 * v_catalog_items, v_item_taxa, v_item_prices, v_price_levels and v_item_price_starts, as the read-only role. Never the owner's
 * tables, never writes.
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
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Inventory read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async findCatalogItems(itemIds: string[]): Promise<Map<string, CatalogItem>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT ${CATALOG_COLUMNS} FROM v_catalog_items WHERE item_id = ANY($1::uuid[])`,
      [itemIds],
    );
    return new Map(rows.map((r) => [r.item_id, toCatalogItem(r)]));
  }

  /** The items with these SKUs (letter case aside), for a price file's rows. */
  async itemsBySku(skus: string[]): Promise<CatalogItem[]> {
    if (skus.length === 0) return [];
    const rows = await this.query(`SELECT ${CATALOG_COLUMNS} FROM v_catalog_items WHERE sku = ANY($1::text[]) LIMIT $2`, [skus, skus.length]);
    return rows.map(toCatalogItem);
  }

  /**
   * A page of the products sold (dormant ones left out), by name then id, past a position: the stock_items (name, id) index. Every
   * word of the search must be in the name or the SKU.
   */
  async productPage(words: string[], after: { name: string; id: string } | null, limit: number): Promise<CatalogItem[]> {
    const params: unknown[] = [limit];
    const where = ['NOT dormant'];
    for (const word of words) {
      params.push(`%${word}%`);
      where.push(`(name ILIKE $${params.length} OR sku ILIKE $${params.length})`);
    }
    if (after) {
      params.push(after.name, after.id);
      where.push(`(name, item_id) > ($${params.length - 1}, $${params.length})`);
    }
    const rows = await this.query(`SELECT ${CATALOG_COLUMNS} FROM v_catalog_items WHERE ${where.join(' AND ')} ORDER BY name, item_id LIMIT $1`, params);
    return rows.map(toCatalogItem);
  }

  /** The ids of every item past an id, dormant ones too: how the price jobs walk the item master, a page at a time by its key. */
  async itemIdsAfter(after: string, limit: number): Promise<string[]> {
    const rows = await this.query(`SELECT item_id FROM v_catalog_items WHERE item_id > $1 ORDER BY item_id LIMIT $2`, [after, limit]);
    return rows.map((r) => r.item_id as string);
  }

  /** How many items there are: the jobs' "400 of 3,000". */
  async itemCount(): Promise<number> {
    const rows = await this.query(`SELECT COUNT(*)::int AS total FROM v_catalog_items`, []);
    return Number(rows[0]?.total ?? 0);
  }

  /** Brands and categories by id, as they are now. */
  async taxa(ids: string[]): Promise<Map<string, TaxonRow>> {
    if (ids.length === 0) return new Map();
    const rows = await this.query(`SELECT taxon_id, kind, name, active, merged_into_id FROM v_item_taxa WHERE taxon_id = ANY($1::uuid[])`, [ids]);
    return new Map(rows.map((r) => [r.taxon_id, { id: r.taxon_id, kind: r.kind, name: r.name, active: r.active === true, mergedInto: r.merged_into_id ?? null }]));
  }

  /** The brands and categories that were merged into these, so that a rule on one of them is a rule on its survivor. */
  async aliasesOf(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.query(`SELECT taxon_id FROM v_item_taxa WHERE merged_into_id = ANY($1::uuid[])`, [ids]);
    return rows.map((r) => r.taxon_id as string);
  }

  /** The book's price levels by code, inactive ones too (a customer may be at one that was retired since). */
  async priceLevels(companyId: string): Promise<Map<string, PriceLevelRow>> {
    const rows = await this.query(
      `SELECT level_id, code, name, kind, fallback_code, active FROM v_price_levels WHERE company_id = $1 ORDER BY sort_order, code LIMIT ${MAX_LEVELS}`,
      [companyId],
    );
    return new Map(rows.map((r) => [r.code, { levelId: r.level_id, code: r.code, name: r.name, kind: r.kind, fallbackCode: r.fallback_code ?? null, active: r.active === true }]));
  }

  /** The list prices in force today, per item and level code, in this company's lists. */
  async itemPrices(companyId: string, itemIds: string[]): Promise<Map<string, Record<string, Prisma.Decimal>>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(`SELECT item_id, price_level, unit_price FROM v_item_prices WHERE company_id = $1 AND item_id = ANY($2::uuid[])`, [companyId, itemIds]);
    const byItem = new Map<string, Record<string, Prisma.Decimal>>();
    for (const r of rows) byItem.set(r.item_id, { ...byItem.get(r.item_id), [r.price_level]: new Prisma.Decimal(r.unit_price) });
    return byItem;
  }

  /** The items whose list price starts in (from, to], with the levels it starts on, a page past a position: what the daily run works out again. */
  async priceStarts(companyId: string, from: string, to: string, after: { date: string; itemId: string } | null, limit: number): Promise<{ date: string; itemId: string; levelCodes: string[] }[]> {
    const rows = await this.query(
      `SELECT effective_from, item_id, array_agg(level_code) AS level_codes FROM v_item_price_starts
        WHERE company_id = $1 AND effective_from > $2::date AND effective_from <= $3::date ${after ? 'AND (effective_from, item_id) > ($5::date, $6::uuid)' : ''}
        GROUP BY effective_from, item_id
        ORDER BY effective_from, item_id
        LIMIT $4`,
      after ? [companyId, from, to, limit, after.date, after.itemId] : [companyId, from, to, limit],
    );
    return rows.map((r) => ({ date: r.effective_from as string, itemId: r.item_id as string, levelCodes: r.level_codes as string[] }));
  }

  async creditItemFacts(itemIds: string[]): Promise<Map<string, CreditItemFacts>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, sku, name, primary_uom, hsn_code, gst_rate FROM v_catalog_items WHERE item_id = ANY($1::uuid[])`,
      [itemIds],
    );
    return new Map(
      rows.map((r) => [
        r.item_id,
        { id: r.item_id, sku: r.sku, name: r.name, primaryUom: r.primary_uom, hsnCode: r.hsn_code, gstRate: new Prisma.Decimal(r.gst_rate) },
      ]),
    );
  }


  private async query(sql: string, params: unknown[]): Promise<any[]> {
    try {
      const { rows } = await this.pool.query(sql, params);
      return rows;
    } catch (err: any) {
      this.logger.error(`choice_inventory_db read failed: ${err.message}`);
      if (!isAway(err)) throw err;
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Inventory data is temporarily unavailable',
      });
    }
  }
}
