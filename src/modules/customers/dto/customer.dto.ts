import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEnum,
  IsIn,
  IsEmail,
  IsNumber,
  IsInt,
  IsArray,
  IsBoolean,
  ArrayMinSize,
  ArrayMaxSize,
  MinLength,
  MaxLength,
  Min,
  Max,
  Matches,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import { isValidGstin } from '../../../common/utils/gstin.util';
import { Transform, Type } from 'class-transformer';

/** Trimmed and lower-cased; blank is undefined. Any other value is left for the validator to refuse. */
export const normaliseEmail = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() || undefined : value);
import { PartialType, OmitType } from '@nestjs/swagger';
import { CustomerChannel, CustomerType, Prisma, PriceLevel } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, Cursor, FilterId, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { COMPANIES, MAX_UNIT_PRICE, PRICE_LEVELS } from '../../../common/constants/business.constants';

export const CUSTOMER_SORT_COLUMNS = ['name', 'code', 'currentOutstanding', 'createdAt'] as const;
export const LEDGER_SORT_COLUMNS = ['dueDate', 'billDate'] as const;
export const OWNER_SORT_COLUMNS = ['name', 'tallyGroup'] as const;
export const CUSTOMER_PRICE_SORT_COLUMNS = ['updatedAt', 'itemId'] as const;

export class SearchCustomersQueryDto extends PaginationQueryDto {
  @SearchText()
  search?: string; // Matches name, code, phone, or GSTIN

  @IsOptional()
  @IsEnum(CustomerType)
  customerType?: CustomerType;

  @IsOptional()
  @IsEnum(CustomerChannel)
  channel?: CustomerChannel;

  // A collection owner id, or UNASSIGNED for customers with no owner
  @FilterId()
  ownerId?: string;

  // The company a sister ledger stands for (CTL or FS)
  @IsOptional()
  @IsIn(COMPANIES)
  sisterCompany?: string;

  // Default: name ascending
  @SortBy(CUSTOMER_SORT_COLUMNS)
  sortBy?: string;

  @SortOrder()
  sortOrder?: 'asc' | 'desc';
}

export class CustomerLedgerQueryDto extends PaginationQueryDto {
  @SearchText()
  search?: string; // Matches the bill reference

  @FilterId()
  orderId?: string;

  // Only bills past their due date. A query string always arrives as text
  @IsOptional()
  @Transform(({ obj, key }) => (obj[key] === 'true' ? true : obj[key] === 'false' ? false : obj[key]))
  @IsBoolean()
  overdue?: boolean;

  // Business dates on billDate
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Default: dueDate ascending (oldest debt first)
  @SortBy(LEDGER_SORT_COLUMNS)
  sortBy?: string;

  @SortOrder()
  sortOrder?: 'asc' | 'desc';

  // Continues the running ledger (entries) from the previous response's nextCursor. Open bills (items) stay on page
  @Cursor()
  cursor?: string;
}

export class ListOwnersQueryDto extends PaginationQueryDto {
  @SearchText()
  search?: string; // Matches name or Tally group

  @FilterId()
  staffUserId?: string;

  // Default: name ascending
  @SortBy(OWNER_SORT_COLUMNS)
  sortBy?: string;

  @SortOrder()
  sortOrder?: 'asc' | 'desc';
}

// Item names live in inventory-godown-service, so this list can neither search nor sort on them
export class ListCustomerPricesQueryDto extends PaginationQueryDto {
  @FilterId()
  itemId?: string;

  // Default: updatedAt, newest first
  @SortBy(CUSTOMER_PRICE_SORT_COLUMNS)
  sortBy?: string;

  @SortOrder()
  sortOrder?: 'asc' | 'desc';
}

export const MAX_BULK_OWNER_CUSTOMERS = 500;

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class UpdateCustomerChannelDto {
  @IsEnum(CustomerChannel)
  channel: CustomerChannel;

  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  reason: string;
}

export class RemoveCustomerPriceDto {
  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  reason: string;
}

// @IsNumber's maxDecimalPlaces throws on values JavaScript prints in exponent form (1e-7), which would be a 500
const isUnitPrice = (value: unknown) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value > 0 &&
  value <= MAX_UNIT_PRICE &&
  new Prisma.Decimal(value).decimalPlaces() <= 2;

export class SetCustomerPriceDto extends RemoveCustomerPriceDto {
  // The raw value: isUnitPrice below refuses text and true
  @Transform(({ obj, key }) => obj[key])
  @ValidateBy({
    name: 'isUnitPrice',
    validator: {
      validate: isUnitPrice,
      defaultMessage: () => `price must be a number above 0, with at most 2 decimals, up to ${MAX_UNIT_PRICE}`,
    },
  })
  price: number;
}

export class AssignCustomerOwnerDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_BULK_OWNER_CUSTOMERS)
  @IsString({ each: true })
  customerIds: string[];

  // null moves the customers to Unassigned
  @ValidateIf((o) => o.ownerId !== null)
  @IsString()
  @IsNotEmpty()
  ownerId: string | null;

  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  reason: string;
}

// tally-sync-service's report that a ledger group move reached Tally: the group Tally now holds the ledger under
export class TallyGroupSyncedDto {
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  tallyGroup: string;
}

export class LinkOwnerStaffDto {
  // A staff user id, or null to unlink
  @ValidateIf((o) => o.staffUserId !== null)
  @IsString()
  @IsNotEmpty()
  staffUserId: string | null;
}

export class CreditCheckQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  orderAmount: number = 0; // Value of the order about to be submitted
}

export class CreateCustomerDto {
  @IsString()
  @IsNotEmpty()
  code: string; // e.g. CUST-002

  @IsString()
  @IsNotEmpty()
  name: string;

  // The Tally ledger name, when it differs from the name
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  tallyName?: string;

  @IsEnum(CustomerType)
  customerType: CustomerType;

  @IsOptional()
  @ValidateBy({
    name: 'isGstin',
    validator: {
      validate: (value) => typeof value === 'string' && isValidGstin(value),
      defaultMessage: () => 'gstin must be a valid 15-character GSTIN, with the right check digit',
    },
  })
  gstin?: string;

  @IsString()
  @IsNotEmpty()
  address: string;

  @IsString()
  @IsNotEmpty()
  area: string;

  @Matches(/^[1-9][0-9]{5}$/, { message: 'pincode must be a valid 6-digit PIN code' })
  pincode: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(999999)
  distanceKm: number;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @Matches(/^[0-9]{2}$/, { message: 'stateCode must be a 2-digit GST state code' })
  stateCode: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  creditLimit: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  creditDays: number;

  @IsIn(PRICE_LEVELS)
  defaultPriceLevel: PriceLevel;

  // Stored and compared lower-cased, as the demo: Accounts@X.in and accounts@x.in are one mailbox
  @IsOptional()
  @Transform(({ value }) => normaliseEmail(value))
  @IsEmail()
  email?: string;
}

export class UpdateCustomerDto extends PartialType(OmitType(CreateCustomerDto, ['code'] as const)) {}

export class UpdateCustomerEmailDto {
  // A valid email; blank or null clears it. Lower-cased, as the demo
  @Transform(({ value }) => normaliseEmail(value) ?? null)
  @ValidateIf((o) => o.email !== null)
  @IsEmail({}, { message: 'Enter a valid e-mail address' })
  email: string | null;
}
