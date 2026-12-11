import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEnum,
  IsIn,
  IsNumber,
  IsArray,
  IsBoolean,
  ArrayMinSize,
  ArrayUnique,
  ValidateNested,
  Min,
  Max,
  ArrayMaxSize,
  MaxLength,
  Matches,
  MinLength,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { AGE_BUCKETS, AgeBucket } from '../../customers/ageing.util';
import { CustomerChannel, CustomerType, TenderMode } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, CsvIn, Cursor, FilterId, SAFE_ID, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { RECEIPT_CONTEXT } from '../../../common/constants/business.constants';
import { TallyAmount, TallyBringInDto, TallyId } from '../../../common/dto/tally-bring-in.dto';

export const ALLOCATION_STRATEGIES = ['OLDEST_FIRST', 'SELECTED'] as const;
export type AllocationStrategy = (typeof ALLOCATION_STRATEGIES)[number];

export class PaymentComponentDto {
  @IsEnum(TenderMode)
  mode: TenderMode;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  amount: number;

  @IsOptional()
  @IsString()
  reference?: string; // UTR / NEFT ref / cheque number / card approval code

  @IsOptional()
  @IsString()
  bankName?: string;

  @BusinessDate()
  chequeDate?: string;

  @IsOptional()
  @IsString()
  photoUrl?: string; // Cheque photo captured by driver or collector
}

export class RecordCollectionDto {
  // The form's own id for this payment (0.2.0 F7): a repeat after a lost reply returns the receipt already made, never a second
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'sourceRequestId contains invalid characters' })
  sourceRequestId?: string;

  @IsString()
  @IsNotEmpty()
  customerId: string;

  @IsIn(ALLOCATION_STRATEGIES)
  allocation: AllocationStrategy;

  // Required (>= 1) when allocation is SELECTED
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ArrayUnique()
  @IsString({ each: true })
  billIds?: string[];

  @IsArray()
  @ArrayMaxSize(20)
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PaymentComponentDto)
  components: PaymentComponentDto[];

  // Notes handed over; anything above the cash part is change
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  cashTendered?: number;
}

export class CounterSaleReceiptDto {
  @IsString()
  @IsNotEmpty()
  customerId: string;

  @IsString()
  @IsNotEmpty()
  orderId: string;

  // Invoice value being settled; tendered cash above this is returned as change
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  amount: number;

  @IsArray()
  @ArrayMaxSize(20)
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PaymentComponentDto)
  components: PaymentComponentDto[];
}

export const RECEIPT_SORT_COLUMNS = ['createdAt', 'receiptNo'] as const;
export const RECEIVABLES_SORT_COLUMNS = ['currentOutstanding', 'name'] as const;

/**
 * Every filter goes with createdAt (the default). receiptNo sorts the whole list, an order's receipts or a trip's: with a customerId,
 * a context, tally, a search or dates it is 400 SORT_NOT_SUPPORTED (the numbers follow the time anyway).
 */
export class ListReceiptsQueryDto extends PaginationQueryDto {
  // Over the receipt's number and its customer's name and code. One that matches many customers also needs a customerId, an orderId, a
  // tripId or `from`: alone it is 400 SEARCH_TOO_BROAD
  @SearchText()
  search?: string;

  @FilterId()
  customerId?: string;

  @FilterId()
  orderId?: string;

  @FilterId()
  tripId?: string;

  // One value or a comma-separated list
  @CsvIn(Object.values(RECEIPT_CONTEXT))
  context?: string[];

  // Where Tally has it: there with its number, cancelled there, or deleted there (REMOVED)
  @IsOptional()
  @IsIn(['IN_TALLY', 'CANCELLED', 'REMOVED'])
  tally?: 'IN_TALLY' | 'CANCELLED' | 'REMOVED';

  // Business dates on createdAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Default: createdAt descending
  @SortBy(RECEIPT_SORT_COLUMNS)
  sortBy?: (typeof RECEIPT_SORT_COLUMNS)[number];

  @SortOrder()
  sortOrder?: 'asc' | 'desc';

  // Keyset: the previous page's nextCursor, instead of page (AGENT.md §3.3)
  @Cursor()
  cursor?: string;
}

/**
 * `cursor` is the way through the customers, `page` the first pages. A customerType, channel or ownerId goes with what is owed (the
 * default order): by name it is 400 SORT_NOT_SUPPORTED.
 */
export class ReceivablesOverviewQueryDto extends PaginationQueryDto {
  @SearchText()
  search?: string; // Matches customer name or code

  @IsOptional()
  @IsEnum(CustomerType)
  customerType?: CustomerType;

  @IsOptional()
  @IsEnum(CustomerChannel)
  channel?: CustomerChannel;

  // A collection owner id, or UNASSIGNED for customers with no owner
  @FilterId()
  ownerId?: string;

  // Customers with an open bill in this age bucket (one value or a comma-separated list: any of them), by days past the
  // due date as ageing.util.ts counts them: CURRENT (not yet due), D0_7, D8_15, D16_30, D30_PLUS
  @CsvIn(AGE_BUCKETS.map((b) => b.key))
  bucket?: AgeBucket[];

  // true: customers with an open bill past its due date (overdueAmount > 0); false: customers with none. A query string
  // always arrives as text
  @IsOptional()
  @Transform(({ obj, key }) => (obj[key] === 'true' ? true : obj[key] === 'false' ? false : obj[key]))
  @IsBoolean()
  overdue?: boolean;

  // A deactivated customer (M3) is in the page and the filtered summary while its balance is above zero (row active: false);
  // one that owes nothing only when this is true. The whole book's summary counts every customer
  @IsOptional()
  @Transform(({ obj, key }) => (obj[key] === 'true' ? true : obj[key] === 'false' ? false : obj[key]))
  @IsBoolean()
  includeInactive?: boolean;

  // Default: currentOutstanding descending
  @SortBy(RECEIVABLES_SORT_COLUMNS)
  sortBy?: (typeof RECEIVABLES_SORT_COLUMNS)[number];

  @SortOrder()
  sortOrder?: 'asc' | 'desc';

  // Keyset: the previous page's nextCursor, instead of page. Its answer has no summary and no filtered figures (both null)
  @Cursor()
  cursor?: string;
}

// ---------------------------------------------------------------------------
// Stage 3: bring-in from Tally (tally-bring-in-contract.md). tally-sync-service resolves the party and banks to ids
// ---------------------------------------------------------------------------

export class TallyReceiptAllocationDto {
  // The bill's reference as Tally names it (Agst Ref): the invoice number, or an opening bill's reference
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  billRef: string;

  @TallyAmount()
  amount: number;
}

export const TALLY_TENDER_MODES = [TenderMode.CASH, TenderMode.BANK] as const;

export class TallyReceiptTenderDto {
  // CASH: the office cash ledger; BANK: a bank ledger on the list
  @IsIn(TALLY_TENDER_MODES)
  mode: (typeof TALLY_TENDER_MODES)[number];

  @FilterId()
  bankId?: string;

  @TallyAmount()
  amount: number;
}

/** POST /receivables/tally-bring-in/receipt: a collection receipt entered in Tally, Agst Ref only. */
export class TallyReceiptDto extends TallyBringInDto {
  @TallyId('customerId')
  customerId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => TallyReceiptAllocationDto)
  allocations: TallyReceiptAllocationDto[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TallyReceiptTenderDto)
  tenders: TallyReceiptTenderDto[];
}

/** POST /receivables/receipts/:id/reverse (0.2.0 piece 13a): the receipt's undo, with its reason (the number is kept). */
export class ReverseReceiptDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason: string;
}
