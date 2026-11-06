import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsObject,
  IsArray,
  ArrayMinSize,
  ArrayUnique,
  ValidateIf,
  ValidateNested,
  Matches,
  Min,
  Max,
  ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';

export type DenominationMap = Record<string, number>; // { "500": 4, "200": 5 } note value -> count

const BUSINESS_DATE = /^\d{4}-\d{2}-\d{2}$/;

export class CounterDayQueryDto {
  @IsOptional()
  @Matches(BUSINESS_DATE, { message: 'date must be in YYYY-MM-DD format' })
  date?: string;
}

export class OpenCounterDto {
  // Absent: today. A past day may be opened; a day to come may not
  @IsOptional()
  @Matches(BUSINESS_DATE, { message: 'date must be in YYYY-MM-DD format' })
  date?: string;

  @IsObject()
  denominations: DenominationMap;
}

export class DriverHandoverDto {
  @IsString()
  @IsNotEmpty()
  tripId: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  amount: number;

  // Required when the amount differs from what was collected
  @IsOptional()
  @IsString()
  note?: string;
}

// By trip, billing confirming a trip's collector. Without one, a field collector's old-bill cash, by its receipts
export class CollectorHandoverDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  tripId?: string;

  @ValidateIf((o) => !o.tripId)
  @IsString()
  @IsNotEmpty()
  collectorId?: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  amount: number;

  @ValidateIf((o) => !o.tripId)
  @IsArray()
  @ArrayMaxSize(5000)
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsString({ each: true })
  receiptIds?: string[];

  // Required when the amount differs from what the collector received
  @IsOptional()
  @IsString()
  note?: string;
}

export class CounterExpenseDto {
  @IsString()
  @IsNotEmpty()
  note: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  amount: number;
}

export class CloseCounterDto {
  // Absent: today. A past day may be closed; a day to come may not
  @IsOptional()
  @Matches(BUSINESS_DATE, { message: 'date must be in YYYY-MM-DD format' })
  date?: string;

  @IsObject()
  floatDenominations: DenominationMap; // ₹4,000 float set aside in the drawer reserve

  @IsObject()
  denominations: DenominationMap; // Collected cash handed to the MD

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CounterExpenseDto)
  expenses?: CounterExpenseDto[];

  // Required when the count differs from what the books expect
  @IsOptional()
  @IsString()
  notes?: string;
}
