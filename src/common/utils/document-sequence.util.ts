import { UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BUSINESS_ZONE, businessDateOf, financialYearOf, InstantLike } from './date.util';
import { CREDIT_NOTE_PREFIXES, DOC_NO_MAX_LENGTH, DOCUMENT_SERIES, ERROR_CODES } from '../constants/business.constants';

/**
 * The Indian financial year of an instant's business date as document numbers write it: "26-27" for 22 Nov 2026 (RCT-00001/26-27).
 */
export function documentNumberYear(at: InstantLike = new Date(), zone: string = BUSINESS_ZONE): string {
  return financialYearOf(businessDateOf(at, zone)).label.slice(2);
}

/**
 * Issues the next number of a yearly series for one company, e.g. CMD-00004/26-27, on the document_sequences row. The
 * statement takes the row's lock until the transaction ends, so a rollback leaves no gap. Take it before the office cash
 * book's lock, always in that order, so two transactions can never wait on each other. `at` is the instant whose business date gives
 * the financial year (now; a test passes 31 March 23:59 IST and 1 April 00:00 IST for the rollover). Called only where the series is the
 * ERP's (a Manual or None voucher type in Tally, 0.2.0 step 4-3): where Tally numbers it the voucher is saved unnumbered.
 */
export async function nextYearlyNo(tx: Prisma.TransactionClient, series: string, companyId: string, at: Date = new Date()): Promise<string> {
  const fy = documentNumberYear(at);
  const key = `${series}:${companyId}:${fy}`;
  const rows = await tx.$queryRaw<{ issued: number }[]>`
    INSERT INTO document_sequences (key, "lastValue", "highestIssued", "updatedAt")
    VALUES (${key}, 1, 1, now())
    ON CONFLICT (key) DO UPDATE
      SET "lastValue" = document_sequences."lastValue" + 1,
          "highestIssued" = document_sequences."lastValue" + 1,
          "updatedAt" = now()
    RETURNING "lastValue" AS issued`;
  return yearlyNoText(series, rows[0].issued, fy);
}

/** A yearly series' own spelling of a number: RCT-00044/26-27. */
export const yearlyNoText = (series: string, value: number, fy: string) => `${series}-${String(value).padStart(5, '0')}/${fy}`;

/** A number on a yearly series (letters only), as minted or as Tally may write it (rct-44/26-27): its serial and year; else null. */
export function onYearlySeries(series: string, no: string): { value: number; fy: string } | null {
  const m = new RegExp(`^${series}-(\\d{1,10})/(\\d{2}-\\d{2})$`, 'i').exec(no.trim());
  const value = m ? Number(m[1]) : 0;
  return m && value >= 1 && value <= 2147483647 ? { value, fy: m[2] } : null;
}

/**
 * S1-17: a number Tally issued, kept on a document brought in from Tally. On the company's yearly series the series moves past
 * it, never backwards, so it is never issued again; this takes the series row's lock as nextYearlyNo does (take it where that is
 * taken: before the office cash book), so a person saving the next number at the same moment waits, then gets the one after, or
 * this transaction sees that number taken. Another format is kept as issued and never touches the series. Answers the number
 * the document holds: on the series its own spelling (rct-7/26-27 becomes RCT-00007/26-27, so one exact, indexed check finds
 * it; Tally's text stays in tallyVoucherNo), else the number as given.
 */
export async function keepYearlyNo(tx: Prisma.TransactionClient, series: string, companyId: string, no: string): Promise<{ no: string; onSeries: boolean }> {
  const s = onYearlySeries(series, no);
  if (!s) return { no, onSeries: false };
  const key = `${series}:${companyId}:${s.fy}`;
  await tx.$executeRaw`
    INSERT INTO document_sequences (key, "lastValue", "highestIssued", "updatedAt")
    VALUES (${key}, ${s.value}, ${s.value}, now())
    ON CONFLICT (key) DO UPDATE
      SET "lastValue" = GREATEST(document_sequences."lastValue", EXCLUDED."lastValue"),
          "highestIssued" = GREATEST(document_sequences."highestIssued", EXCLUDED."highestIssued"),
          "updatedAt" = now()`;
  return { no: yearlyNoText(series, s.value, s.fy), onSeries: true };
}

/** The number a brought-in document holds for Tally's: the series' own spelling on the series, else as given. */
export function heldYearlyNo(series: string, no: string): string {
  const s = onYearlySeries(series, no);
  return s ? yearlyNoText(series, s.value, s.fy) : no;
}

const creditNotePrefix = (companyId: string) => CREDIT_NOTE_PREFIXES[companyId] ?? `${companyId}/CN`;

/**
 * A credit note number on the company's own CN series (CTL/CN-281/26-27, or ctl/cn-0281/26-27 as Tally may write it): its serial,
 * and its year when it carries one. Any other format (another company's prefix, Tally's own voucher type's) is null: it is kept
 * as issued and never moves the series (S1-17).
 */
export function onCreditNoteSeries(companyId: string, no: string): { value: number; fy: string | null } | null {
  const prefix = creditNotePrefix(companyId).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const m = new RegExp(`^${prefix}-(\\d{1,9})(?:/(\\d{2}-\\d{2}))?$`, 'i').exec(no.trim());
  const value = m ? Number(m[1]) : 0;
  return m && value >= 1 ? { value, fy: m[2] ?? null } : null;
}

/** The CN series' own spelling of a number: CTL/CN-281/26-27 (never zero-filled). */
export const creditNoteNoText = (companyId: string, value: number, fy: string) => `${creditNotePrefix(companyId)}-${value}/${fy}`;

/**
 * The next credit note number, e.g. CTL/CN-281/26-27: yearly per company and never zero-filled, on the same row-locked counter,
 * so a transaction that fails leaves no gap. Called only when a note is issued, and only where the CN series is the ERP's (0.2.0 step 4-3:
 * where Tally numbers it the note is issued unnumbered and takes Tally's number). Take it before the bills and the book. A number
 * past the 16 characters of Rule 46(b) is refused here, because the IRP and the return would refuse it anyway: the note keeps waiting.
 */
export async function nextCreditNoteNo(tx: Prisma.TransactionClient, companyId: string, at: Date = new Date()): Promise<string> {
  const fy = documentNumberYear(at);
  const key = `${DOCUMENT_SERIES.CREDIT_NOTE}:${companyId}:${fy}`;
  const rows = await tx.$queryRaw<{ issued: number }[]>`
    INSERT INTO document_sequences (key, "lastValue", "highestIssued", "updatedAt")
    VALUES (${key}, 1, 1, now())
    ON CONFLICT (key) DO UPDATE
      SET "lastValue" = document_sequences."lastValue" + 1,
          "highestIssued" = document_sequences."lastValue" + 1,
          "updatedAt" = now()
    RETURNING "lastValue" AS issued`;
  const no = creditNoteNoText(companyId, rows[0].issued, fy);
  if (no.length > DOC_NO_MAX_LENGTH) {
    throw new UnprocessableEntityException({ error: ERROR_CODES.DOC_NO_TOO_LONG, message: `Credit note number ${no} is longer than the ${DOC_NO_MAX_LENGTH} characters a tax document number may have.` });
  }
  return no;
}
