import { UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { financialYearLabel } from './date.util';
import { CREDIT_NOTE_PREFIXES, DOC_NO_MAX_LENGTH, DOCUMENT_SERIES, ERROR_CODES } from '../constants/business.constants';

/**
 * Issues the next number of a yearly series for one company, e.g. CMD-00004/26-27, on the document_sequences row. The
 * statement takes the row's lock until the transaction ends, so a rollback leaves no gap. Take it before the office cash
 * book's lock, always in that order, so two transactions can never wait on each other.
 */
export async function nextYearlyNo(tx: Prisma.TransactionClient, series: string, companyId: string): Promise<string> {
  const fy = financialYearLabel();
  const key = `${series}:${companyId}:${fy}`;
  const rows = await tx.$queryRaw<{ issued: number }[]>`
    INSERT INTO document_sequences (key, "lastValue", "highestIssued", "updatedAt")
    VALUES (${key}, 1, 1, now() AT TIME ZONE 'UTC')
    ON CONFLICT (key) DO UPDATE
      SET "lastValue" = document_sequences."lastValue" + 1,
          "highestIssued" = document_sequences."lastValue" + 1,
          "updatedAt" = now() AT TIME ZONE 'UTC'
    RETURNING "lastValue" AS issued`;
  return `${series}-${String(rows[0].issued).padStart(5, '0')}/${fy}`;
}

/**
 * The next credit note number, e.g. CTL/CN-281/26-27: yearly per company and never zero-filled, on the same row-locked counter,
 * so a transaction that fails leaves no gap. Called only when a note is issued. Take it before the bills and the book. A number
 * past the 16 characters of Rule 46(b) is refused here, because the IRP and the return would refuse it anyway: the note keeps waiting.
 */
export async function nextCreditNoteNo(tx: Prisma.TransactionClient, companyId: string, at: Date = new Date()): Promise<string> {
  const fy = financialYearLabel(at);
  const key = `${DOCUMENT_SERIES.CREDIT_NOTE}:${companyId}:${fy}`;
  const rows = await tx.$queryRaw<{ issued: number }[]>`
    INSERT INTO document_sequences (key, "lastValue", "highestIssued", "updatedAt")
    VALUES (${key}, 1, 1, now() AT TIME ZONE 'UTC')
    ON CONFLICT (key) DO UPDATE
      SET "lastValue" = document_sequences."lastValue" + 1,
          "highestIssued" = document_sequences."lastValue" + 1,
          "updatedAt" = now() AT TIME ZONE 'UTC'
    RETURNING "lastValue" AS issued`;
  const no = `${CREDIT_NOTE_PREFIXES[companyId] ?? `${companyId}/CN`}-${rows[0].issued}/${fy}`;
  if (no.length > DOC_NO_MAX_LENGTH) {
    throw new UnprocessableEntityException({ error: ERROR_CODES.DOC_NO_TOO_LONG, message: `Credit note number ${no} is longer than the ${DOC_NO_MAX_LENGTH} characters a tax document number may have.` });
  }
  return no;
}
