import { RecordOrigin } from '@prisma/client';
import type { NumberedBy, TallyNumberingReaderService } from '../../infrastructure/readers/tally-numbering-reader.service';

/**
 * A document's number in a sentence (an audit line, a message, a narration, a ledger or statement line, a print): the number, or that
 * Tally has not given it yet. From 0.2.0 step 4-3 a receipt (RCT), a credit note (CN) and an office cash voucher (CMD, CTR, PCV) whose
 * series Tally numbers is saved unnumbered (its issued state set) and takes Tally's number from voucher.numbered, and a bill's number
 * (its invoice's) may come after the bill, so a text never reads "null" (TALLY-NUMBERS-AND-IDS section 5). Fields and events keep null.
 */
export const NUMBER_PENDING_TEXT = '(number pending from Tally)';

/**
 * A document brought in from a Tally voucher that has no number in Tally (0.2.0 step 4-4): it is kept without one and never gets one
 * (a brought-in document is never sent back to Tally), so its text says so instead of "pending".
 */
export const NO_TALLY_NUMBER_TEXT = '(no number in Tally)';

/** Why a document has no number: brought in from Tally without one (origin TALLY), else waiting for Tally's number. */
export const noNumberText = (origin?: RecordOrigin | null): string => (origin === RecordOrigin.TALLY ? NO_TALLY_NUMBER_TEXT : NUMBER_PENDING_TEXT);

/** A receipt by its number: "Receipt (number pending from Tally)" while Tally has not numbered it ("(no number in Tally)" brought in). */
export const receiptText = (receiptNo: string | null | undefined, origin?: RecordOrigin | null): string => receiptNo || `Receipt ${noNumberText(origin)}`;

/** A credit note by its number: "Credit note (number pending from Tally)" while Tally has not numbered it. */
export const creditNoteText = (cnNo: string | null | undefined): string => cnNo || `Credit note ${NUMBER_PENDING_TEXT}`;

/** An office cash voucher by its number: "Voucher (number pending from Tally)" while Tally has not numbered it ("(no number in Tally)" brought in). */
export const voucherText = (voucherNo: string | null | undefined, origin?: RecordOrigin | null): string => voucherNo || `Voucher ${noNumberText(origin)}`;

/** A bill by its number (its invoice's): "Bill (number pending from Tally)" while the sale waits for Tally's number. */
export const billText = (ref: string | null | undefined): string => ref || `Bill ${NUMBER_PENDING_TEXT}`;

/** An invoice by its number: "the invoice (number pending from Tally)" while the sale waits for Tally's number. */
export const invoiceText = (invoiceNo: string | null | undefined): string => invoiceNo || `the invoice ${NUMBER_PENDING_TEXT}`;

/**
 * Who numbers a series of this company (TallyNumberingReaderService, tally-sync's v_tally_numbering). Read once per request, before the
 * transaction (another database, never under a row lock). Without the reader (a service built by hand) it is UNKNOWN: the safe side,
 * the document is saved unnumbered. Only 'ERP' mints.
 */
export function seriesNumberedBy(reader: Pick<TallyNumberingReaderService, 'numberedBy'> | undefined, companyId: string, seriesKey: string): Promise<NumberedBy> {
  return reader ? reader.numberedBy(companyId, seriesKey) : Promise.resolve('UNKNOWN');
}
