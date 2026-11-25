// Credit terms (release 0.1.0, S2; choice-doc plans/0.1.0/S2-BUILD-CONTRACT.md section 1), the rules that need no database:
// the credit cycle's shape and limits, the due date of a bill, and the terms in words for audit lines. customers.service.ts,
// the DTOs and the opening import apply them.
import { Prisma } from '@prisma/client';
import { addDays, addMonths, businessToday, daysBetween, formatBusinessDate, isRealDate, monthStart, weekStart } from '../../common/utils/date.util';
import { FIELD_LABEL, FieldChange } from './customer-master.rules';

/** `Customer.creditCycle`. Null means "Days": each bill is due `creditDays` after its date. */
export type CreditCycle =
  | { kind: 'MONTHLY'; payDay: number }
  | { kind: 'HALF_MONTHLY'; firstPayDay: number; secondPayDay: number }
  | { kind: 'WEEKLY'; periodEndDay: number; payDay: number }
  | { kind: 'CUSTOM'; periodDays: number; payAfterDays: number; startDate: string };

export type CreditCycleKind = CreditCycle['kind'];

/** Each kind's fields in the contract's order, with their whole-number limits (startDate is a date, checked apart). */
const CYCLE_FIELDS: Record<CreditCycleKind, { field: string; min?: number; max?: number; hint?: string }[]> = {
  MONTHLY: [{ field: 'payDay', min: 1, max: 31 }],
  HALF_MONTHLY: [
    { field: 'firstPayDay', min: 16, max: 31 },
    { field: 'secondPayDay', min: 1, max: 15 },
  ],
  WEEKLY: [
    { field: 'periodEndDay', min: 0, max: 6, hint: ' (0 is Sunday)' },
    { field: 'payDay', min: 0, max: 6, hint: ' (0 is Sunday)' },
  ],
  CUSTOM: [{ field: 'periodDays', min: 1, max: 92 }, { field: 'payAfterDays', min: 0, max: 120 }, { field: 'startDate' }],
};
export const CREDIT_CYCLE_KINDS = Object.keys(CYCLE_FIELDS) as CreditCycleKind[];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Why a value is not a credit cycle, or null when it is one, exactly as the contract's table: an object with a known kind and
 * exactly that kind's fields, each a whole number in its range; a Custom start date a real YYYY-MM-DD not more than one period
 * after today's business date (D-C7). Null itself (back to Days) is the caller's to allow.
 */
export function creditCycleProblem(value: unknown, today: string = businessToday()): string | null {
  if (!isPlainObject(value)) return 'creditCycle must be null (Days) or an object with a kind: MONTHLY, HALF_MONTHLY, WEEKLY or CUSTOM';
  const kind = value.kind;
  if (typeof kind !== 'string' || !(CREDIT_CYCLE_KINDS as string[]).includes(kind)) {
    return 'creditCycle.kind must be MONTHLY, HALF_MONTHLY, WEEKLY or CUSTOM';
  }
  const fields = CYCLE_FIELDS[kind as CreditCycleKind];
  const allowed = ['kind', ...fields.map((f) => f.field)];
  const extra = Object.keys(value).filter((k) => !allowed.includes(k));
  const missing = fields.map((f) => f.field).filter((f) => value[f] === undefined || value[f] === null);
  if (extra.length || missing.length) {
    return `A ${kind} cycle takes exactly ${fields.map((f) => f.field).join(', ')}${missing.length ? `; missing ${missing.join(', ')}` : ''}${extra.length ? `; not known: ${extra.join(', ')}` : ''}`;
  }
  for (const f of fields) {
    if (f.field === 'startDate') continue;
    const n = value[f.field];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < f.min! || n > f.max!) {
      return `creditCycle.${f.field} must be a whole number from ${f.min} to ${f.max}${f.hint ?? ''}`;
    }
  }
  if (kind === 'CUSTOM') {
    const start = value.startDate;
    if (typeof start !== 'string' || !isRealDate(start)) return 'creditCycle.startDate must be a real date, YYYY-MM-DD';
    const periodDays = value.periodDays as number;
    if (daysBetween(today, start) > periodDays) {
      return `creditCycle.startDate may be at most one period (${periodDays} days) after today: ${formatBusinessDate(addDays(today, periodDays))} at the latest`;
    }
  }
  return null;
}

/** A valid cycle with its fields in the contract's order, nothing else: what is stored and compared. */
export function normaliseCycle(cycle: CreditCycle): CreditCycle {
  const out: Record<string, unknown> = { kind: cycle.kind };
  for (const f of CYCLE_FIELDS[cycle.kind]) out[f.field] = (cycle as unknown as Record<string, unknown>)[f.field];
  return out as CreditCycle;
}

/** The stored column as a cycle (written only through creditCycleProblem), or null for Days. */
export function cycleOf(stored: Prisma.JsonValue | null | undefined): CreditCycle | null {
  return isPlainObject(stored) && typeof stored.kind === 'string' ? normaliseCycle(stored as unknown as CreditCycle) : null;
}

/** The same terms: both Days, or the same kind with the same fields. */
export function sameCycle(a: CreditCycle | null, b: CreditCycle | null): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify(normaliseCycle(a)) === JSON.stringify(normaliseCycle(b));
}

/** The value Prisma writes to the nullable JSON column: database NULL for Days. */
export function cycleColumn(cycle: CreditCycle | null): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return cycle ? (normaliseCycle(cycle) as unknown as Prisma.InputJsonValue) : Prisma.DbNull;
}

// ---------------------------------------------------------------- the due date

// Plain calendar dates through the date module: no time and no zone, so nothing can move a day
/** The day of the month of a YYYY-MM-DD date. */
const dayOfMonthOf = (date: string) => Number(date.slice(8, 10));
/** The weekday as the cycle fields number it: 0 Sunday to 6 Saturday. */
const weekdayOf = (date: string) => (daysBetween(weekStart(date), date) + 1) % 7;

/** Day `day` of the month `monthOffset` months after `date`'s month; past a short month's end, its last day. */
function dayOfMonth(date: string, monthOffset: number, day: number): string {
  const first = addMonths(monthStart(date), monthOffset);
  const daysInMonth = daysBetween(first, addMonths(first, 1));
  return addDays(first, Math.min(day, daysInMonth) - 1);
}

/**
 * The due date (YYYY-MM-DD, an Indian business date) of a bill dated `invoiceDate` (YYYY-MM-DD) under these terms, worked on
 * plain calendar dates (the date module), so no time zone moves a day. The base is the invoice date (D-C1). Identical in
 * behaviour to order-sales-service's copy (invoicing): both run test/fixtures/due-dates.golden.json, byte-identical in the two
 * repositories. The demo's rules (choice-mvp creditTerms.ts dueDateFor).
 */
export function dueDateFor(creditDays: number, creditCycle: CreditCycle | null, invoiceDate: string): string {
  const t = creditCycle;
  if (!t) return addDays(invoiceDate, creditDays);
  switch (t.kind) {
    case 'MONTHLY':
      return dayOfMonth(invoiceDate, 1, t.payDay);
    case 'HALF_MONTHLY':
      // A bill on the 1st to the 15th is due on the first pay day that month; a later one on the second pay day next month
      return dayOfMonthOf(invoiceDate) <= 15 ? dayOfMonth(invoiceDate, 0, t.firstPayDay) : dayOfMonth(invoiceDate, 1, t.secondPayDay);
    case 'WEEKLY': {
      // The week ends on the first period-end day on or after the bill (a Sunday bill on Monday-Saturday weeks is in the next week)
      const end = addDays(invoiceDate, (t.periodEndDay - weekdayOf(invoiceDate) + 7) % 7);
      return addDays(end, (t.payDay - t.periodEndDay + 7) % 7 || 7);
    }
    case 'CUSTOM': {
      // A bill dated before the start date counts in the first period
      const k = Math.max(0, Math.floor(daysBetween(t.startDate, invoiceDate) / t.periodDays));
      return addDays(t.startDate, (k + 1) * t.periodDays - 1 + t.payAfterDays);
    }
    default: {
      const unknown: never = t;
      throw new Error(`Unknown credit cycle ${JSON.stringify(unknown)}`);
    }
  }
}

// ---------------------------------------------------------------- in words

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

/** The terms in words, as the demo's termsLabel: "21 days", "Monthly, due 5th", "Weekly to Saturday, due Monday". */
export function termsLabel(terms: { creditDays: number; creditCycle: CreditCycle | null }): string {
  const t = terms.creditCycle;
  if (!t) return days(terms.creditDays);
  switch (t.kind) {
    case 'MONTHLY':
      return `Monthly, due ${ordinal(t.payDay)}`;
    case 'HALF_MONTHLY':
      return `Half-monthly, due ${ordinal(t.firstPayDay)} and ${ordinal(t.secondPayDay)}`;
    case 'WEEKLY':
      return `Weekly to ${WEEKDAYS[t.periodEndDay]}, due ${WEEKDAYS[t.payDay]}`;
    case 'CUSTOM':
      // The same words as analytics' Credit terms column and the web's termsLabel: "Every 14 days from 01 Nov 2026"
      return `Every ${days(t.periodDays)} from ${formatBusinessDate(t.startDate)}, due ${days(t.payAfterDays)} after`;
  }
}

/** A cycle in words for an audit line: "Days" when there is none. */
export const cycleWords = (cycle: CreditCycle | null) => (cycle ? termsLabel({ creditDays: 0, creditCycle: cycle }) : 'Days');

/** The cycle's change for an audit line, in words, or null when it stays. */
export function cycleChange(before: CreditCycle | null, after: CreditCycle | null): FieldChange | null {
  return sameCycle(before, after) ? null : { field: 'creditCycle', label: 'Credit cycle', from: cycleWords(before), to: cycleWords(after) };
}

export interface CreditTerms {
  creditDays: number;
  creditCycle: CreditCycle | null;
  creditLimit: number;
}

/** What a terms change changes, in the edit's order and words: credit limit, credit days, then the cycle. */
export function termsChanges(before: CreditTerms, after: CreditTerms): FieldChange[] {
  const changes: FieldChange[] = [];
  if (before.creditLimit !== after.creditLimit) changes.push({ field: 'creditLimit', label: FIELD_LABEL.creditLimit, from: before.creditLimit, to: after.creditLimit });
  if (before.creditDays !== after.creditDays) changes.push({ field: 'creditDays', label: FIELD_LABEL.creditDays, from: before.creditDays, to: after.creditDays });
  const cycle = cycleChange(before.creditCycle, after.creditCycle);
  if (cycle) changes.push(cycle);
  return changes;
}
