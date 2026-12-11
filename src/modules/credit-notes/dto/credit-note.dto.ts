import { applyDecorators } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CreditNoteKind, CreditNoteReason, CreditNoteStatus } from '@prisma/client';
import { BusinessDate, CsvIn, Cursor, FilterId, SAFE_ID, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { TallyAmount, TallyBringInDto, TallyId } from '../../../common/dto/tally-bring-in.dto';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Idempotency key: the caller makes one per action and sends the same one on a retry. A repeat returns the first result. */
const RequestKey = () => applyDecorators(IsString(), IsNotEmpty(), MaxLength(64), Matches(SAFE_ID, { message: 'sourceRequestId contains invalid characters' }));
const OptionalText = (max = 500) => applyDecorators(IsOptional(), trimmed(), IsString(), MaxLength(max));
const RequiredText = (max = 500) => applyDecorators(trimmed(), IsString(), IsNotEmpty(), MaxLength(max));
const Money = () => applyDecorators(IsOptional(), Type(() => Number), IsNumber({ maxDecimalPlaces: 2 }), Min(0), Max(9999999999));
const Rate = () => applyDecorators(IsOptional(), Type(() => Number), IsNumber({ maxDecimalPlaces: 4 }), Min(0), Max(9999999999));
const Quantity = () => applyDecorators(IsOptional(), Type(() => Number), IsNumber({ maxDecimalPlaces: 3 }), Min(0), Max(9999999));

export const MAX_CREDIT_NOTE_LINES = 200;

/**
 * A line of a note WITH reference: always an invoice line (0.2.0 D2-52). A note without reference has no lines: an item, a
 * quantity or a rate typed with no invoice is gone, because goods and GST must name their invoice.
 */
export class CreditNoteLineDto {
  // The invoice line
  @FilterId()
  orderItemId?: string;

  // Goods returned; the rate is the invoice's
  @Quantity()
  qty?: number;

  // A value-only line (price correction): the taxable value, before GST
  @Money()
  value?: number;
}

/** The note itself, without the key: what /preview takes. */
export class CreditNotePreviewDto {
  @IsIn(Object.values(CreditNoteKind))
  kind: CreditNoteKind;

  @IsIn(Object.values(CreditNoteReason))
  reason: CreditNoteReason;

  // Required when the reason is OTHER
  @OptionalText()
  note?: string;

  // GOODS_RETURN, PRICE_CORRECTION
  @FilterId()
  orderId?: string;

  // ON_ACCOUNT (without reference)
  @FilterId()
  customerId?: string;

  // ON_ACCOUNT (without reference): the amount taken off the customer's balance. No GST is added to it
  @Money()
  amount?: number;

  @IsOptional()
  @IsBoolean()
  refundCash?: boolean;

  // GOODS_RETURN, PRICE_CORRECTION: at least one invoice line (buildNote, 400 LINE_REQUIRED). ON_ACCOUNT: none (409 GOODS_NEED_INVOICE)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_CREDIT_NOTE_LINES)
  @ValidateNested({ each: true })
  @Type(() => CreditNoteLineDto)
  lines?: CreditNoteLineDto[];
}

export class RaiseCreditNoteDto extends CreditNotePreviewDto {
  @RequestKey()
  sourceRequestId: string;
}

export class ApproveCreditNoteDto {
  @RequestKey()
  sourceRequestId: string;

  @OptionalText()
  note?: string;
}

export class RejectCreditNoteDto {
  @RequestKey()
  sourceRequestId: string;

  @RequiredText()
  note: string;
}

export class SetOffCreditDto {
  @RequestKey()
  sourceRequestId: string;

  // Default: everything left on account
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  amount?: number;

  // Default: oldest bills first
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ArrayUnique()
  @IsString({ each: true })
  @Matches(SAFE_ID, { each: true, message: 'billIds contains invalid characters' })
  billIds?: string[];
}

export class ReverseCreditNoteDto {
  @RequestKey()
  sourceRequestId: string;

  @RequiredText()
  reason: string;
}

export const CREDIT_NOTE_SORT_COLUMNS = ['createdAt', 'issuedAt', 'total'] as const;

/**
 * The return flag (customer:return_flag_ack): goods credited that the godown found not received.
 *   OPEN: an issued note whose return the godown signed off with goods not received (goodsStage NOT_RECEIVED), and nobody
 *         has acknowledged it yet. A reversed note is left out: its credit is undone, so nothing is owed for the goods.
 *   ACKNOWLEDGED: goods not received, and the flag was acknowledged (flagAckAt set), whatever the note's status since.
 */
export const CREDIT_NOTE_FLAGS = ['OPEN', 'ACKNOWLEDGED'] as const;
export type CreditNoteFlag = (typeof CREDIT_NOTE_FLAGS)[number];

/**
 * Every filter goes with createdAt (the default). issuedAt and total sort the whole list, or an order's notes: with a status, kind,
 * customerId, flag or dates they are 400 SORT_NOT_SUPPORTED. issuedFrom and issuedTo sort the list by issuedAt, and then go with
 * every filter but flag: what is read is bounded by those days.
 */
export class ListCreditNotesQueryDto extends PaginationQueryDto {
  // Over the note's number and its invoice's number
  @SearchText()
  search?: string;

  @CsvIn(Object.values(CreditNoteStatus))
  status?: CreditNoteStatus[];

  @CsvIn(Object.values(CreditNoteKind))
  kind?: CreditNoteKind[];

  @FilterId()
  customerId?: string;

  @FilterId()
  orderId?: string;

  // Where Tally has it: there with its number, cancelled there, or deleted there (REMOVED)
  @IsOptional()
  @IsIn(['IN_TALLY', 'CANCELLED', 'REMOVED'])
  tally?: 'IN_TALLY' | 'CANCELLED' | 'REMOVED';

  // The supervisor's queue: flag=OPEN lists goods credited but neither received nor acknowledged (CREDIT_NOTE_FLAGS)
  @IsOptional()
  @IsIn(CREDIT_NOTE_FLAGS)
  flag?: CreditNoteFlag;

  // Business dates, on createdAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Business dates, on issuedAt (a note not issued yet is in none)
  @BusinessDate()
  issuedFrom?: string;

  @BusinessDate()
  issuedTo?: string;

  // Default: createdAt; issuedAt with issuedFrom or issuedTo
  @SortBy(CREDIT_NOTE_SORT_COLUMNS)
  sortBy?: (typeof CREDIT_NOTE_SORT_COLUMNS)[number];

  @SortOrder()
  sortOrder?: 'asc' | 'desc';

  // Keyset: the previous page's nextCursor, instead of page (AGENT.md §3.3)
  @Cursor()
  cursor?: string;
}

export class CreditableInvoicesQueryDto extends PaginationQueryDto {
  // Over the invoice number, the order number and the customer's name
  @SearchText()
  search?: string;

  @FilterId()
  customerId?: string;

  // Business dates, on invoicedAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Keyset on (invoicedAt, id), newest first: the previous page's nextCursor, instead of page
  @Cursor()
  cursor?: string;
}

// ---------------------------------------------------------------------------
// Stage 3: bring-in from Tally (tally-bring-in-contract.md). tally-sync-service resolves the party and stock items to ids
// ---------------------------------------------------------------------------

export class TallyCreditNoteLineDto {
  @TallyId('itemId')
  itemId: string;

  // Goods returned. Against an invoice the rate is the invoice's; on account it comes from Tally
  @Quantity()
  qty?: number;

  @Rate()
  rate?: number;

  // A value-only line (on account): the taxable value, before GST
  @Money()
  value?: number;
}

/** POST /receivables/credit-notes/tally-bring-in: issued at once with Tally's number, no approval, no IRN. */
export class TallyCreditNoteDto extends TallyBringInDto {
  @TallyId('customerId')
  customerId: string;

  // Tally's note number, kept: the CN series continues after it
  @RequiredText(50)
  cnNo: string;

  // The invoice Tally sets the note against (Agst Ref), or null when it is on account
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  invoiceNo: string | null;

  // Item lines. None at all: a financial note in Tally (party against a ledger), brought in as a note without reference when
  // it names no invoice (0.2.0 D2-52); item lines with no invoice are refused, as goods and GST must name their invoice
  @IsDefined()
  @IsArray()
  @ArrayMaxSize(MAX_CREDIT_NOTE_LINES)
  @ValidateNested({ each: true })
  @Type(() => TallyCreditNoteLineDto)
  lines: TallyCreditNoteLineDto[];

  // The note's total in Tally: the ERP's arithmetic must come to the same
  @TallyAmount()
  tallyTotal: number;
}
