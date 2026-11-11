import { applyDecorators } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsBoolean, IsDefined, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { SAFE_ID } from './list-query';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A Tally amount: two decimals, above zero. */
export const TallyAmount = () => applyDecorators(Type(() => Number), IsNumber({ maxDecimalPlaces: 2 }), Min(0.01), Max(9999999999));

/** An id resolved by tally-sync-service from a Tally name. */
export const TallyId = (field: string) =>
  applyDecorators(IsString(), IsNotEmpty(), MaxLength(64), Matches(SAFE_ID, { message: `${field} contains invalid characters` }));

/** The Tally voucher a brought-in document comes from (tally-bring-in-contract.md, Request Shapes). */
export class TallyOriginDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  masterId: number;

  // Tally's voucher number, or null when the voucher has none
  @IsOptional()
  @IsString()
  @MaxLength(100)
  voucherNo: string | null;

  // The voucher's date: today uses the current time, an earlier date 12:00 IST on that day
  @IsString()
  @Matches(ISO_DATE, { message: 'voucherDate must be YYYY-MM-DD' })
  voucherDate: string;
}

/**
 * What every owner route of Stage 3 takes. tally-sync-service first calls each step with dryRun: true (every rule checked,
 * nothing kept), then applies them in order. sourceRequestId is "tally-bring-in:<differenceId>:<step>", unique per company:
 * a repeat returns the first result.
 */
export class TallyBringInDto {
  @IsBoolean()
  dryRun: boolean;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  @Matches(SAFE_ID, { message: 'sourceRequestId contains invalid characters' })
  sourceRequestId: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => TallyOriginDto)
  tallyOrigin: TallyOriginDto;
}
