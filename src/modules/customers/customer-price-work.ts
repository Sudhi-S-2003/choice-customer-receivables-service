// What is saved in customer_prices and how it is worked out (P6e): the requests for work, the facts a chunk needs, and the one
// function that brings a set of (customer, item) pairs to what they should be. The page (customer-prices.service.ts), the rules and
// the jobs (customer-price-jobs.service.ts) share it; the arithmetic itself is customer-price.util.ts, the same in order-sales.
import { CustomerPrice, CustomerPriceRule as RuleRow, PriceRefreshCause, PriceRefreshKind, Prisma } from '@prisma/client';
import { MAX_ACTIVE_RULES } from '../../common/constants/business.constants';
import { businessToday, fromDbDate, toDbDate } from '../../common/utils/date.util';
import { CustomerPriceRow, CustomerPriceRule, CUSTOMER_LEVEL, levelInEffect, levelPrice, percentPrice, PRICE_DECIMALS, priceLabel, PriceLevels, ruleFor } from '../../common/utils/customer-price.util';
import { uuidv7 } from '../../common/utils/uuidv7.util';
import { CatalogItem, InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';

/** The pairs one step works: the house chunk. */
export const PRICE_CHUNK = 100;
/** The most rules one step reads: 200 of a customer, 100 customers. */
const MAX_RULES_READ = MAX_ACTIVE_RULES * PRICE_CHUNK;

type Raw = Pick<Prisma.TransactionClient, '$executeRaw'>;

/**
 * Asks for prices to be worked out again (price_refreshes), in the transaction that changes what they stand on. Unfinished, there is
 * one row per thing covered: asked for again, it starts over and keeps its place in the queue. `wider` (ITEM): also the customers
 * whose rules give them no price for the item yet; of some levels, only those whose rules may stand on one of these.
 */
export async function requestPrices(tx: Raw, kind: PriceRefreshKind, companyId: string, keys: string[], cause: PriceRefreshCause, why: string, by: string, wider: boolean | string[] = false): Promise<void> {
  const unique = [...new Set(keys)].sort();
  if (!unique.length) return;
  const levels = Array.isArray(wider) ? [...new Set(wider)].sort() : [];
  await tx.$executeRaw`
    INSERT INTO price_refreshes (id, kind, "companyId", key, cause, why, wider, "levelCodes", "requestedBy")
    SELECT k.id, ${kind}::"PriceRefreshKind", ${companyId}, k.key, ${cause}::"PriceRefreshCause", ${why}, ${wider !== false}, ${levels}::text[], ${by}
      FROM unnest(${unique.map(() => uuidv7())}::uuid[], ${unique}::text[]) AS k(id, key) ORDER BY k.key
    ON CONFLICT (kind, "companyId", key) WHERE state <> 'DONE' DO UPDATE
      SET wider = price_refreshes.wider OR EXCLUDED.wider,
          "levelCodes" = CASE WHEN (price_refreshes.wider AND price_refreshes."levelCodes" = '{}') OR (EXCLUDED.wider AND EXCLUDED."levelCodes" = '{}') THEN '{}'
                              ELSE ARRAY(SELECT DISTINCT unnest(price_refreshes."levelCodes" || EXCLUDED."levelCodes") ORDER BY 1) END,
          phase = 0, "afterKey" = '00000000-0000-0000-0000-000000000000', done = 0, total = NULL, checks = 0, cause = EXCLUDED.cause, why = EXCLUDED.why, "requestedBy" = EXCLUDED."requestedBy"`;
}

/** What a set of items stands on, in one company: read before a transaction, or by a job's step. */
export interface ItemBook {
  levels: PriceLevels;
  items: Map<string, CatalogItem>;
  prices: Map<string, Record<string, Prisma.Decimal>>;
  /** A merged brand or category, to its survivor. */
  survivors: Map<string, string>;
  day: string;
}

/** `scopeIds`: the brands and categories of the rules in hand, to follow one that was merged. */
export async function itemBook(inventory: InventoryReaderService, companyId: string, itemIds: string[], scopeIds: string[]): Promise<ItemBook> {
  const [levels, items, prices, taxa] = await Promise.all([
    inventory.priceLevels(companyId),
    inventory.findCatalogItems(itemIds),
    inventory.itemPrices(companyId, itemIds),
    inventory.taxa([...new Set(scopeIds)]),
  ]);
  const survivors = new Map([...taxa.values()].flatMap((t) => (t.mergedInto ? [[t.id, t.mergedInto] as const] : [])));
  return { levels, items, prices, survivors, day: businessToday() };
}

export const toRule = (r: RuleRow, survivors: ReadonlyMap<string, string>): CustomerPriceRule => ({
  ruleId: r.id,
  scope: r.scope,
  scopeId: r.scopeId === null ? null : (survivors.get(r.scopeId) ?? r.scopeId),
  baseLevelCode: r.baseLevelCode,
  percent: r.percent,
  effectiveFrom: fromDbDate(r.effectiveFrom),
  effectiveTo: r.effectiveTo ? fromDbDate(r.effectiveTo) : null,
});

/** A row as the shared function takes it. */
export function toPriceRow(p: CustomerPrice): CustomerPriceRow {
  const dates = { effectiveFrom: fromDbDate(p.effectiveFrom), effectiveTo: p.effectiveTo ? fromDbDate(p.effectiveTo) : null };
  if (p.kind === 'FIXED') return { ...dates, kind: 'FIXED', unitPrice: p.unitPrice! };
  const on = { baseLevelCode: p.baseLevelCode!, percent: p.percent!, unitPrice: p.unitPrice, basePrice: p.basePrice };
  return p.kind === 'RULE' ? { ...dates, ...on, kind: 'RULE', ruleId: p.ruleId } : { ...dates, ...on, kind: 'PERCENT' };
}

/** A customer's active rules, whatever their dates; `except` leaves one out (the rule being changed), in the query. */
export function activeRules(db: Pick<Prisma.TransactionClient, 'customerPriceRule'>, companyId: string, customerId: string, except?: string): Promise<RuleRow[]> {
  return db.customerPriceRule.findMany({
    where: { companyId, customerId, active: true, ...(except ? { id: { not: except } } : {}) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MAX_ACTIVE_RULES,
  });
}

export interface Pair {
  customerId: string;
  itemId: string;
}

export interface Reconciled {
  /** Rows whose price moved, added or removed. */
  changed: number;
  /** The largest move of a price, in percent, and the base price it moved with. */
  maxPct: Prisma.Decimal | null;
  oldBase: Prisma.Decimal | null;
  newBase: Prisma.Decimal | null;
}

/** Why a row moves, and who caused it: a PERCENT row's history line says so. */
export interface Moved {
  why: string;
  by: string;
}

export const NOTHING: Reconciled = { changed: 0, maxPct: null, oldBase: null, newBase: null };
/** price_refreshes.maxPct is Decimal(12, 2) */
const MAX_PCT = new Prisma.Decimal('9999999999.99');

/**
 * The prices of these customers are written by one worker at a time: taken first, in key order, and held to the commit. What the
 * prices stand on is read after it, so that of two workers the later one writes what is in force later.
 */
export async function lockPrices(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, companyId: string, customerIds: string[]): Promise<void> {
  const keys = [...new Set(customerIds)].map((id) => `customer-prices:${companyId}:${id}`);
  await tx.$queryRaw`SELECT COUNT(pg_advisory_xact_lock(k.key))::int AS held FROM (SELECT DISTINCT hashtextextended(name, 0) AS key FROM unnest(${keys}::text[]) AS n(name) ORDER BY 1) k`;
}

/** Pairs of few items: their customers' lock, then, read under it, their rules and the items' book, then what the pairs should be. */
export async function bring(tx: Prisma.TransactionClient, inventory: InventoryReaderService, companyId: string, pairs: Pair[], moved: Moved): Promise<Reconciled> {
  if (!pairs.length) return NOTHING;
  const customerIds = [...new Set(pairs.map((p) => p.customerId))];
  await lockPrices(tx, companyId, customerIds);
  const itemIds = [...new Set(pairs.map((p) => p.itemId))];
  const items = await inventory.findCatalogItems(itemIds);
  const taxa = [...new Set([...items.values()].flatMap((i) => [i.brandId, i.categoryId].filter((id): id is string => !!id)))];
  const rules = await rulesOn(tx, companyId, customerIds, [...taxa, ...(await inventory.aliasesOf(taxa))]);
  const book = await itemBook(inventory, companyId, itemIds, rules.flatMap((r) => (r.scopeId ? [r.scopeId] : [])));
  return reconcile(tx, companyId, pairs, book, rules, moved);
}

const keyOf = (p: Pair) => `${p.customerId}|${p.itemId}`;
const same = (a: Prisma.Decimal | null, b: Prisma.Decimal | null) => (a === null ? b === null : b !== null && a.equals(b));

/**
 * Brings these pairs of one company to what they should be, in the caller's transaction, set by set and in key order: a PERCENT row's
 * price and base, with a history line when its price moves, a RULE row added, changed or taken away. A FIXED row is never touched, nor
 * a PERCENT row a person changed meanwhile (its version): that change was worked out with it. Done twice it changes nothing. The
 * caller holds lockPrices of the customers and read the book and the rules after it.
 */
export async function reconcile(tx: Prisma.TransactionClient, companyId: string, pairs: Pair[], book: ItemBook, rules: RuleRow[], moved: Moved): Promise<Reconciled> {
  const out: Reconciled = { ...NOTHING };
  if (!pairs.length) return out;
  const customerIds = [...new Set(pairs.map((p) => p.customerId))];
  const itemIds = [...new Set(pairs.map((p) => p.itemId))];
  const [customers, rows] = await Promise.all([
    tx.customer.findMany({ where: { id: { in: customerIds }, companyId }, select: { id: true, name: true, active: true, channel: true, priceLevelCode: true }, orderBy: { id: 'asc' }, take: customerIds.length }),
    tx.customerPrice.findMany({ where: { companyId, customerId: { in: customerIds }, itemId: { in: itemIds } }, orderBy: { id: 'asc' }, take: customerIds.length * itemIds.length }),
  ]);
  const customerOf = new Map(customers.map((c) => [c.id, c]));
  const rowOf = new Map(rows.map((r) => [keyOf(r), r]));
  const rulesOf = new Map<string, CustomerPriceRule[]>();
  for (const r of rules) rulesOf.set(r.customerId, [...(rulesOf.get(r.customerId) ?? []), toRule(r, book.survivors)]);

  const count = (row: CustomerPrice | null, price: Prisma.Decimal | null, base: Prisma.Decimal | null) => {
    if (row && same(row.unitPrice, price)) return;
    out.changed += 1;
    if (!row?.unitPrice?.gt(0) || price === null) return;
    const pct = Prisma.Decimal.min(price.minus(row.unitPrice).times(100).div(row.unitPrice).toDecimalPlaces(2), MAX_PCT);
    if (out.maxPct === null || pct.abs().gt(out.maxPct.abs())) Object.assign(out, { maxPct: pct, oldBase: row.basePrice, newBase: base });
  };

  const updates: { id: string; version: number; price: string | null; base: string | null }[] = [];
  const lines = new Map<string, Prisma.CustomerPriceChangeCreateManyInput>();
  const upserts: Record<string, string | null>[] = [];
  const removals: string[] = [];
  for (const pair of [...pairs].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1))) {
    const row = rowOf.get(keyOf(pair)) ?? null;
    const customer = customerOf.get(pair.customerId);
    if (row?.kind === 'FIXED' || !customer) continue;
    const item = book.items.get(pair.itemId);
    const facts = item ? { mrp: item.mrp, levelPrices: book.prices.get(item.id) ?? {} } : null;
    const level = levelInEffect(customer.priceLevelCode, customer.channel);
    if (row?.kind === 'PERCENT') {
      const on = { baseLevelCode: row.baseLevelCode!, percent: row.percent! };
      const found = facts ? percentPrice(facts, on, level, book.levels) : null;
      const price = found?.price ?? null;
      // The base is kept even when nothing is left of it to charge
      const base = facts ? (levelPrice(facts, on.baseLevelCode === CUSTOMER_LEVEL ? level : on.baseLevelCode, book.levels)?.price ?? null) : null;
      if (same(row.unitPrice, price) && same(row.basePrice, base)) continue;
      count(row, price, base);
      if (!same(row.unitPrice, price)) {
        const asked = on.baseLevelCode === CUSTOMER_LEVEL ? level : on.baseLevelCode;
        lines.set(row.id, {
          id: uuidv7(),
          companyId,
          customerId: pair.customerId,
          customerName: customer.name,
          itemId: pair.itemId,
          oldPrice: row.unitPrice,
          newPrice: price,
          oldKind: 'PERCENT',
          newKind: 'PERCENT',
          detail: priceLabel(book.levels, asked, asked, on.percent),
          effectiveFrom: toDbDate(book.day),
          reason: moved.why,
          source: 'RULE',
          changedBy: moved.by,
        });
      }
      updates.push({ id: row.id, version: row.version, price: price?.toFixed(PRICE_DECIMALS) ?? null, base: base?.toFixed(PRICE_DECIMALS) ?? null });
      continue;
    }
    // No row of the customer's own: what its wider rule gives, while the customer and the item are in use
    const rule = item && !item.dormant && customer.active ? ruleFor(item, rulesOf.get(pair.customerId) ?? [], book.day) : null;
    const found = rule && facts ? percentPrice(facts, rule, level, book.levels) : null;
    if (!rule || !found) {
      if (row) {
        removals.push(row.id);
        out.changed += 1;
      }
      continue;
    }
    const keeps =
      row !== null && row.ruleId === rule.ruleId && row.baseLevelCode === rule.baseLevelCode && same(row.percent, rule.percent) && same(row.unitPrice, found.price) && same(row.basePrice, found.basePrice) && fromDbDate(row.effectiveFrom) === rule.effectiveFrom && (row.effectiveTo ? fromDbDate(row.effectiveTo) : null) === rule.effectiveTo;
    if (keeps) continue;
    count(row, found.price, found.basePrice);
    upserts.push({
      id: row?.id ?? uuidv7(),
      customerId: pair.customerId,
      itemId: pair.itemId,
      unitPrice: found.price.toFixed(PRICE_DECIMALS),
      basePrice: found.basePrice.toFixed(PRICE_DECIMALS),
      baseLevelCode: rule.baseLevelCode,
      percent: rule.percent.toFixed(PRICE_DECIMALS),
      ruleId: rule.ruleId,
      effectiveFrom: rule.effectiveFrom,
      effectiveTo: rule.effectiveTo,
    });
  }

  if (updates.length) {
    const written = await tx.$queryRaw<{ id: string }[]>`
      UPDATE customer_prices c SET "unitPrice" = v.price, "basePrice" = v.base, "calculatedAt" = now()
        FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS v(id uuid, version int, price numeric, base numeric)
       WHERE c.id = v.id AND c.kind = 'PERCENT' AND c.version = v.version
      RETURNING c.id`;
    const data = written.flatMap((w) => lines.get(w.id) ?? []);
    if (data.length) await tx.customerPriceChange.createMany({ data });
  }
  if (removals.length) await tx.$executeRaw`DELETE FROM customer_prices WHERE id = ANY(${removals}::uuid[]) AND kind = 'RULE'`;
  if (upserts.length) {
    await tx.$executeRaw`
      INSERT INTO customer_prices (id, "companyId", "customerId", "itemId", kind, "unitPrice", "basePrice", "baseLevelCode", percent, "ruleId",
                                   "effectiveFrom", "effectiveTo", source, "calculatedAt", "updatedAt")
      SELECT v.id, ${companyId}, v."customerId", v."itemId", 'RULE'::"CustomerPriceKind", v."unitPrice", v."basePrice", v."baseLevelCode", v.percent, v."ruleId",
             v."effectiveFrom", v."effectiveTo", 'RULE'::"CustomerPriceSource", now(), now()
        FROM jsonb_to_recordset(${JSON.stringify(upserts)}::jsonb)
          AS v(id uuid, "customerId" uuid, "itemId" uuid, "unitPrice" numeric, "basePrice" numeric, "baseLevelCode" text, percent numeric, "ruleId" uuid, "effectiveFrom" date, "effectiveTo" date)
       ORDER BY v."customerId", v."itemId"
      ON CONFLICT ("companyId", "customerId", "itemId") DO UPDATE
        SET "unitPrice" = EXCLUDED."unitPrice", "basePrice" = EXCLUDED."basePrice", "baseLevelCode" = EXCLUDED."baseLevelCode", percent = EXCLUDED.percent,
            "ruleId" = EXCLUDED."ruleId", "effectiveFrom" = EXCLUDED."effectiveFrom", "effectiveTo" = EXCLUDED."effectiveTo", "calculatedAt" = now()
      WHERE customer_prices.kind = 'RULE'`;
  }
  return out;
}

/** The active rules of these customers that may decide these items: for a step that works one item for many customers. */
export function rulesOn(tx: Prisma.TransactionClient, companyId: string, customerIds: string[], scopeIds: string[]): Promise<RuleRow[]> {
  return tx.customerPriceRule.findMany({
    where: { companyId, active: true, customerId: { in: customerIds }, OR: [{ scope: 'ALL' }, { scopeId: { in: scopeIds } }] },
    orderBy: [{ customerId: 'asc' }, { id: 'asc' }],
    take: MAX_RULES_READ,
  });
}
