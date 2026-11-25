import { applyDecorators } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { ContraType, PettyVoucherStatus } from '@prisma/client';
import { BusinessDate, CsvIn, Cursor, FilterId, SAFE_ID } from '../../../common/dto/list-query';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { TallyAmount, TallyBringInDto, TallyId } from '../../../common/dto/tally-bring-in.dto';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Idempotency key: the caller makes one per action and sends the same one on a retry. A repeat returns the first result. */
const RequestKey = () =>
  applyDecorators(IsString(), IsNotEmpty(), MaxLength(64), Matches(SAFE_ID, { message: 'sourceRequestId contains invalid characters' }));

const Amount = () => applyDecorators(Type(() => Number), IsNumber({ maxDecimalPlaces: 2 }), Min(0.01), Max(9999999999));
const OptionalText = (max = 500) => applyDecorators(IsOptional(), trimmed(), IsString(), MaxLength(max));
const RequiredText = (max = 500) => applyDecorators(trimmed(), IsString(), IsNotEmpty(), MaxLength(max));

export class CashToMdDto {
  @RequestKey()
  sourceRequestId: string;

  @Amount()
  amount: number;

  @OptionalText()
  note?: string;
}

export class ContraDto {
  @RequestKey()
  sourceRequestId: string;

  @IsIn(Object.values(ContraType))
  type: ContraType;

  @Amount()
  amount: number;

  // A deposit uses only toBankId, a withdrawal only fromBankId, bank to bank both
  @FilterId()
  fromBankId?: string | null;

  @FilterId()
  toBankId?: string | null;

  @OptionalText(200)
  reference?: string;

  @OptionalText()
  note?: string;
}

export class RaisePettyDto {
  @RequestKey()
  sourceRequestId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'headId contains invalid characters' })
  headId: string;

  @RequiredText(200)
  paidTo: string;

  @Amount()
  amount: number;

  @OptionalText()
  note?: string;
}

export class ApprovePettyDto {
  @RequestKey()
  sourceRequestId: string;

  @OptionalText()
  note?: string;
}

export class RejectPettyDto {
  @RequestKey()
  sourceRequestId: string;

  @RequiredText()
  note: string;
}

export class ReverseVoucherDto {
  @RequestKey()
  sourceRequestId: string;

  @RequiredText()
  reason: string;
}

// Without id it adds to the list. With id it renames or switches off that row
export class SaveListItemDto {
  @RequestKey()
  sourceRequestId: string;

  @FilterId()
  id?: string;

  @RequiredText(120)
  name: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

/** Longest Tally ledger or group name taken; the opening import's account column has the same limit. */
export const MAX_TALLY_NAME_LENGTH = 200;
/** Printable text only: Tally receives it inside XML, and a control character there breaks the import. */
export const TALLY_NAME = /^[^\u0000-\u001f\u007f]+$/;

// Left out keeps what is there; null or blank clears it; text sets it, trimmed
const TallyText = (field: string) =>
  applyDecorators(
    Transform(({ value }) => (typeof value === 'string' ? value.trim() || null : value)),
    IsOptional(),
    IsString(),
    MaxLength(MAX_TALLY_NAME_LENGTH),
    Matches(TALLY_NAME, { message: `${field} holds a character Tally cannot take` }),
  );

/** PUT /office-cash/banks: the Tally ledger a Contra posts to. It can hold an account number, so logs carry it masked. */
export class SaveBankDto extends SaveListItemDto {
  @TallyText('tallyName')
  tallyName?: string | null;
}

/** PUT /office-cash/heads: the Tally ledger a petty voucher debits, and the Tally group it sits under. */
export class SaveHeadDto extends SaveListItemDto {
  @TallyText('tallyName')
  tallyName?: string | null;

  @TallyText('group')
  group?: string | null;
}

// ---------------------------------------------------------------------------
// Stage 3: bring-in from Tally (tally-bring-in-contract.md). tally-sync-service resolves the Tally ledgers to these ids
// ---------------------------------------------------------------------------

/** POST /office-cash/tally-bring-in/md: a Payment to the MD's ledger from the office cash ledger, entered in Tally. */
export class TallyMdDto extends TallyBringInDto {
  @TallyAmount()
  amount: number;
}

/** POST /office-cash/tally-bring-in/petty: a Payment to an expense head from the office cash ledger, entered in Tally. */
export class TallyPettyDto extends TallyBringInDto {
  @TallyId('headId')
  headId: string;

  @TallyAmount()
  amount: number;
}

/** POST /office-cash/tally-bring-in/contra: deposit (toBankId), withdrawal (fromBankId) or bank to bank (both). */
export class TallyContraDto extends TallyBringInDto {
  @IsIn(Object.values(ContraType))
  type: ContraType;

  @FilterId()
  fromBankId?: string | null;

  @FilterId()
  toBankId?: string | null;

  @TallyAmount()
  amount: number;
}

export const CASH_LINE_DIRECTIONS = ['IN', 'OUT'] as const;

/** POST /office-cash/tally-bring-in/cash-line: one FROM_TALLY line, for another owner's document (a cash supplier payment). */
export class TallyCashLineDto extends TallyBringInDto {
  @IsIn(CASH_LINE_DIRECTIONS)
  direction: (typeof CASH_LINE_DIRECTIONS)[number];

  @TallyAmount()
  amount: number;

  // The other owner's document number, e.g. PAY-00012/26-27
  @RequiredText(100)
  ref: string;

  // Shown on the book, e.g. "Payment to Kerala Dairy entered in Tally". Bank names are masked before it is saved
  @RequiredText(300)
  narration: string;
}

/** GET /office-cash/entries: a book read newest first, so a cursor and no page numbers (AGENT.md §3.3). */
export class OfficeCashEntriesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 25;

  // Business dates, on `at` (when the line was posted). The balances are the book's own, whatever the dates
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // The previous page's nextCursor, sent with the same dates, or GET /office-cash's
  @Cursor()
  cursor?: string;
}

/** GET /office-cash/cash-to-md and /office-cash/contra: every voucher, newest first, by page or cursor on (createdAt, id). */
export class OfficeCashVouchersQueryDto extends PaginationQueryDto {
  // Business dates, on createdAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Keyset: the previous page's nextCursor, instead of page (AGENT.md §3.3)
  @Cursor()
  cursor?: string;
}

/** GET /office-cash/petty: the same, and by status (one or several). */
export class PettyVouchersQueryDto extends OfficeCashVouchersQueryDto {
  @CsvIn(Object.values(PettyVoucherStatus))
  status?: PettyVoucherStatus[];
}
