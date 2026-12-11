import { applyDecorators, BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { dayRange, isRealDate, toDbDate } from '../utils/date.util';

/**
 * Building blocks for list endpoints (AGENT.md §3.9). Query values only ever reach the database as
 * bound parameters; these also stop the inputs that bind safely but still misbehave.
 */

// A NUL byte makes PostgreSQL reject the statement, turning a bad filter into a 500
const NO_CONTROL_CHARS = /^[^\x00-\x1F\x7F]*$/;
export const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const MAX_SEARCH_LENGTH = 100;
export const MAX_FILTER_VALUES = 20;

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Free-text search: trimmed, bounded, printable. */
export const SearchText = () =>
  applyDecorators(
    IsOptional(),
    trimmed(),
    IsString(),
    MaxLength(MAX_SEARCH_LENGTH),
    Matches(NO_CONTROL_CHARS, { message: 'search contains invalid characters' }),
  );

/** Relational filter id. Ids are not all UUIDs (cust-002), so the shape is checked, not the format. */
export const FilterId = () =>
  applyDecorators(
    IsOptional(),
    IsString(),
    MaxLength(64),
    Matches(SAFE_ID, { message: 'id contains invalid characters' }),
  );

/** YYYY-MM-DD business date that is also a real calendar date. */
export const BusinessDate = () =>
  applyDecorators(
    IsOptional(),
    Matches(ISO_DATE, { message: 'date must be YYYY-MM-DD' }),
    Transform(({ value }) => (typeof value !== 'string' || !ISO_DATE.test(value) || isRealDate(value) ? value : 'invalid-date')),
  );

/** Comma-separated (or repeated) values, each checked against the allowlist. Produces string[]. */
export const CsvIn = (allowed: readonly string[]) =>
  applyDecorators(
    IsOptional(),
    Transform(({ value }) => {
      const raw = Array.isArray(value) ? value : [value];
      return raw.flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
    }),
    IsArray(),
    ArrayMaxSize(MAX_FILTER_VALUES),
    IsIn([...allowed], { each: true }),
  );

export const MAX_IDS = 100;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `ids=`: the rows a screen already holds ids of (0.2.0 B2), comma separated or repeated, 1 to MAX_IDS of them, each a uuid: anything
 * else is 400 INVALID_ID, as every id the service is sent. Produces string[] without repeats.
 */
export const IdList = () =>
  applyDecorators(
    IsOptional(),
    Transform(({ value }) => {
      const raw = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
      if (raw.length === 0 || raw.length > MAX_IDS || raw.some((v) => !UUID_TEXT.test(v))) {
        throw new BadRequestException({ error: 'INVALID_ID', message: `ids takes 1 to ${MAX_IDS} ids, each a uuid` });
      }
      return [...new Set(raw.map((v) => v.toLowerCase()))];
    }),
    IsArray(),
    ArrayMaxSize(MAX_IDS),
  );

/** Sort column: only allowlisted, indexed columns may ever reach orderBy. */
export const SortBy = (allowed: readonly string[]) => applyDecorators(IsOptional(), IsIn([...allowed]));

export const SortOrder = () => applyDecorators(IsOptional(), IsIn(['asc', 'desc']));

/**
 * Keyset cursor (AGENT.md §3.3): the previous page's nextCursor, sent instead of page. Both together are refused,
 * because the request would not say which position it means. decodeCursor checks the content.
 */
export const Cursor = () =>
  applyDecorators(
    IsOptional(),
    Transform(({ value, obj }) => {
      if (obj?.page !== undefined) {
        throw new BadRequestException({ error: 'CURSOR_WITH_PAGE', message: 'Send page or cursor, not both' });
      }
      return value;
    }),
    IsString(),
    MaxLength(512),
    Matches(/^[A-Za-z0-9_-]+$/, { message: 'cursor is not valid' }),
  );

/**
 * Escapes LIKE wildcards. Prisma binds `contains` as a parameter, but % and _ inside the value are
 * still wildcards: searching "%" would match, and page through, every row.
 */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Case-insensitive contains across columns; undefined when there is no search term.
 */
export function searchAcross(term: string | undefined, columns: string[]) {
  if (!term) return undefined;
  const contains = escapeLike(term);
  return columns.map((column) => ({ [column]: { contains, mode: 'insensitive' as const } }));
}

/**
 * Inclusive business-date range as a half-open instant range in the business zone (date.util dayRange), so the whole of `to` is
 * included; undefined when neither end is given, so a Prisma where leaves the column out. For instant columns only: a `@db.Date`
 * column takes the dates themselves (dbDateRange).
 */
export function dateRange(from?: string, to?: string): { gte?: Date; lt?: Date } | undefined {
  if (!from && !to) return undefined;
  return dayRange(from, to);
}

/**
 * Inclusive business dates on a `@db.Date` column: `col >= from AND col <= to`, no zone involved; undefined when neither end is
 * given. 400 INVALID_DATE_RANGE when `from` is after `to`.
 */
export function dbDateRange(from?: string, to?: string): { gte?: Date; lte?: Date } | undefined {
  if (!from && !to) return undefined;
  dayRange(from, to);
  return { ...(from ? { gte: toDbDate(from) } : {}), ...(to ? { lte: toDbDate(to) } : {}) };
}

/**
 * Stable ordering: `sortBy` comes from an @IsIn allowlist, and id breaks ties so pages never overlap.
 */
export function orderByStable(sortBy: string, sortOrder: 'asc' | 'desc' = 'desc') {
  return [{ [sortBy]: sortOrder }, { id: 'asc' as const }];
}
