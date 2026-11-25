import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../constants/business.constants';
import { fromDbDate } from '../utils/date.util';
import { assertShallow, boundedMeta, boundedTotal, ListQuery, ListResult } from './bounded-list';
import { cursorPage, CursorPosition, decodeCursor } from './cursor';
import { cursorInstant } from './cursor-instant';

/** How this service's lists are read (the paging audit, 24 Nov 2026), beside bounded-list.ts, which every service has the same. */

const invalidCursor = () => new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });

/**
 * 400 SORT_NOT_SUPPORTED when a list is narrowed by a filter in an order that filter has no index for: the page would read the rows
 * of every other value, and the more the book holds the more it reads. `filters`: each one that is set, with the sorts an index of
 * its own serves.
 */
export function assertSortServed(sortBy: string, filters: Record<string, { set: boolean; sorts: readonly string[] }>): void {
  for (const [name, { set, sorts }] of Object.entries(filters)) {
    if (!set || sorts.includes(sortBy)) continue;
    throw new BadRequestException({
      error: ERROR_CODES.SORT_NOT_SUPPORTED,
      message: `This list narrowed by ${name} sorts by ${sorts.join(' or ')}, not by ${sortBy}: leave the filter out, or sort by ${sorts[0]}.`,
      details: { filter: name, sortBy, sorts: [...sorts] },
    });
  }
}

/** A cursor is the caller's: 400 INVALID_CURSOR, not 500, when its value is not one of the sort column's kind (dates: bounded-list.ts). */
export function assertCursorValue(query: Pick<ListQuery, 'cursor'>, sortBy: string, sortOrder: 'asc' | 'desc', kind: 'text' | 'number'): void {
  if (query.cursor === undefined) return;
  const { value } = decodeCursor(query.cursor, sortBy, sortOrder);
  const ok = kind === 'text' ? typeof value === 'string' : (typeof value === 'string' || typeof value === 'number') && /^-?\d{1,14}(\.\d{1,4})?$/.test(String(value));
  if (!ok) throw invalidCursor();
}

/**
 * A list read by raw SQL on one partial index, (what where holds to one value, column, id): the index's condition is written out in where,
 * as a value the client sends as a parameter cannot prove it in a generic plan. A page after a cursor is one row comparison.
 */
export interface RawList {
  /** The table with its alias, and the columns of it by that alias. */
  from: Prisma.Sql;
  where: Prisma.Sql;
  sortBy: string;
  /** Never null. */
  column: Prisma.Sql;
  type: 'instant' | 'date';
  id: Prisma.Sql;
  sortOrder: 'asc' | 'desc';
}

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

const orderOf = ({ column, id, sortOrder }: RawList) => {
  const way = sortOrder === 'desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  return Prisma.sql`ORDER BY ${column} ${way}, ${id} ${way}`;
};

function past(list: RawList, position: CursorPosition): Prisma.Sql {
  const at = cursorInstant(position.value);
  if (!at) throw invalidCursor();
  const value = list.type === 'date' ? Prisma.sql`${fromDbDate(at)}::date` : Prisma.sql`${at.toISOString()}::timestamptz`;
  return Prisma.sql`AND (${list.column}, ${list.id}) ${list.sortOrder === 'desc' ? Prisma.sql`<` : Prisma.sql`>`} (${value}, ${position.id}::text)`;
}

/** How many rows the list has, up to `take`, and what they come to in `amount`, in the list's own order. */
export async function rawSum(db: Db, list: RawList, take: number, amount: Prisma.Sql = Prisma.sql`0`): Promise<{ count: number; total: Prisma.Decimal | null }> {
  const [row] = await db.$queryRaw<{ n: number; total: Prisma.Decimal | null }[]>`
    SELECT COUNT(*)::int AS n, SUM(summed.amount) AS total FROM (SELECT ${amount} AS amount FROM ${list.from} WHERE ${list.where} ${orderOf(list)} LIMIT ${take}) summed`;
  return { count: Number(row?.n ?? 0), total: row?.total ?? null };
}

/**
 * One page of a raw list, by cursor or by a shallow page number, as boundedList gives it: the keys of the page, then its rows by id
 * (`load`, in the order of the ids). `count`: the total of the first page, up to a take.
 */
export async function rawPage<T extends { id: string }>(
  db: Db,
  query: ListQuery,
  list: RawList,
  load: (ids: string[]) => Promise<T[]>,
  count: (take: number) => Promise<number> = async (take) => (await rawSum(db, list, take)).count,
): Promise<ListResult<T>> {
  const { sortBy, sortOrder } = list;
  const byCursor = query.cursor !== undefined;
  const after = byCursor ? past(list, decodeCursor(query.cursor!, sortBy, sortOrder)) : Prisma.empty;
  if (!byCursor) assertShallow(query);
  const keys = await db.$queryRaw<{ id: string; value: Date }[]>`
    SELECT ${list.id} AS id, ${list.column} AS value FROM ${list.from} WHERE ${list.where} ${after} ${orderOf(list)} LIMIT ${query.limit + 1} OFFSET ${byCursor ? 0 : query.skip}`;
  const page = cursorPage(keys, query.limit, sortBy, sortOrder, (k) => k.value.toISOString());
  const pagination = byCursor ? page.pagination : boundedMeta(query, await boundedTotal(query, keys.length, count));
  return { rows: await load(page.items.map((k) => k.id)), pagination, nextCursor: page.nextCursor };
}
