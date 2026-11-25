import { Prisma } from '@prisma/client';

/**
 * Which price applies to an item for a customer (P6e, choice-doc plans/0.1.0/P6-BUILD-CONTRACT.md section 7). The same file in
 * order-sales (the price check, the preview and the guard), customer-receivables (what is saved in customer_prices) and
 * document-scan (a scanned order's rates): copy it byte for byte, never edit it in one service (customer-price.util.sha256).
 *
 * Pure: levels, prices, the customer's rows and the business date are passed in. The most specific decides:
 *   1. the customer's FIXED price for the item, typed by a person;
 *   2. the customer's PERCENT price for the item: a percentage on a base level's price;
 *   3. the customer's wider rule: its brand's, else its category's, else the one for every item (a RULE row holds its result);
 *   4. the level's price, else its fallback's, and so on (MAX_LEVEL_CHAIN levels);
 *   5. none.
 * A PERCENT price or a rule whose base has no price goes straight to 4. Dates are business dates (YYYY-MM-DD), both ends included.
 *
 * The price saved in customer_prices is used while what it was worked out from still holds (the base price, the percentage and the
 * rule): the same is worked out here from the base price in force, so a saved price the refresh has not reached yet is never used.
 * `behind` says what is saved is not what should be.
 */

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/** The base of a percentage: a level's code, or this, the level the order is at (the customer's own, else its channel's). */
export const CUSTOMER_LEVEL = 'CUSTOMER_LEVEL';
/** A level and its fallbacks are at most this many (inventory refuses a longer chain and a loop: 400 FALLBACK_LOOP). */
export const MAX_LEVEL_CHAIN = 5;
/** The level a channel is priced at for a customer without one of its own. Inventory never retires these (its CHANNEL_LEVELS). */
export const CHANNEL_LEVEL: Record<string, string> = { INSTITUTIONAL: 'INSTITUTIONAL', RETAIL: 'CASH_AND_CARRY', LULU: 'LULU' };

/** The level of an order: the customer's own on every channel, else the channel's. */
export function levelInEffect(ownLevelCode: string | null, channel: string): string {
  return ownLevelCode ?? CHANNEL_LEVEL[channel] ?? CHANNEL_LEVEL.INSTITUTIONAL;
}

/** A selling price and a line's rate keep this many decimals, half up at the last: the one place a calculated price is cut. */
export const PRICE_DECIMALS = 4;

/** A row of inventory's v_price_levels. MRP is no list: its price is the item's MRP. */
export interface PriceLevelFact {
  code: string;
  name: string;
  kind: 'LIST' | 'MRP';
  fallbackCode: string | null;
}
export type PriceLevels = ReadonlyMap<string, PriceLevelFact>;

/** A percentage on a base, as a PERCENT price or a rule holds it. */
export interface PercentOnBase {
  baseLevelCode: string;
  percent: Decimal;
}

interface InForce {
  effectiveFrom: string;
  effectiveTo: string | null;
}

/** What was saved for a percentage: the price, and the base price it was worked out from. */
interface Saved {
  unitPrice: Decimal | null;
  basePrice: Decimal | null;
}

/** A row of v_customer_prices. */
export type CustomerPriceRow = InForce &
  (({ kind: 'FIXED'; unitPrice: Decimal }) | ({ kind: 'PERCENT' } & PercentOnBase & Saved) | ({ kind: 'RULE'; ruleId: string | null } & PercentOnBase & Saved));

/** A row of v_customer_price_rules. `scopeId` is the brand or category as it is now (a merged one's survivor), null for ALL. */
export interface CustomerPriceRule extends InForce, PercentOnBase {
  ruleId: string;
  scope: 'ALL' | 'CATEGORY' | 'BRAND';
  scopeId: string | null;
}

/** What is known of an item: its MRP, the price in force per level code, its taxa and the customer's row for it. */
export interface PriceFacts {
  mrp: Decimal;
  levelPrices: Readonly<Record<string, Decimal>>;
  brandId: string | null;
  categoryId: string | null;
  customerPrice: CustomerPriceRow | null;
  /** No RULE row is kept for a dormant item. */
  dormant?: boolean;
}

export interface PriceBook {
  levels: PriceLevels;
  rules: readonly CustomerPriceRule[];
  /** The business date the price is for. */
  day: string;
  /** What is saved for the customer stands at its own level (an order may be at another), and no RULE row is kept for a deactivated one. Left out: the level asked for, active. */
  customer?: { level: string; active: boolean };
}

export interface AppliedPrice {
  source: 'CUSTOMER' | 'CUSTOMER_RULE' | 'LEVEL' | 'NONE';

  price: Decimal | null;
  /** The level the price, or a percentage's base price, was read at; null for FIXED and NONE. */
  levelCode: string | null;
  /** That level is a fallback of the one asked for. */
  fallback: boolean;
  /** The base price of a percentage. */
  basePrice: Decimal | null;
  percent: Decimal | null;
  ruleId: string | null;
  /** In words for the screen and the record: "Cash & Carry + 5%", "Lulu (S)", "Lulu (S) (Cash & Carry price)". Never a cost. */
  label: string | null;
  /** What customer_prices holds for the item is not what it should: the refresh has not come yet. */
  behind: boolean;
}

/** base x (100 + percent) / 100, kept to PRICE_DECIMALS. Null when nothing is left to bill. */
export function percentOf(base: Decimal, percent: Decimal): Decimal | null {
  const price = base.times(new D(100).plus(percent)).div(100).toDecimalPlaces(PRICE_DECIMALS, D.ROUND_HALF_UP);
  return price.gt(0) ? price : null;
}

/** A price as a JSON number, with its decimals (2 to 4). */
export const priceNumber = (price: Decimal): number => Number(price.toFixed(PRICE_DECIMALS));

/** A price in words: rupees with 2 to 4 decimals. */
export const priceInr = (price: Decimal): string => `₹${Number(price).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: PRICE_DECIMALS })}`;

const inForce = (row: InForce, day: string) => row.effectiveFrom <= day && (row.effectiveTo === null || row.effectiveTo >= day);

/** The price of a level for an item: its own, else the first one its fallbacks have. */
export function levelPrice(item: Pick<PriceFacts, 'mrp' | 'levelPrices'>, code: string, levels: PriceLevels): { price: Decimal; levelCode: string } | null {
  let next: string | null = code;
  for (let i = 0; next !== null && i < MAX_LEVEL_CHAIN; i++) {
    const level: PriceLevelFact | undefined = levels.get(next);
    if (!level) return null;
    const price = level.kind === 'MRP' ? (item.mrp.gt(0) ? item.mrp : null) : (item.levelPrices[level.code] ?? null);
    if (price) return { price, levelCode: level.code };
    next = level.fallbackCode;
  }
  return null;
}

const nameOf = (levels: PriceLevels, code: string) => levels.get(code)?.name ?? code;
const percentWords = (p: Decimal) => (p.isZero() ? '' : p.gt(0) ? ` + ${p.toString()}%` : ` - ${p.abs().toString()}%`);

/** "Cash & Carry + 5%", with the level the price came from when that is a fallback of the one asked for. */
export function priceLabel(levels: PriceLevels, asked: string, found: string, percent: Decimal | null): string {
  return `${nameOf(levels, asked)}${percent ? percentWords(percent) : ''}${found === asked ? '' : ` (${nameOf(levels, found)} price)`}`;
}

/** The result of a percentage on a base, or null when the base has no price. `level` stands for CUSTOMER_LEVEL. */
export function percentPrice(item: Pick<PriceFacts, 'mrp' | 'levelPrices'>, on: PercentOnBase, level: string, levels: PriceLevels) {
  const asked = on.baseLevelCode === CUSTOMER_LEVEL ? level : on.baseLevelCode;
  const base = levelPrice(item, asked, levels);
  const price = base ? percentOf(base.price, on.percent) : null;
  return base && price
    ? { price, basePrice: base.price, levelCode: base.levelCode, fallback: base.levelCode !== asked, label: priceLabel(levels, asked, base.levelCode, on.percent) }
    : null;
}

/** The rule that decides an item: its brand's, else its category's, else ALL's; the newest when a merge left two of them. */
export function ruleFor(item: Pick<PriceFacts, 'brandId' | 'categoryId'>, rules: readonly CustomerPriceRule[], day: string): CustomerPriceRule | null {
  const newest = (some: CustomerPriceRule[]): CustomerPriceRule | undefined =>
    some.sort((a, b) => (a.effectiveFrom !== b.effectiveFrom ? (a.effectiveFrom < b.effectiveFrom ? 1 : -1) : a.ruleId < b.ruleId ? 1 : -1))[0];
  const live = rules.filter((r) => inForce(r, day));
  return (
    newest(live.filter((r) => r.scope === 'BRAND' && item.brandId !== null && r.scopeId === item.brandId)) ??
    newest(live.filter((r) => r.scope === 'CATEGORY' && item.categoryId !== null && r.scopeId === item.categoryId)) ??
    newest(live.filter((r) => r.scope === 'ALL')) ??
    null
  );
}

const sameDecimal = (a: Decimal | null, b: Decimal | null) => (a === null ? b === null : b !== null && a.equals(b));

/** The saved row still holds what it was worked out from: the base price, the percentage and, of a RULE row, the rule. */
export function savedHolds(row: CustomerPriceRow | null, on: PercentOnBase, ruleId: string | null, basePrice: Decimal): row is Extract<CustomerPriceRow, { kind: 'PERCENT' | 'RULE' }> {
  if (!row || row.kind === 'FIXED' || row.unitPrice === null) return false;
  if (row.kind === 'RULE' && (row.ruleId !== ruleId || row.baseLevelCode !== on.baseLevelCode || !row.percent.equals(on.percent))) return false;
  return sameDecimal(row.basePrice, basePrice);
}

/** What customer_prices holds for the item is not what the jobs should have left there: at the customer's own level, whatever the order's. */
function savedBehind(item: PriceFacts, level: string, book: PriceBook): boolean {
  const row = item.customerPrice;
  if (row?.kind === 'FIXED') return false;
  const at = book.customer?.level ?? level;
  if (row?.kind === 'PERCENT') {
    const found = percentPrice(item, row, at, book.levels);
    return found ? !sameDecimal(row.unitPrice, found.price) || !sameDecimal(row.basePrice, found.basePrice) : row.unitPrice !== null;
  }
  const rule = book.customer?.active === false || item.dormant ? null : ruleFor(item, book.rules, book.day);
  const found = rule && percentPrice(item, rule, at, book.levels);
  if (!rule || !found) return row !== null;
  return !savedHolds(row, rule, rule.ruleId, found.basePrice);
}

/** The price that applies to an item at a level. */
export function applicablePrice(item: PriceFacts, level: string, book: PriceBook): AppliedPrice {
  const none = { levelCode: null, fallback: false, basePrice: null, percent: null, ruleId: null, label: null, behind: savedBehind(item, level, book) };
  const row = item.customerPrice;
  const own = row && row.kind !== 'RULE' && inForce(row, book.day) ? row : null;
  if (own?.kind === 'FIXED') return { ...none, source: 'CUSTOMER', price: own.unitPrice };
  const rule = own ? null : ruleFor(item, book.rules, book.day);
  const on: PercentOnBase | null = own ?? rule;
  // A row of the customer's own that is not in force yet, or no longer, keeps its place: there is no RULE row beside it
  const place = own ?? (row?.kind === 'RULE' ? row : null);
  if (on) {
    const found = percentPrice(item, on, level, book.levels);
    if (found) {
      const ruleId = rule?.ruleId ?? null;
      const holds = savedHolds(place, on, ruleId, found.basePrice);
      return {
        ...none,
        source: 'CUSTOMER_RULE',
        ...found,
        price: holds ? place.unitPrice! : found.price,
        percent: on.percent,
        ruleId,
      };
    }
  }
  const found = levelPrice(item, level, book.levels);
  if (!found) return { ...none, source: 'NONE', price: null };
  return { ...none, source: 'LEVEL', price: found.price, levelCode: found.levelCode, fallback: found.levelCode !== level, label: priceLabel(book.levels, level, found.levelCode, null) };
}
