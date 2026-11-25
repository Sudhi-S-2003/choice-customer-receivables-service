import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Customer, CustomerPrice, CustomerPriceKind, CustomerPriceRule as RuleRow, PriceRefresh, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { currentTraceId } from '../../infrastructure/logging/log-context';
import { CatalogItem, InventoryReaderService, PriceLevelRow } from '../../infrastructure/readers/inventory-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, KAFKA_EVENTS, KAFKA_TOPICS, MAX_PRICE_FILE_ROWS, MAX_UNIT_PRICE } from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { boundedList, inChunks } from '../../common/dto/bounded-list';
import { decodeCursor, encodeCursor } from '../../common/dto/cursor';
import { assertCursorValue, rawPage } from '../../common/dto/list-plan';
import { dateRange, escapeLike } from '../../common/dto/list-query';
import { buildPaginatedResponse, PaginationQueryDto } from '../../common/dto/pagination.dto';
import { applicablePrice, AppliedPrice, CUSTOMER_LEVEL, levelInEffect, PercentOnBase, percentPrice, PRICE_DECIMALS, priceInr, priceLabel, priceNumber } from '../../common/utils/customer-price.util';
import { parseCsv, toCsv } from '../../common/utils/csv.util';
import { businessToday, fromDbDate, isRealDate, toDbDate } from '../../common/utils/date.util';
import { countOf, plural } from '../../common/utils/plural.util';
import { uuidv7 } from '../../common/utils/uuidv7.util';
import { activeRules, bring, ItemBook, itemBook, PRICE_CHUNK, requestPrices, toPriceRow, toRule } from './customer-price-work';
import {
  CustomerProductsQueryDto,
  ListCustomerPricesQueryDto,
  PriceHistoryQueryDto,
  PriceImportDto,
  RemoveCustomerPriceDto,
  SaveCustomerPricesDto,
  SavePriceRowDto,
  SetCustomerPriceDto,
} from './dto/customer-price.dto';

/** The items of one page of a search among a customer's own prices: a search that finds more says so. */
const MAX_SEARCHED = 1_000;
const MAX_SEARCH_WORDS = 6;
const EXPORT_BATCH = 1_000;
const WRITE_CHUNK = 500;
const FILE_TIMEOUT_MS = 60_000;
const PRODUCT_SORT = 'name';

/** price_state is told by an export and not read by an import. */
export const PRICE_CSV_COLUMNS = ['sku', 'item', 'kind', 'price', 'percent', 'base_level', 'effective_from', 'effective_to', 'price_state'] as const;

/** CURRENT; UPDATING while a refresh covers the price or it is behind its base; STOPPED when that refresh is parked. Never stored. */
export type PriceState = 'CURRENT' | 'UPDATING' | 'STOPPED';
/** The unfinished refreshes that cover a page of a customer's items. */
interface OpenRefreshes {
  everything: PriceState;
  items: Map<string, PriceState>;
}
const NO_REFRESHES: OpenRefreshes = { everything: 'CURRENT', items: new Map() };
const worse = (a: PriceState, b: PriceState): PriceState => (a === 'STOPPED' || b === 'STOPPED' ? 'STOPPED' : a === 'UPDATING' || b === 'UPDATING' ? 'UPDATING' : 'CURRENT');

/** A refresh as the screens show it. */
export const refreshView = (r: PriceRefresh) => ({
  id: r.id,
  kind: r.kind,
  companyId: r.companyId,
  key: r.key,
  cause: r.cause,
  why: r.why,
  state: r.state,
  errorCode: r.errorCode,
  done: r.done,
  total: r.total,
  changed: r.changed,
  requestedBy: r.requestedBy,
  requestedAt: r.requestedAt.toISOString(),
  startedAt: r.startedAt.toISOString(),
  finishedAt: r.finishedAt?.toISOString() ?? null,
});

/** What a person sets for one item: a price, a percentage, or nothing of its own any more. `to` undefined: the last day the row has. */
type Wanted = { remove: true } | ({ remove: false; from: string; to: string | null | undefined } & ({ kind: 'FIXED'; price: Prisma.Decimal } | ({ kind: 'PERCENT' } & PercentOnBase)));

interface Change {
  itemId: string;
  /** The version read: undefined, not asked; null, none of the customer's own. */
  version?: number | null;
  wanted: Wanted;
}

/** What a customer's prices are worked out with: its level, its rules and the items' book. */
interface Basis {
  customer: Customer;
  level: string;
  rules: RuleRow[];
  levels: Map<string, PriceLevelRow>;
  book: ItemBook;
}

export interface FileRow {
  line: number;
  ok: boolean;
  error: string | null;
  sku: string;
  item: string;
  action: 'SET' | 'REMOVE' | 'UNCHANGED' | null;
  from: string | null;
  to: string | null;
  /** The row as it is, and as the file makes it: what it is and its days. */
  before: FileRowKind | null;
  after: FileRowKind | null;
}
interface FileRowKind {
  kind: CustomerPriceKind;
  effectiveFrom: string;
  effectiveTo: string | null;
}

/** A decimal in a file: as many places as it has, 2 at least. */
const csvDecimals = (value: Prisma.Decimal.Value) => {
  const d = new Prisma.Decimal(value);
  return d.toFixed(Math.max(2, d.decimalPlaces()));
};

const isOwn = (p: CustomerPrice | null | undefined): p is CustomerPrice => !!p && p.kind !== 'RULE';
const lastDay = (p: Pick<CustomerPrice, 'effectiveTo'>) => (p.effectiveTo ? fromDbDate(p.effectiveTo) : null);
/** The last day of what is wanted: left out, the one the row has while that is still to come. */
const endOf = (wanted: Exclude<Wanted, { remove: true }>, own: CustomerPrice | null): string | null => {
  if (wanted.to !== undefined) return wanted.to;
  const kept = own && lastDay(own);
  return kept && kept >= wanted.from ? kept : null;
};
/** A price dated ahead would take the place of the one in force today: there is one row a customer and item. */
const hidesToday = (wanted: Exclude<Wanted, { remove: true }>, own: CustomerPrice | null, today: string) =>
  wanted.from > today && own !== null && fromDbDate(own.effectiveFrom) <= today && (own.effectiveTo === null || lastDay(own)! >= today);

/**
 * A customer's prices (P6e). A person's own are FIXED, a price typed for an item, the first case, and PERCENT, a percentage on a base
 * level set for an item; RULE rows are the price jobs' (customer-price-jobs.service.ts). The saved unitPrice is the final price. A
 * FIXED price wins over everything and no job touches it. Prices are set one at a time, many at once (all or nothing, each row with
 * the version it was read with) or by a file; each change has its history line and is announced. Items and list prices are read from
 * inventory's contract views before any write, so its outage is a clean 503 with nothing saved.
 */
@Injectable()
export class CustomerPricesService {
  private readonly logger = new Logger(CustomerPricesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryReaderService,
    private readonly staff: StaffReaderService,
  ) {}

  // ------------------------------------------------------------------ Reading

  /** The customer's own prices (FIXED and PERCENT), newest change first, or by item. */
  async list(companyId: string, customerId: string, query: ListCustomerPricesQueryDto) {
    const customer = await this.findCustomer(companyId, customerId);
    const where: Prisma.CustomerPriceWhereInput = { companyId, customerId, kind: { in: ['FIXED', 'PERCENT'] } };
    if (query.itemId) where.itemId = query.itemId;

    const sortBy = query.sortBy ?? 'updatedAt';
    const sortOrder = query.sortOrder ?? 'desc';
    let page: { rows: CustomerPrice[]; pagination: unknown; nextCursor: string | null };
    if (sortBy === 'itemId' || query.itemId) {
      // One price an item, the unique key; one item is one row
      if (sortBy === 'itemId') assertCursorValue(query, sortBy, sortOrder, 'text');
      page = await boundedList(
        query,
        { sortBy, sortOrder, date: sortBy === 'updatedAt' },
        where,
        (args) => this.prisma.customerPrice.findMany(args),
        (args) => this.prisma.customerPrice.count(args),
      );
    } else {
      // customer_prices_own_list_idx: the condition is written out, as the planner needs
      page = await rawPage(
        this.prisma,
        query,
        {
          from: Prisma.sql`customer_prices p`,
          where: Prisma.sql`p."companyId" = ${companyId} AND p."customerId" = ${customerId} AND p.kind <> 'RULE'`,
          sortBy: 'updatedAt',
          column: Prisma.sql`p."updatedAt"`,
          type: 'instant',
          id: Prisma.sql`p.id`,
          sortOrder,
        },
        (ids) => this.byIds(ids),
      );
    }
    const basis = await this.basis(customer, page.rows.map((r) => r.itemId));
    const open = await this.openRefreshes(companyId, customerId, page.rows.map((r) => r.itemId));
    const items = page.rows.map((r) => this.productView(basis, r.itemId, r, open));
    await this.askForBehind(companyId, customerId, items, open);
    return {
      items,
      pagination: page.pagination,
      nextCursor: page.nextCursor,
      refresh: await this.refreshOf(companyId, customerId),
    };
  }

  /**
   * The products with what the customer pays: its own price, else the price that applies and where it comes from (a wider rule, the
   * level, a fallback). By name, by cursor; every word of the search is in the name or the SKU. `ownOnly`: only its own prices.
   */
  async products(companyId: string, customerId: string, query: CustomerProductsQueryDto) {
    const customer = await this.findCustomer(companyId, customerId);
    const words = (query.search ?? '').split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_WORDS).map(escapeLike);
    const after = query.cursor ? decodeCursor(query.cursor, PRODUCT_SORT, 'asc') : null;
    if (after && typeof after.value !== 'string') throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
    let position = after ? { name: String(after.value), id: after.id } : null;

    let items: CatalogItem[] = [];
    let searchCapped = false;
    if (!query.ownOnly) {
      items = await this.inventory.productPage(words, position, query.limit + 1);
    } else {
      // The own prices are this book's and the names inventory's: the items that match are matched with the rows a thousand at a time
      const found: CatalogItem[] = [];
      for (let read = 0; found.length <= query.limit; read += MAX_SEARCHED) {
        if (read >= MAX_SEARCHED * 5) {
          searchCapped = true;
          break;
        }
        const run = await this.inventory.productPage(words, position, MAX_SEARCHED);
        const own = run.length ? await this.prisma.customerPrice.findMany({ where: { companyId, customerId, itemId: { in: run.map((i) => i.id) }, kind: { in: ['FIXED', 'PERCENT'] } }, select: { itemId: true }, orderBy: { itemId: 'asc' }, take: run.length }) : [];
        const ids = new Set(own.map((o) => o.itemId));
        found.push(...run.filter((i) => ids.has(i.id)));
        const last = run[run.length - 1];
        if (run.length < MAX_SEARCHED || !last) break;
        position = { name: last.name, id: last.id };
      }
      items = found;
    }
    const shown = items.slice(0, query.limit);
    const last = shown[shown.length - 1];
    const basis = await this.basis(customer, shown.map((i) => i.id));
    const rows = shown.length
      ? await this.prisma.customerPrice.findMany({ where: { companyId, customerId, itemId: { in: shown.map((i) => i.id) } }, orderBy: { itemId: 'asc' }, take: shown.length })
      : [];
    const rowOf = new Map(rows.map((r) => [r.itemId, r]));
    const open = await this.openRefreshes(companyId, customerId, shown.map((i) => i.id));
    // A capped search goes on from where it stopped reading, though it found less than a page
    const views = shown.map((i) => this.productView(basis, i.id, rowOf.get(i.id) ?? null, open));
    await this.askForBehind(companyId, customerId, views, open);
    const more = items.length > query.limit && last ? { value: last.name, id: last.id } : searchCapped && position ? { value: position.name, id: position.id } : null;
    return {
      customer: { id: customer.id, name: customer.name, priceLevelCode: customer.priceLevelCode, level: basis.level, levelName: basis.levels.get(basis.level)?.name ?? basis.level },
      items: views,
      pagination: { limit: query.limit, totalItems: null as number | null },
      nextCursor: more ? encodeCursor(more, PRODUCT_SORT, 'asc') : null,
      searchCapped,
      refresh: await this.refreshOf(companyId, customerId),
    };
  }

  /** Who set what, when, from and to: newest first, of every item or of one, in the days asked for. */
  async history(companyId: string, customerId: string, query: PriceHistoryQueryDto) {
    const changedAt = dateRange(query.from, query.to);
    await this.findCustomer(companyId, customerId);
    const { rows, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'changedAt', sortOrder: 'desc', date: true },
      { companyId, customerId, ...(query.itemId ? { itemId: query.itemId } : {}), ...(changedAt ? { changedAt } : {}) } as Prisma.CustomerPriceChangeWhereInput,
      (args) => this.prisma.customerPriceChange.findMany(args),
      (args) => this.prisma.customerPriceChange.count(args),
    );
    const [items, names] = await Promise.all([this.inventory.findCatalogItems([...new Set(rows.map((r) => r.itemId))]), this.staff.namesOf(rows.map((r) => r.changedBy))]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        itemId: r.itemId,
        sku: items.get(r.itemId)?.sku ?? null,
        itemName: items.get(r.itemId)?.name ?? null,
        oldPrice: r.oldPrice === null ? null : priceNumber(r.oldPrice),
        newPrice: r.newPrice === null ? null : priceNumber(r.newPrice),
        oldKind: r.oldKind,
        newKind: r.newKind,
        detail: r.detail,
        effectiveFrom: fromDbDate(r.effectiveFrom),
        reason: r.reason,
        source: r.source,
        by: r.changedBy,
        byName: names.get(r.changedBy) ?? r.changedBy,
        at: r.changedAt.toISOString(),
      })),
      pagination,
      nextCursor,
    };
  }

  // ------------------------------------------------------------------ Setting

  async set(user: RequestUser, companyId: string, customerId: string, itemId: string, dto: SetCustomerPriceDto) {
    const saved = await this.save(user, companyId, customerId, { reason: dto.reason, rows: [{ ...dto, itemId, action: 'SET' }] });
    return saved.items[0];
  }

  async remove(user: RequestUser, companyId: string, customerId: string, itemId: string, dto: RemoveCustomerPriceDto) {
    const customer = await this.findCustomer(companyId, customerId);
    this.assertActive(customer);
    // An inventory outage must not stop a price being removed: the price jobs put the rule's price in its place later
    const basis = (await this.basis(customer, [itemId]).catch(() => null)) ?? (await this.basisWithout(customer));
    await this.prisma.$transaction(async (tx) => {
      const { changed } = await this.apply(tx, user, basis, [{ itemId, wanted: { remove: true } }], dto.reason, 'MANUAL');
      if (!changed) throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_PRICE_NOT_FOUND, message: `${customer.name} has no price of its own for item ${itemId}` });
    });
    await this.settle(companyId, customerId, [itemId], user);
    return { customerId, itemId, removed: true };
  }

  /** When inventory cannot be read: enough to take a price off. */
  private async basisWithout(customer: Customer): Promise<Basis> {
    const levels = new Map<string, PriceLevelRow>();
    return { customer, level: levelInEffect(customer.priceLevelCode, customer.channel), rules: [], levels, book: { levels, items: new Map(), prices: new Map(), survivors: new Map(), day: businessToday() } };
  }

  /** Several rows at once (at most 100), all or nothing: 409 PRICES_CHANGED names the rows somebody changed since they were read. */
  async save(user: RequestUser, companyId: string, customerId: string, dto: SaveCustomerPricesDto) {
    const customer = await this.findCustomer(companyId, customerId);
    this.assertActive(customer);
    const itemIds = dto.rows.map((r) => r.itemId);
    if (new Set(itemIds).size !== itemIds.length) throw new BadRequestException({ error: ERROR_CODES.INVALID_ROWS, message: 'An item is in the list twice.' });
    const basis = await this.basis(customer, itemIds);
    const unknown = dto.rows.filter((r) => r.action !== 'REMOVE' && !basis.book.items.has(r.itemId)).map((r) => r.itemId);
    if (unknown.length) throw new NotFoundException({ error: ERROR_CODES.ITEM_NOT_FOUND, message: `Item ${unknown.join(', ')} does not exist`, details: { itemIds: unknown } });
    const changes = dto.rows.map((r): Change => ({ itemId: r.itemId, version: r.version, wanted: this.wantedOf(r, basis) }));
    const { changed, unsettled } = await this.prisma.$transaction((tx) => this.apply(tx, user, basis, changes, dto.reason, 'MANUAL'), { timeout: 15_000 });
    await this.settle(companyId, customerId, unsettled, user);
    const rows = await this.prisma.customerPrice.findMany({ where: { companyId, customerId, itemId: { in: itemIds } }, orderBy: { itemId: 'asc' }, take: itemIds.length });
    const rowOf = new Map(rows.map((r) => [r.itemId, r]));
    const open = await this.openRefreshes(companyId, customerId, itemIds);
    return { changed, items: itemIds.map((id) => this.productView(basis, id, rowOf.get(id) ?? null, open)) };
  }

  /**
   * After a save: its percentages, and the rules' prices in the place of what was taken off, brought to what is in force now (a base may
   * have moved between the reading and the commit). When that fails the customer's prices are asked for.
   */
  private async settle(companyId: string, customerId: string, itemIds: string[], user: RequestUser) {
    try {
      for (let i = 0; i < itemIds.length; i += PRICE_CHUNK) {
        const pairs = itemIds.slice(i, i + PRICE_CHUNK).map((itemId) => ({ customerId, itemId }));
        await this.prisma.$transaction((tx) => bring(tx, this.inventory, companyId, pairs, { why: 'base price changed', by: user.id }), { timeout: 15_000 });
      }
    } catch (err: any) {
      this.logger.warn(`Saved prices of customer ${customerId} left to the price jobs: ${err?.code ?? err?.name}`);
      await this.ask(companyId, customerId, 'a price was saved', user.id);
    }
  }

  /** A price found behind what it should be, with no refresh at work that covers it: the customer's are asked for. */
  private async askForBehind(companyId: string, customerId: string, items: { itemId: string; priceState: PriceState }[], open: OpenRefreshes) {
    if (open.everything !== 'CURRENT' || !items.some((i) => i.priceState === 'UPDATING' && !open.items.has(i.itemId))) return;
    await this.ask(companyId, customerId, 'a price was found behind', 'system');
  }

  private async ask(companyId: string, customerId: string, why: string, by: string) {
    await requestPrices(this.prisma, 'CUSTOMER', companyId, [customerId], 'PERCENT', why, by).catch((err) => this.logger.warn(`Prices of customer ${customerId} not asked for: ${err?.code ?? err?.name}`));
  }

  /** A row of a save, checked: what it asks for. */
  private wantedOf(r: SavePriceRowDto, basis: Basis): Wanted {
    if (r.action === 'REMOVE') return { remove: true };
    const name = basis.book.items.get(r.itemId)?.name ?? r.itemId;
    const bad = (message: string) => new BadRequestException({ error: ERROR_CODES.INVALID_PRICE, message: `${name}: ${message}`, details: { itemId: r.itemId } });
    const from = r.effectiveFrom ?? businessToday();
    const to = r.effectiveTo;
    if (to && to < from) throw new BadRequestException({ error: ERROR_CODES.INVALID_DATE_RANGE, message: `${name}: the last day is before the first.`, details: { itemId: r.itemId } });
    if ((r.kind ?? 'FIXED') === 'FIXED') {
      if (r.price === undefined) throw bad('type the price.');
      return { remove: false, kind: 'FIXED', price: new Prisma.Decimal(r.price), from, to };
    }
    if (r.percent === undefined || !r.baseLevelCode) throw bad('a percentage needs its base level and percent.');
    this.assertBase(basis.levels, r.baseLevelCode);
    const wanted = { remove: false as const, kind: 'PERCENT' as const, from, to, baseLevelCode: r.baseLevelCode, percent: new Prisma.Decimal(r.percent) };
    const { price } = this.priceOf(basis, r.itemId, wanted);
    if (!price) {
      throw new ConflictException({ error: ERROR_CODES.BASE_HAS_NO_PRICE, message: `${name} has no ${this.levelName(basis, r.baseLevelCode)} price to work it out from: type the price instead.`, details: { itemId: r.itemId } });
    }
    if (price.gt(MAX_UNIT_PRICE)) throw bad(`the percentage gives ${priceInr(price)}, more than a line's rate may be (${priceInr(new Prisma.Decimal(MAX_UNIT_PRICE))}).`);
    return wanted;
  }

  /** The base of a percentage: an active level of the book, or the customer's own. */
  assertBase(levels: ReadonlyMap<string, PriceLevelRow>, code: string) {
    if (code === CUSTOMER_LEVEL) return;
    const level = levels.get(code);
    if (!level) throw new NotFoundException({ error: ERROR_CODES.PRICE_LEVEL_NOT_FOUND, message: `There is no price level ${code} in this book.`, details: { level: code } });
    if (!level.active) throw new ConflictException({ error: ERROR_CODES.LEVEL_INACTIVE, message: `The price level ${level.name} is inactive: choose another.`, details: { level: code } });
  }

  /** The final price of what is wanted, and its base. */
  private priceOf(basis: Basis, itemId: string, wanted: Exclude<Wanted, { remove: true }>): { price: Prisma.Decimal | null; base: Prisma.Decimal | null } {
    if (wanted.kind === 'FIXED') return { price: wanted.price, base: null };
    const item = basis.book.items.get(itemId);
    const found = item ? percentPrice({ mrp: item.mrp, levelPrices: basis.book.prices.get(itemId) ?? {} }, wanted, basis.level, basis.levels) : null;
    return { price: found?.price ?? null, base: found?.basePrice ?? null };
  }

  /**
   * The changes of one customer, in the caller's transaction, under the customer's row lock (so each history line's old price is the
   * true one), set by set. `unsettled`: the items whose rows are to be brought to what is in force once this is committed (settle).
   */
  private async apply(tx: Prisma.TransactionClient, user: RequestUser, basis: Basis, changes: Change[], reason: string, source: 'MANUAL' | 'IMPORT') {
    const { customer } = basis;
    const companyId = customer.companyId;
    await this.lockCustomer(tx, customer);
    const rows = await inChunks(changes.map((c) => c.itemId), (some) => tx.customerPrice.findMany({ where: { companyId, customerId: customer.id, itemId: { in: some } }, orderBy: { itemId: 'asc' }, take: some.length }));
    const rowOf = new Map(rows.map((r) => [r.itemId, r]));

    const stale = changes.filter((c) => c.version !== undefined && (c.version ?? null) !== (isOwn(rowOf.get(c.itemId)) ? rowOf.get(c.itemId)!.version : null));
    if (stale.length) {
      const named = stale.map((c) => {
        const row = rowOf.get(c.itemId);
        return { itemId: c.itemId, item: basis.book.items.get(c.itemId)?.name ?? c.itemId, version: isOwn(row) ? row.version : null, kind: isOwn(row) ? row.kind : null, unitPrice: isOwn(row) && row.unitPrice ? priceNumber(row.unitPrice) : null };
      });
      throw new ConflictException({
        error: ERROR_CODES.PRICES_CHANGED,
        message: `${countOf(stale.length, 'price')} ${plural(stale.length, 'was', 'were')} changed since you opened the page: ${named.slice(0, 5).map((n) => n.item).join(', ')}${named.length > 5 ? ' and more' : ''}. Nothing was saved.`,
        details: { rows: named },
      });
    }

    const day = businessToday();
    const ahead = changes.filter((c) => !c.wanted.remove && hidesToday(c.wanted, isOwn(rowOf.get(c.itemId)) ? rowOf.get(c.itemId)! : null, day));
    if (ahead.length) {
      const names = ahead.map((c) => basis.book.items.get(c.itemId)?.name ?? c.itemId);
      throw new ConflictException({
        error: ERROR_CODES.FUTURE_PRICE,
        message: `${names.slice(0, 5).join(', ')}${names.length > 5 ? ' and more' : ''}: ${this.futureWords(customer)}`,
        details: { itemIds: ahead.map((c) => c.itemId) },
      });
    }
    // A row starts at a version no earlier row of the item had: each change of it left a history line, so one more than those is free
    const fresh = changes.filter((c) => !c.wanted.remove && !isOwn(rowOf.get(c.itemId))).map((c) => c.itemId);
    const lines = new Map(
      (
        await inChunks(fresh, (some) => tx.$queryRaw<{ itemId: string; n: number }[]>`
          SELECT "itemId", COUNT(*)::int AS n FROM customer_price_changes WHERE "companyId" = ${companyId} AND "customerId" = ${customer.id} AND "itemId" = ANY(${some}::text[]) GROUP BY "itemId"`)
      ).map((r) => [r.itemId, Number(r.n)]),
    );

    const sets: Record<string, string | number | null>[] = [];
    const removed: CustomerPrice[] = [];
    const history: Prisma.CustomerPriceChangeCreateManyInput[] = [];
    const today = toDbDate(day);
    for (const { itemId, wanted } of changes) {
      const row = rowOf.get(itemId) ?? null;
      const own = isOwn(row) ? row : null;
      const line = (newPrice: Prisma.Decimal | null, newKind: CustomerPriceKind | null, detail: string | null, from: Date) =>
        history.push({ id: uuidv7(), companyId, customerId: customer.id, customerName: customer.name, itemId, oldPrice: own?.unitPrice ?? null, newPrice, oldKind: own?.kind ?? null, newKind, detail, effectiveFrom: from, reason, source, changedBy: user.id });
      if (wanted.remove) {
        if (!own) continue;
        removed.push(own);
        line(null, null, own.kind === 'PERCENT' ? `${this.percentWords(basis, own)} removed` : null, today);
        continue;
      }
      const { price, base } = this.priceOf(basis, itemId, wanted);
      const on = wanted.kind === 'PERCENT' ? wanted : null;
      if (own && this.unchanged(own, wanted)) continue;
      sets.push({
        id: row?.id ?? uuidv7(),
        itemId,
        kind: wanted.kind,
        unitPrice: price?.toFixed(PRICE_DECIMALS) ?? null,
        basePrice: base?.toFixed(PRICE_DECIMALS) ?? null,
        baseLevelCode: on?.baseLevelCode ?? null,
        percent: on?.percent.toFixed(4) ?? null,
        effectiveFrom: wanted.from,
        effectiveTo: endOf(wanted, own),
        version: own ? own.version + 1 : (lines.get(itemId) ?? 0) + 1,
      });
      const words = (kind: string, percent: string | null) => (kind === 'PERCENT' ? percent : 'typed');
      const before = own ? words(own.kind, this.percentWords(basis, own)) : null;
      const after = words(wanted.kind, on ? priceLabel(basis.levels, this.baseOf(basis, on.baseLevelCode), this.baseOf(basis, on.baseLevelCode), on.percent) : null);
      line(price, wanted.kind, wanted.kind === 'PERCENT' || own?.kind === 'PERCENT' ? `${before ? `${before} → ` : ''}${after}` : null, toDbDate(wanted.from));
    }

    for (let i = 0; i < sets.length; i += WRITE_CHUNK) {
      await tx.$executeRaw`
        INSERT INTO customer_prices (id, "companyId", "customerId", "itemId", kind, "unitPrice", "basePrice", "baseLevelCode", percent, "ruleId",
                                     "effectiveFrom", "effectiveTo", version, source, "calculatedAt", "updatedById", "updatedAt")
        SELECT v.id, ${companyId}, ${customer.id}, v."itemId", v.kind::"CustomerPriceKind", v."unitPrice", v."basePrice", v."baseLevelCode", v.percent, NULL,
               v."effectiveFrom", v."effectiveTo", v.version, ${source}::"CustomerPriceSource", now(), ${user.id}, now()
          FROM jsonb_to_recordset(${JSON.stringify(sets.slice(i, i + WRITE_CHUNK))}::jsonb)
            AS v(id text, "itemId" text, kind text, "unitPrice" numeric, "basePrice" numeric, "baseLevelCode" text, percent numeric, "effectiveFrom" date, "effectiveTo" date, version int)
         ORDER BY v."itemId"
        ON CONFLICT ("companyId", "customerId", "itemId") DO UPDATE
          SET kind = EXCLUDED.kind, "unitPrice" = EXCLUDED."unitPrice", "basePrice" = EXCLUDED."basePrice", "baseLevelCode" = EXCLUDED."baseLevelCode",
              percent = EXCLUDED.percent, "ruleId" = NULL, "effectiveFrom" = EXCLUDED."effectiveFrom", "effectiveTo" = EXCLUDED."effectiveTo",
              source = EXCLUDED.source, "sampleCount" = NULL, "lastDate" = NULL, "levelLabel" = NULL, "calculatedAt" = now(), "updatedById" = EXCLUDED."updatedById",
              "updatedAt" = now(), version = EXCLUDED.version`;
    }
    for (let i = 0; i < removed.length; i += WRITE_CHUNK) {
      const some = removed.slice(i, i + WRITE_CHUNK);
      await tx.$executeRaw`DELETE FROM customer_prices WHERE id = ANY(${some.map((r) => r.id)}::text[])`;
    }
    for (let i = 0; i < history.length; i += WRITE_CHUNK) {
      const some = history.slice(i, i + WRITE_CHUNK);
      await tx.customerPriceChange.createMany({ data: some });
      await this.announceChanged(tx, some, basis);
    }
    if (source === 'MANUAL' && history.length) {
      await tx.customerAuditLog.createMany({
        data: history.map((h) => ({
          companyId,
          action: h.newKind ? CUSTOMER_AUDIT_ACTIONS.CUSTOMER_PRICE_SET : CUSTOMER_AUDIT_ACTIONS.CUSTOMER_PRICE_REMOVED,
          customerId: customer.id,
          detail: `${customer.name} · ${basis.book.items.get(h.itemId)?.name ?? h.itemId}: ${h.oldPrice ? priceInr(h.oldPrice as Prisma.Decimal) : 'no price of its own'} → ${h.newPrice ? priceInr(h.newPrice as Prisma.Decimal) : 'removed'}${h.detail ? ` (${h.detail})` : ''}: ${reason}`,
          reason,
          actorId: user.id,
          actorRole: user.roleCode ?? 'UNKNOWN',
        })),
      });
    }
    const unsettled = [...sets.filter((s) => s.kind === 'PERCENT').map((s) => s.itemId as string), ...removed.map((r) => r.itemId)];
    return { changed: history.length, set: sets.length, removed: removed.length, unsettled };
  }

  private futureWords = (customer: Pick<Customer, 'name'>) =>
    `${customer.name} has a price of its own in force, and one dated ahead would take its place from today. Set the new price on the day it starts, or remove the present one first.`;

  private unchanged(own: CustomerPrice, wanted: Exclude<Wanted, { remove: true }>): boolean {
    if (own.kind !== wanted.kind || fromDbDate(own.effectiveFrom) > wanted.from || lastDay(own) !== endOf(wanted, own)) return false;
    // One still to come keeps its day unless it is the same day again
    if (wanted.from > businessToday() && fromDbDate(own.effectiveFrom) !== wanted.from) return false;
    if (wanted.kind === 'FIXED') return !!own.unitPrice?.equals(wanted.price);
    return own.baseLevelCode === wanted.baseLevelCode && !!own.percent?.equals(wanted.percent);
  }

  // ------------------------------------------------------------------ The file

  /** The customer's own prices by item, as a CSV to edit and import again. */
  async exportCsv(companyId: string, customerId: string) {
    const customer = await this.findCustomer(companyId, customerId);
    const lines: string[][] = [];
    for (let after = ''; ; ) {
      // customer_prices_own_idx
      const batch = await this.prisma.$queryRaw<CustomerPrice[]>`
        SELECT * FROM customer_prices p WHERE p."companyId" = ${companyId} AND p."customerId" = ${customerId} AND p.kind <> 'RULE' AND p."itemId" > ${after} ORDER BY p."itemId" LIMIT ${EXPORT_BATCH}`;
      const ids = batch.map((r) => r.itemId);
      const basis = await this.basis(customer, ids);
      const open = await this.openRefreshes(companyId, customerId, ids);
      for (const r of batch) {
        const item = basis.book.items.get(r.itemId);
        const view = this.productView(basis, r.itemId, r, open);
        // A percentage behind its base is written with the price in force, and says so
        const price = r.kind === 'PERCENT' && view.source === 'CUSTOMER_RULE' ? view.price : r.unitPrice === null ? null : priceNumber(new Prisma.Decimal(r.unitPrice));
        lines.push([
          item?.sku ?? '',
          item?.name ?? r.itemId,
          r.kind,
          price === null ? '' : csvDecimals(price),
          r.percent ? csvDecimals(r.percent) : '',
          r.baseLevelCode ?? '',
          fromDbDate(r.effectiveFrom),
          r.effectiveTo ? fromDbDate(r.effectiveTo) : '',
          view.priceState,
        ]);
      }
      if (batch.length < EXPORT_BATCH || lines.length > MAX_PRICE_FILE_ROWS) break;
      after = batch[batch.length - 1].itemId;
    }
    if (lines.length > MAX_PRICE_FILE_ROWS) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.RANGE_TOO_LARGE, message: `${customer.name} has more than ${MAX_PRICE_FILE_ROWS} prices of its own, which is more than one file holds.` });
    }
    lines.sort((a, b) => (a[1] < b[1] ? -1 : 1));
    return { fileName: `prices_${companyId}_${customer.code.replace(/[^A-Za-z0-9_-]/g, '-')}.csv`, csv: toCsv([...PRICE_CSV_COLUMNS], lines) };
  }

  /** Every row checked; nothing is saved. Refused rows first. */
  async previewImport(companyId: string, customerId: string, dto: Pick<PriceImportDto, 'csv' | 'removeBlank'>, query: PaginationQueryDto) {
    const customer = await this.findCustomer(companyId, customerId);
    const file = await this.readFile(customer, dto.csv, dto.removeBlank ?? false);
    const ordered = [...file.rows].sort((a, b) => Number(a.ok) - Number(b.ok) || a.line - b.line);
    return {
      valid: file.rows.length - file.invalid,
      invalid: file.invalid,
      set: file.rows.filter((r) => r.action === 'SET').length,
      removed: file.rows.filter((r) => r.action === 'REMOVE').length,
      unchanged: file.rows.filter((r) => r.action === 'UNCHANGED').length,
      ...buildPaginatedResponse(ordered.slice(query.skip, query.skip + query.limit), ordered.length, query.page, query.limit),
    };
  }

  /** Applies a file with no refused rows, all or nothing: a history line a price, one line on the trail. */
  async importCsv(user: RequestUser, companyId: string, customerId: string, dto: PriceImportDto) {
    const customer = await this.findCustomer(companyId, customerId);
    this.assertActive(customer);
    const file = await this.readFile(customer, dto.csv, dto.removeBlank ?? false);
    if (file.invalid) {
      const first = file.rows.find((r) => !r.ok)!;
      throw new BadRequestException({
        error: ERROR_CODES.ROWS_REFUSED,
        message: `${countOf(file.invalid, 'row')} ${plural(file.invalid, 'is', 'are')} refused (first: line ${first.line}, ${first.error}). Fix the file and upload it again.`,
      });
    }
    if (!file.changes.length) throw new BadRequestException({ error: ERROR_CODES.NO_CHANGES, message: 'The file changes no price.' });
    const { unsettled, ...result } = await this.prisma.$transaction(
      async (tx) => {
        const done = await this.apply(tx, user, file.basis, file.changes, dto.reason, 'IMPORT');
        await tx.customerAuditLog.create({
          data: {
            companyId,
            action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_PRICES_IMPORTED,
            customerId,
            detail: `${customer.name} (${customer.code}): price CSV: ${countOf(done.set, 'price')} set, ${countOf(done.removed, 'price')} removed: ${dto.reason}`,
            reason: dto.reason,
            actorId: user.id,
            actorRole: user.roleCode ?? 'UNKNOWN',
          },
        });
        return done;
      },
      { timeout: FILE_TIMEOUT_MS, maxWait: 10_000 },
    );
    await this.settle(companyId, customerId, unsettled, user);
    return result;
  }

  private async readFile(customer: Customer, text: string, removeBlank: boolean) {
    const grid = parseCsv(text);
    if (!grid.length) throw new BadRequestException({ error: ERROR_CODES.EMPTY_FILE, message: 'The file is empty: download the prices, edit the file and upload it again.' });
    const header = grid[0].map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
    const unknown = header.filter((h) => !(PRICE_CSV_COLUMNS as readonly string[]).includes(h));
    if (!header.includes('sku') || !(header.includes('price') || header.includes('percent')) || unknown.length) {
      throw new BadRequestException({ error: ERROR_CODES.BAD_HEADER, message: `The first row must name the columns, sku and price at least: ${PRICE_CSV_COLUMNS.join(', ')}.${unknown.length ? ` Not known: ${unknown.join(', ')}.` : ''}` });
    }
    if (grid.length - 1 > MAX_PRICE_FILE_ROWS) {
      throw new BadRequestException({ error: ERROR_CODES.TOO_MANY_ROWS, message: `The file has ${grid.length - 1} rows: at most ${MAX_PRICE_FILE_ROWS} can be read at once.` });
    }
    const col = (r: string[], name: (typeof PRICE_CSV_COLUMNS)[number]) => (header.indexOf(name) >= 0 ? (r[header.indexOf(name)] ?? '').trim() : '');
    const skus = [...new Set(grid.slice(1).map((r) => col(r, 'sku').toUpperCase()).filter(Boolean))];
    const items = await inChunks(skus, (some) => this.inventory.itemsBySku(some));
    const bySku = new Map(items.map((i) => [i.sku.toUpperCase(), i]));
    const basis = await this.basis(customer, items.map((i) => i.id));
    const rows = await inChunks(items.map((i) => i.id), (some) =>
      this.prisma.customerPrice.findMany({ where: { companyId: customer.companyId, customerId: customer.id, itemId: { in: some }, kind: { in: ['FIXED', 'PERCENT'] } }, orderBy: { itemId: 'asc' }, take: some.length }),
    );
    const ownOf = new Map(rows.map((r) => [r.itemId, r]));

    const out: { rows: FileRow[]; changes: Change[]; invalid: number; basis: Basis } = { rows: [], changes: [], invalid: 0, basis };
    const seen = new Set<string>();
    const today = businessToday();
    grid.slice(1).forEach((r, i) => {
      const line = i + 2;
      const sku = col(r, 'sku');
      const item = bySku.get(sku.toUpperCase());
      const own = item ? (ownOf.get(item.id) ?? null) : null;
      const base = { line, sku, item: item?.name ?? col(r, 'item') };
      const shown = own ? this.priceWords(basis, own) : null;
      const before: FileRowKind | null = own ? { kind: own.kind, effectiveFrom: fromDbDate(own.effectiveFrom), effectiveTo: lastDay(own) } : null;
      const fail = (error: string) => {
        out.invalid += 1;
        out.rows.push({ ...base, ok: false, error, action: null, from: shown, to: null, before, after: null });
      };
      const asItIs = () => out.rows.push({ ...base, ok: true, error: null, action: 'UNCHANGED', from: shown, to: shown, before, after: before });
      if (!sku) return fail('No SKU: every row names its product by SKU');
      if (!item) return fail(`Unknown SKU "${sku}"`);
      if (seen.has(item.id)) return fail(`${item.name} is listed twice`);
      seen.add(item.id);
      const kind = (col(r, 'kind') || 'FIXED').toUpperCase();
      if (kind !== 'FIXED' && kind !== 'PERCENT') return fail(`kind: "${col(r, 'kind')}" is not FIXED or PERCENT`);
      const value = kind === 'FIXED' ? col(r, 'price').replace(/[₹,\s]/g, '') : col(r, 'percent').replace(/[,%\s]/g, '');
      if (kind === 'FIXED' && col(r, 'percent')) return fail('percent: a FIXED row has a price. Write PERCENT in kind for a percentage');
      if (!value) {
        if (kind === 'PERCENT' && col(r, 'price')) return fail('price: a PERCENT row has a percent. Write FIXED in kind to type the price');
        // A blank leaves the price as it is, unless the import says to take it off
        if (!removeBlank || !own) return asItIs();
        out.changes.push({ itemId: item.id, wanted: { remove: true } });
        out.rows.push({ ...base, ok: true, error: null, action: 'REMOVE', from: shown, to: null, before, after: null });
        return;
      }
      const from = col(r, 'effective_from') || (own ? fromDbDate(own.effectiveFrom) : today);
      // A file without the column keeps the row's last day; a blank cell takes it off
      const to = header.includes('effective_to') ? col(r, 'effective_to') || null : undefined;
      if (!isRealDate(from)) return fail(`effective_from: "${from}" (use YYYY-MM-DD)`);
      if (to && !isRealDate(to)) return fail(`effective_to: "${to}" (use YYYY-MM-DD)`);
      if (to && to < from) return fail('effective_to is before effective_from');
      if (!/^-?\d+(\.\d+)?$/.test(value) || (value.split('.')[1] ?? '').length > 4) return fail(`${kind === 'FIXED' ? 'price' : 'percent'}: "${value}" is not a number with at most 4 decimals`);
      const number = new Prisma.Decimal(value);
      let wanted: Exclude<Wanted, { remove: true }>;
      if (kind === 'FIXED') {
        if (!number.gt(0) || number.gt(MAX_UNIT_PRICE)) return fail(`price: "${value}" is not a price above 0, up to ${MAX_UNIT_PRICE}`);
        wanted = { remove: false, kind: 'FIXED', price: number, from, to };
      } else {
        const baseLevelCode = col(r, 'base_level').toUpperCase().replace(/[\s-]+/g, '_') || CUSTOMER_LEVEL;
        if (number.lte(-100) || number.gt(1000)) return fail(`percent: "${value}" is not above -100 and up to 1000`);
        if (baseLevelCode !== CUSTOMER_LEVEL && !basis.levels.get(baseLevelCode)?.active) return fail(`base_level: "${baseLevelCode}" is not an active price level`);
        wanted = { remove: false, kind: 'PERCENT', baseLevelCode, percent: number, from, to };
        const { price } = this.priceOf(basis, item.id, wanted);
        if (!price) return fail(`${item.name} has no ${this.levelName(basis, baseLevelCode)} price to work it out from`);
        if (price.gt(MAX_UNIT_PRICE)) return fail(`percent: ${value}% gives ${priceInr(price)}, more than a line's rate may be`);
        // The price column of a PERCENT row is what the percentage gives. Another one is a price somebody typed: told, never dropped
        const typed = col(r, 'price').replace(/[₹,\s]/g, '');
        const given = [price, own?.unitPrice ?? null, own?.kind === 'PERCENT' ? this.priceOf(basis, item.id, { remove: false, kind: 'PERCENT', baseLevelCode: own.baseLevelCode!, percent: own.percent!, from, to }).price : null];
        if (typed && !given.some((g) => g !== null && /^\d+(\.\d+)?$/.test(typed) && g.equals(typed))) {
          return fail(`price: "${col(r, 'price')}" is not what ${value}% gives (${priceInr(price)}). Write FIXED in kind to type the price, or leave price blank`);
        }
      }
      if (hidesToday(wanted, own, today)) return fail(this.futureWords(customer));
      if (own && this.unchanged(own, wanted)) return asItIs();
      out.changes.push({ itemId: item.id, version: own?.version ?? null, wanted });
      const { price } = this.priceOf(basis, item.id, wanted);
      const after: FileRowKind = { kind: wanted.kind, effectiveFrom: from, effectiveTo: endOf(wanted, own) };
      out.rows.push({ ...base, ok: true, error: null, action: 'SET', from: shown, to: price ? priceInr(price) : null, before, after });
    });
    return out;
  }

  // ------------------------------------------------------------------ Parts

  /** What the prices of these items are worked out with, for this customer. */
  private async basis(customer: Customer, itemIds: string[]): Promise<Basis> {
    const rules = await activeRules(this.prisma, customer.companyId, customer.id);
    const scopes = rules.flatMap((r) => (r.scopeId ? [r.scopeId] : []));
    // A file may name 5,000 items: their book in parts
    const ids = [...new Set(itemIds)];
    const parts = await inChunks(ids.length ? ids : [''], async (some) => [await itemBook(this.inventory, customer.companyId, some.filter(Boolean), scopes)]);
    const book = parts[0];
    for (const part of parts.slice(1)) {
      for (const [id, item] of part.items) book.items.set(id, item);
      for (const [id, prices] of part.prices) book.prices.set(id, prices);
    }
    return { customer, level: levelInEffect(customer.priceLevelCode, customer.channel), rules, levels: book.levels as Map<string, PriceLevelRow>, book };
  }

  /** A product as the page shows it: the customer's own row, and the price that applies today with where it comes from. */
  private productView(basis: Basis, itemId: string, row: CustomerPrice | null, open: OpenRefreshes = NO_REFRESHES) {
    const { book } = basis;
    const item = book.items.get(itemId);
    const facts = { mrp: item?.mrp ?? new Prisma.Decimal(0), levelPrices: book.prices.get(itemId) ?? {}, brandId: item?.brandId ?? null, categoryId: item?.categoryId ?? null, customerPrice: row ? toPriceRow(row) : null, dormant: item?.dormant ?? true };
    const all = { levels: book.levels, rules: basis.rules.map((r) => toRule(r, book.survivors)), day: book.day, customer: { level: basis.level, active: basis.customer.active } };
    const applied: AppliedPrice = applicablePrice(facts, basis.level, all);
    const without: AppliedPrice = applicablePrice({ ...facts, customerPrice: null }, basis.level, all);
    const own = isOwn(row) ? row : null;
    // A typed price, and a price that is the level's own, are always current
    const worked = applied.source === 'CUSTOMER_RULE' || row?.kind === 'RULE' || (own?.kind === 'PERCENT' && applied.behind);
    const priceState: PriceState = worked ? worse(applied.behind ? 'UPDATING' : 'CURRENT', worse(open.everything, open.items.get(itemId) ?? 'CURRENT')) : 'CURRENT';
    return {
      customerId: basis.customer.id,
      itemId,
      item: { id: itemId, sku: item?.sku ?? null, name: item?.name ?? null, uom: item?.primaryUom ?? null },
      own: own && {
        id: own.id,
        kind: own.kind,
        unitPrice: own.unitPrice ? priceNumber(own.unitPrice) : null,
        baseLevelCode: own.baseLevelCode,
        percent: own.percent ? priceNumber(own.percent) : null,
        basePrice: own.basePrice ? priceNumber(own.basePrice) : null,
        effectiveFrom: fromDbDate(own.effectiveFrom),
        effectiveTo: own.effectiveTo ? fromDbDate(own.effectiveTo) : null,
        source: own.source,
        sampleCount: own.sampleCount,
        lastDate: own.lastDate ? fromDbDate(own.lastDate) : null,
        levelLabel: own.levelLabel,
        updatedById: own.updatedById,
        updatedAt: own.updatedAt.toISOString(),
      },
      // Sent back with a save: null when the customer has no price of its own
      version: own?.version ?? null,
      // What a bill made today takes: while it is UPDATING, worked out now, never the old one
      price: applied.price ? priceNumber(applied.price) : null,

      priceState,
      source: applied.source,
      label: applied.label,
      levelCode: applied.levelCode,
      fallback: applied.fallback,
      basePrice: applied.basePrice ? priceNumber(applied.basePrice) : null,
      percent: applied.percent ? priceNumber(applied.percent) : null,
      ruleId: applied.ruleId,
      // What it would be without a price of its own
      otherwise: own ? { price: without.price ? priceNumber(without.price) : null, source: without.source, label: without.label } : null,
      level: basis.level,
    };
  }

  /** The unfinished refresh of this customer's prices: how far, when it is known. Null when there is none. */
  async refreshOf(companyId: string, customerId: string) {
    const [r] = await this.prisma.$queryRaw<PriceRefresh[]>`
      SELECT * FROM price_refreshes WHERE kind = 'CUSTOMER' AND "companyId" = ${companyId} AND key = ${customerId} AND state <> 'DONE' LIMIT 1`;
    return r ? refreshView(r) : null;
  }

  /** The unfinished refreshes that cover these items of this customer (price_refreshes_open_key): the customer's, the items', any level's. */
  private async openRefreshes(companyId: string, customerId: string, itemIds: string[]): Promise<OpenRefreshes> {
    if (!itemIds.length) return NO_REFRESHES;
    const rows = await this.prisma.$queryRaw<{ kind: string; key: string; state: PriceState }[]>`
      (SELECT kind::text, key, state::text FROM price_refreshes WHERE kind = 'CUSTOMER' AND "companyId" = ${companyId} AND key = ${customerId} AND state <> 'DONE')
      UNION ALL (SELECT kind::text, key, state::text FROM price_refreshes WHERE kind = 'ITEM' AND "companyId" = ${companyId} AND key = ANY(${itemIds}::text[]) AND state <> 'DONE')
      UNION ALL (SELECT kind::text, key, state::text FROM price_refreshes WHERE kind = 'LEVEL' AND "companyId" = ${companyId} AND state <> 'DONE' LIMIT 50)
      LIMIT ${itemIds.length + 51}`;
    return {
      everything: rows.filter((r) => r.kind !== 'ITEM').reduce<PriceState>((s, r) => worse(s, r.state), 'CURRENT'),
      items: new Map(rows.filter((r) => r.kind === 'ITEM').map((r) => [r.key, r.state])),
    };
  }

  private byIds(ids: string[]): Promise<CustomerPrice[]> {
    return this.prisma.customerPrice.findMany({ where: { id: { in: ids } }, take: ids.length }).then((rows) => {
      const byId = new Map(rows.map((r) => [r.id, r]));
      return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    });
  }

  private baseOf = (basis: Basis, code: string) => (code === CUSTOMER_LEVEL ? basis.level : code);
  private levelName = (basis: Basis, code: string) => basis.levels.get(this.baseOf(basis, code))?.name ?? code;
  private percentWords = (basis: Basis, p: CustomerPrice) => (p.baseLevelCode && p.percent ? priceLabel(basis.levels, this.baseOf(basis, p.baseLevelCode), this.baseOf(basis, p.baseLevelCode), p.percent) : 'typed');
  private priceWords = (basis: Basis, p: CustomerPrice) => `${p.unitPrice ? priceInr(p.unitPrice) : 'no price'}${p.kind === 'PERCENT' ? ` (${this.percentWords(basis, p)})` : ''}`;

  /**
   * choice.customer.customer_price_changed (S3 A9), for inventory's rate-change log (kind CUSTOMER), in the change's own
   * transaction and keyed by its id, so a retried delivery is recorded once. A null oldRate is a new customer price, a null
   * newRate one removed. effectiveFrom is the change row's business date. Selling rates only: no cost travels here. One statement for
   * them all (the rows OutboxService.add writes): a file's 5,000 are written under the customer's row lock.
   */
  private async announceChanged(tx: Prisma.TransactionClient, changes: Prisma.CustomerPriceChangeCreateManyInput[], basis: Basis) {
    const money = (v: unknown) => (v === null || v === undefined ? null : priceNumber(new Prisma.Decimal(v as Prisma.Decimal.Value)));
    const traceId = currentTraceId() ?? null;
    const timestamp = new Date().toISOString();
    await tx.outboxEvent.createMany({
      data: changes.map((change) => ({
        topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
        key: change.id!,
        headers: { eventType: KAFKA_EVENTS.CUSTOMER_PRICE_CHANGED },
        value: {
          eventType: KAFKA_EVENTS.CUSTOMER_PRICE_CHANGED,
          companyId: change.companyId,
          changeId: change.id!,
          customerId: change.customerId,
          customerName: change.customerName,
          itemId: change.itemId,
          itemName: basis.book.items.get(change.itemId)?.name ?? change.itemId,
          oldRate: money(change.oldPrice),
          newRate: money(change.newPrice),
          effectiveFrom: fromDbDate(change.effectiveFrom as Date),
          reason: change.reason ?? null,
          by: change.changedBy,
          timestamp,
        },
        traceId,
      })),
    });
  }

  // Concurrent changes for a customer queue up, so each change row's old price is the true one.
  // NO KEY: bills and receipts inserted for this customer meanwhile are not held back.
  // The row is read again under the lock: a deactivation between the first read and here refuses the change as well
  async lockCustomer(tx: Prisma.TransactionClient, customer: Pick<Customer, 'id' | 'name' | 'code'>) {
    const [row] = await tx.$queryRaw<{ active: boolean }[]>`SELECT active FROM customers WHERE id = ${customer.id} FOR NO KEY UPDATE`;
    if (row && row.active === false) this.assertActive({ ...customer, active: false });
  }

  /** A deactivated customer (M3) takes no price change: 409 CUSTOMER_INACTIVE. Its prices stay readable. */
  assertActive(customer: Pick<Customer, 'id' | 'name' | 'code'> & { active?: boolean }) {
    if (customer.active !== false) return;
    throw new ConflictException({
      error: ERROR_CODES.CUSTOMER_INACTIVE,
      message: `${customer.name} (${customer.code}) is deactivated: reactivate it to set or remove a price of its own.`,
      details: { customerId: customer.id },
    });
  }

  // Another company's customer does not exist here: the same 404 as an unknown id
  async findCustomer(companyId: string, id: string): Promise<Customer> {
    const customer = await this.prisma.customer.findFirst({ where: { id, companyId } });
    if (!customer) {
      throw new NotFoundException({
        error: ERROR_CODES.CUSTOMER_NOT_FOUND,
        message: `Customer ${id} does not exist`,
      });
    }
    return customer;
  }
}
