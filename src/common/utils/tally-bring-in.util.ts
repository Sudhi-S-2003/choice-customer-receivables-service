import { BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../constants/business.constants';
import { RequestUser } from '../decorators/current-user.decorator';
import { TallyBringInDto } from '../dto/tally-bring-in.dto';
import { businessDate, isRealDate } from './date.util';

/** What an applied step answers, and what a dry run answers (tally-bring-in-contract.md, Request Shapes). */
export type BringInResult = { docId: string; docNo: string } | { ok: true; docId?: string; docNo?: string };

/** The origin columns every brought-in document stores. */
export interface TallyOriginColumns {
  tallyMasterId: number;
  tallyVoucherNo: string | null;
  tallyBroughtInAt: Date;
  tallyBroughtInBy: string;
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
 * When the document happened: the voucher's date. Today uses the current time; an earlier (or later) date uses 12:00 IST
 * on that day, so it lands on that business day whatever the timezone arithmetic.
 */
export function voucherAt(voucherDate: string, now: Date = new Date()): Date {
  if (!isRealDate(voucherDate)) {
    throw new BadRequestException({ error: ERROR_CODES.INVALID_DATE, message: `${voucherDate} is not a real date.` });
  }
  return voucherDate === businessDate(now) ? now : new Date(`${voucherDate}T06:30:00.000Z`);
}

export function originColumns(dto: TallyBringInDto, user: RequestUser, now: Date = new Date()): TallyOriginColumns {
  return {
    tallyMasterId: dto.tallyOrigin.masterId,
    tallyVoucherNo: dto.tallyOrigin.voucherNo?.trim() || null,
    tallyBroughtInAt: now,
    tallyBroughtInBy: user.id,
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

/**
 * The shape of every owner step: a repeat of sourceRequestId returns the first result (a dry run of a step already applied
 * passes, so Bring into the app again resumes after it); otherwise `apply` runs one transaction and calls `endIfDry()` as its
 * last statement, which rolls the dry run back. A refusal leaves as 409 BRING_IN_REFUSED.
 */
export async function runBringIn<T>(
  dryRun: boolean,
  find: () => Promise<T | null>,
  apply: (endIfDry: () => void) => Promise<T>,
  doc: (row: T) => { docId: string; docNo: string },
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
    if (isUniqueOn(err, 'sourceRequestId')) {
      const winner = await find();
      if (winner) return answer(winner);
    }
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
