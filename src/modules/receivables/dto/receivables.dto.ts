import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEnum,
  IsIn,
  IsNumber,
  IsArray,
  IsDateString,
  ArrayMinSize,
  ArrayUnique,
  ValidateNested,
  Min,
  Max,
  ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CustomerChannel, CustomerType, TenderMode } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, CsvIn, FilterId, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { RECEIPT_CONTEXT } from '../../../common/constants/business.constants';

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

  @IsOptional()
  @IsDateString()
  chequeDate?: string;

  @IsOptional()
  @IsString()
  photoUrl?: string; // Cheque photo captured by driver or collector
}

export class RecordCollectionDto {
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

export class ListReceiptsQueryDto extends PaginationQueryDto {
  @FilterId()
  customerId?: string;

  @FilterId()
  orderId?: string;

  @FilterId()
  tripId?: string;

  // One value or a comma-separated list
  @CsvIn(Object.values(RECEIPT_CONTEXT))
  context?: string[];

  // Business dates on createdAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Default: createdAt descending
  @SortBy(RECEIPT_SORT_COLUMNS)
  sortBy?: string;

  @SortOrder()
  sortOrder?: 'asc' | 'desc';
}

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

  // Default: currentOutstanding descending
  @SortBy(RECEIVABLES_SORT_COLUMNS)
  sortBy?: string;

  @SortOrder()
  sortOrder?: 'asc' | 'desc';
}
