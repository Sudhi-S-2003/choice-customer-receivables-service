import { buildPaginatedResponse, PaginationMeta } from './pagination.dto';
import { cursorPage, decodeCursor, keysetNulls, keysetWhere, orderByKeyset } from './cursor';

/**
 * A list that offers both paths of AGENT.md §3.3 over one order: `page` (with a total) and `cursor` (without). Both
 * sort with orderByKeyset, so the page path also returns the nextCursor that continues after its last row, and a
 * client can switch to the cursor for the pages after the first.
 */
export interface KeysetQuery {
  page: number;
  limit: number;
  skip: number;
  cursor?: string;
}

export interface KeysetSpec {
  /** The model field the list sorts on; it must come from the DTO's @SortBy allowlist. */
  sortBy: string;
  sortOrder: 'asc' | 'desc';
  /** The column may be null: nulls come last in both directions. */
  nullable?: boolean;
  /** The column is a timestamp: the cursor carries it as an ISO string. */
  date?: boolean;
}

export interface KeysetFindArgs<W> {
  where: W;
  orderBy: Record<string, unknown>[];
  skip?: number;
  take: number;
}

export type KeysetPagination = PaginationMeta | { limit: number; totalItems: number | null };

export interface KeysetResult<T> {
  rows: T[];
  pagination: KeysetPagination;
  nextCursor: string | null;
}

const toCursorValue = (value: unknown): string | number | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return value;
  return String(value);
};

export async function pageOrCursor<T extends { id: string }, W>(
  query: KeysetQuery,
  spec: KeysetSpec,
  where: W,
  find: (args: KeysetFindArgs<W>) => Promise<T[]>,
  count: (where: W) => Promise<number>,
): Promise<KeysetResult<T>> {
  const { sortBy, sortOrder } = spec;
  const nullable = spec.nullable ?? false;
  const orderBy = orderByKeyset(sortBy, sortOrder, nullable);
  const valueOf = (row: T) => toCursorValue((row as unknown as Record<string, unknown>)[sortBy]);

  if (query.cursor !== undefined) {
    const position = decodeCursor(query.cursor, sortBy, sortOrder);
    const cast = spec.date ? (v: string | number) => new Date(v) : undefined;
    const after = keysetWhere(sortBy, position, sortOrder, cast, nullable);
    const rows = await find({ where: { AND: [where, after] } as unknown as W, orderBy, take: query.limit + 1 });
    // The null rows come after the last row with a value, as their own index range: one OR of both would read every row before
    if (nullable && position.value !== null && rows.length <= query.limit) {
      rows.push(...(await find({ where: { AND: [where, keysetNulls(sortBy)] } as unknown as W, orderBy, take: query.limit + 1 - rows.length })));
    }
    const page = cursorPage(rows, query.limit, sortBy, sortOrder, valueOf);
    return { rows: page.items, pagination: page.pagination, nextCursor: page.nextCursor };
  }

  const [rows, total] = await Promise.all([find({ where, orderBy, skip: query.skip, take: query.limit + 1 }), count(where)]);
  const page = cursorPage(rows, query.limit, sortBy, sortOrder, valueOf);
  return {
    rows: page.items,
    pagination: buildPaginatedResponse(page.items, total, query.page, query.limit).pagination,
    nextCursor: page.nextCursor,
  };
}
