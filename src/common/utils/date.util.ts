import { BUSINESS_TZ_OFFSET_MINUTES } from '../constants/business.constants';

const DAY_MS = 24 * 60 * 60 * 1000;
const OFFSET_MS = BUSINESS_TZ_OFFSET_MINUTES * 60 * 1000;

/**
 * Business date (YYYY-MM-DD) of an instant in the configured business timezone (IST by default).
 */
export function businessDate(at: Date = new Date()): string {
  return new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Value for a Postgres DATE column representing a business date.
 */
export function toDbDate(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export function formatDbDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** A real calendar date in YYYY-MM-DD: 2026-02-30 is refused. */
export function isRealDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = toDbDate(date);
  return !Number.isNaN(d.getTime()) && formatDbDate(d) === date;
}

/**
 * UTC instant range [start, end) covering a whole business day.
 */
export function businessDayRange(date: string): { start: Date; end: Date } {
  const start = new Date(toDbDate(date).getTime() - OFFSET_MS);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

/**
 * Start of the current business day as a UTC instant (bills due before this are overdue).
 */
export function startOfBusinessToday(now: Date = new Date()): Date {
  return businessDayRange(businessDate(now)).start;
}

/**
 * Whole business days elapsed since a due date (0 when not yet overdue).
 */
export function daysOverdue(dueDate: Date, now: Date = new Date()): number {
  const diff = Math.floor(
    (toDbDate(businessDate(now)).getTime() - toDbDate(businessDate(dueDate)).getTime()) / DAY_MS,
  );
  return diff > 0 ? diff : 0;
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/**
 * Indian financial year label (April–March), e.g. "26-27" for 11 Oct 2026.
 */
export function financialYearLabel(now: Date = new Date()): string {
  const [y, m] = businessDate(now).split('-').map(Number);
  const startYear = m >= 4 ? y : y - 1;
  const short = (n: number) => String(n % 100).padStart(2, '0');
  return `${short(startYear)}-${short(startYear + 1)}`;
}
