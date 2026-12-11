import { BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { Prisma, RecordOrigin } from '@prisma/client';
import { ERROR_CODES } from '../constants/business.constants';
import { RequestUser } from '../decorators/current-user.decorator';
import { TallyBringInDto } from '../dto/tally-bring-in.dto';
import { BUSINESS_ZONE, businessDateOf, isRealDate } from './date.util';
import { heldYearlyNo, keepYearlyNo } from './document-sequence.util';

/** What an applied step answers, and what a dry run answers (tally-bring-in-contract.md, Request Shapes). */
// docNo is Tally's number, or null when the voucher has none in Tally (0.2.0 step 4-4: kept without one, never minted)
export type BringInResult = { docId: string; docNo: string | null } | { ok: true; docId?: string; docNo?: string | null };

/** The origin columns every brought-in document stores: the Tally voucher's id, its text, when and who, and origin TALLY (D2-40). */
export interface TallyOriginColumns {
  tallyMasterId: number;
  tallyVoucherNo: string | null;
  tallyBroughtInAt: Date;
  tallyBroughtInBy: string;
  origin: RecordOrigin;
}

/** Thrown at the end of a dry run's transaction, so every rule ran on the real rows and nothing is kept. */
class DryRunRollback extends Error {
  constructor() {
    super('Tally bring-in dry run: rolled back');
  }
}

/** Codes that stay what they are: a client bug, not a business refusal. */
const NOT_A_REFUSAL = new Set<string>([ERROR_CODES.REQUEST_KEY_REUSED, ERROR_CODES.BRING_IN_REFUSED]);
const REFUSAL_STATUSES = new Set([400, 404, 409, 422]);

/** 409 BRING_IN_REFUSED, in plain words, with the reason code in details.reason. */
export function bringInRefused(reason: string, message: string, details: Record<string, unknown> = {}): ConflictException {
  return new ConflictException({ error: ERROR_CODES.BRING_IN_REFUSED, message, details: { reason, ...details } });
}

/**
 * The owner's own refusal (OVER_RETURN, OFFICE_CASH_SHORT, BILL_NOT_OPEN...) as the contract's answer: 409 BRING_IN_REFUSED,
 * the same message, the original code in details.reason. A 5xx (another service down) stays what it is, so the step can be
 * sent again; so do REQUEST_KEY_REUSED and anything that is not an HttpException.
 */
export function asBringInRefusal(err: unknown): unknown {
  if (!(err instanceof HttpException) || !REFUSAL_STATUSES.has(err.getStatus())) return err;
  const body = err.getResponse();
  const res = typeof body === 'object' && body !== null ? (body as Record<string, any>) : { message: String(body) };
  const code = typeof res.error === 'string' ? res.error : 'REFUSED';
  if (NOT_A_REFUSAL.has(code)) return err;
  const message = Array.isArray(res.message) ? res.message.join(', ') : String(res.message ?? err.message);
  const details = typeof res.details === 'object' && res.details !== null && !Array.isArray(res.details) ? res.details : {};
  return bringInRefused(code, message, details);
}

/**
 * When the document happened: the voucher's date (contract: Dates). A voucher dated today keeps the current time; an earlier (or
 * later) date is 12:00 on that day in the business zone, worked out by Temporal, so it lands on that business day and stays
 * midday on a day of 23 or 25 hours.
 */
export function voucherInstant(voucherDate: string, now: Date = new Date(), zone: string = BUSINESS_ZONE): Date {
  if (!isRealDate(voucherDate)) {
    throw new BadRequestException({ error: ERROR_CODES.INVALID_DATE, message: `${voucherDate} is not a real date.` });
  }
  if (voucherDate === businessDateOf(now, zone)) return now;
  return new Date(Temporal.PlainDate.from(voucherDate).toZonedDateTime({ timeZone: zone, plainTime: '12:00' }).epochMilliseconds);
}

export function originColumns(dto: TallyBringInDto, user: RequestUser, now: Date = new Date()): TallyOriginColumns {
  return {
    tallyMasterId: dto.tallyOrigin.masterId,
    tallyVoucherNo: dto.tallyOrigin.voucherNo?.trim() || null,
    tallyBroughtInAt: now,
    tallyBroughtInBy: user.id,
    origin: RecordOrigin.TALLY, // D2-40: typed in Tally and brought in
  };
}

/** For audit text: "Tally voucher 12 (master id 4471)". */
export function tallyVoucherText(dto: TallyBringInDto): string {
  const no = dto.tallyOrigin.voucherNo?.trim();
  return `${no ? `Tally voucher ${no}` : 'a Tally voucher with no number'} (master id ${dto.tallyOrigin.masterId}, dated ${dto.tallyOrigin.voucherDate})`;
}

/** The refs every bring-in audit entry carries. */
export function tallyRefs(dto: TallyBringInDto) {
  return { fromTally: true, tallyMasterId: dto.tallyOrigin.masterId, tallyVoucherNo: dto.tallyOrigin.voucherNo ?? null, sourceRequestId: dto.sourceRequestId };
}

const isUniqueOn = (err: unknown, field: string) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && String(err.meta?.target).includes(field);

/** details.reason when Tally's number is already on a document of this book (the code order-sales and procurement use). */
export const NUMBER_USED = 'NUMBER_USED';

/** The audit line's note for a voucher Tally gave no number (0.2.0 step 4-4), as procurement's and inventory's bring-in say it. */
export const NO_NUMBER_NOTE = 'Tally gave it no number: kept without one';

/** Tally's number for the voucher, trimmed; null when it has none. */
export const tallyNumberOf = (dto: TallyBringInDto): string | null => dto.tallyOrigin.voucherNo?.trim() || null;

/** The document of this book already carrying a number, as the refusal names it. */
export type NumberHolder = { no: string; tallyMasterId: number | null } | null;

/** 409 BRING_IN_REFUSED NUMBER_USED: Tally's number is on a document of this book already. Never renumbered. */
export function tallyNumberUsed(label: string, no: string, holder: NumberHolder, dto: TallyBringInDto): ConflictException {
  const as = holder && holder.no !== no ? ` (as ${holder.no})` : '';
  const same = holder && holder.tallyMasterId === dto.tallyOrigin.masterId ? ', brought in from this same Tally voucher' : '';
  const what = holder ? `already has ${label} ${no}${as}${same}` : `gave ${label} number ${no} to another document at the same moment`;
  return bringInRefused(NUMBER_USED, `The app ${what}. Two documents cannot share a number: settle it in Tally, or resolve this with a note.`, { docNo: no, existing: holder?.no ?? null });
}

/**
 * S1-17: the number of a document brought in from Tally is Tally's, as for a sale (order-sales; compliance adopts it). On the
 * book's series (RCT, CMD, CTR, PCV) the series moves past it first (keepYearlyNo, under the series row's lock, where minting
 * takes it), then the book is read (`holder`, cancelled and reversed documents too): a number already there is refused
 * (NUMBER_USED), never renumbered. Another format is kept as issued and leaves the series alone. A voucher with no number in
 * Tally is kept without one (0.2.0 step 4-4): the number column stays null as Tally holds it, and the series is not touched. A
 * brought-in document is never sent back to Tally, so a number the book minted would only disagree with Tally (a null never
 * clashes on the unique key). `note` says which, for the audit line.
 */
export async function broughtInNo(
  tx: Prisma.TransactionClient,
  dto: TallyBringInDto,
  doc: { series: string; companyId: string; label: string },
  holder: (no: string) => Promise<NumberHolder>,
): Promise<{ no: string | null; note: string }> {
  const no = tallyNumberOf(dto);
  if (!no) return { no: null, note: NO_NUMBER_NOTE };
  // On the series the document holds the series' own spelling, so this one exact look-up finds the number however Tally spelt it
  const kept = await keepYearlyNo(tx, doc.series, doc.companyId, no);
  const held = await holder(kept.no);
  if (held) throw tallyNumberUsed(doc.label, no, held, dto);
  return { no: kept.no, note: kept.onSeries ? `Tally's number kept, the ${doc.series} series moved past it` : `Tally's number kept as issued (not on the ${doc.series} series)` };
}

/**
 * The shape of every owner step: a repeat of sourceRequestId returns the first result (a dry run of a step already applied
 * passes, so Bring into the app again resumes after it); otherwise `apply` runs one transaction and calls `endIfDry()` as its
 * last statement, which rolls the dry run back. A refusal leaves as 409 BRING_IN_REFUSED. `clash` names the document's number
 * column: a unique clash there is the same step's winner, else NUMBER_USED.
 */
export async function runBringIn<T>(
  dryRun: boolean,
  find: () => Promise<T | null>,
  apply: (endIfDry: () => void) => Promise<T>,
  doc: (row: T) => { docId: string; docNo: string | null },
  clash?: { field: string; series: string; label: string; dto: TallyBringInDto; holder: (no: string) => Promise<NumberHolder> },
): Promise<BringInResult> {
  const answer = (row: T): BringInResult => (dryRun ? { ok: true, ...doc(row) } : doc(row));
  const repeat = await find();
  if (repeat) return answer(repeat);
  try {
    return doc(
      await apply(() => {
        if (dryRun) throw new DryRunRollback();
      }),
    );
  } catch (err) {
    if (err instanceof DryRunRollback) return { ok: true };
    const numberTaken = !!clash && isUniqueOn(err, clash.field);
    // A number refused may be this request's own document, saved a moment before by a repeat of it (it waited at the series' lock)
    const reason = err instanceof ConflictException ? (err.getResponse() as { details?: { reason?: string } }).details?.reason : undefined;
    const refusedNo = reason === NUMBER_USED || reason === ERROR_CODES.CREDIT_NOTE_NUMBER_USED;
    if (numberTaken || refusedNo || isUniqueOn(err, 'sourceRequestId')) {
      const winner = await find();
      if (winner) return answer(winner);
    }
    // `clash`: another document took Tally's number at the same moment (a number not on the series takes no lock)
    const no = numberTaken ? tallyNumberOf(clash!.dto) : null;
    if (no) throw tallyNumberUsed(clash!.label, no, await clash!.holder(heldYearlyNo(clash!.series, no)), clash!.dto);
    throw asBringInRefusal(err);
  }
}

/** The same sourceRequestId on a different request is a client bug, not a retry. */
export function assertSameBringIn<T>(same: boolean, row: T): T {
  if (!same) {
    throw new ConflictException({ error: ERROR_CODES.REQUEST_KEY_REUSED, message: 'This sourceRequestId was already used for a different request.' });
  }
  return row;
}
