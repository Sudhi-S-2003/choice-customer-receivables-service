import { Prisma } from '@prisma/client';
import { OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateBy, ValidateIf, ValidateNested } from 'class-validator';
import { BusinessDate, Cursor, FilterId, SAFE_ID, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { MAX_UNIT_PRICE } from '../../../common/constants/business.constants';
import { PRICE_DECIMALS } from '../../../common/utils/customer-price.util';

export const CUSTOMER_PRICE_SORT_COLUMNS = ['updatedAt', 'itemId'] as const;
/** A level's code, or CUSTOMER_LEVEL, the customer's own. */
const LEVEL_CODE = /^[A-Z][A-Z0-9_]{1,29}$/;
export const MAX_PRICE_ROWS = 100;
const MAX_CSV_LENGTH = 1_000_000;

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** A query string's true or false (it always arrives as text); any other value is left for @IsBoolean to refuse. */
const queryBoolean = () => Transform(({ obj, key }) => (obj[key] === 'true' ? true : obj[key] === 'false' ? false : obj[key]));
const decimals = (value: number) => new Prisma.Decimal(value).decimalPlaces();

// @IsNumber's maxDecimalPlaces throws on values JavaScript prints in exponent form (1e-7), which would be a 500
const isUnitPrice = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_UNIT_PRICE && decimals(value) <= PRICE_DECIMALS;
const isPercent = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > -100 && value <= 1000 && decimals(value) <= 4;
/** The raw value: the checks refuse text and true. */
const raw = () => Transform(({ obj, key }) => obj[key]);
export const IsPercent = () =>
  ValidateBy({ name: 'isPercent', validator: { validate: isPercent, defaultMessage: () => 'percent must be a number above -100, up to 1000, with at most 4 decimals' } });

/** The customer's own prices. Item names live in inventory, so this list can neither search nor sort on them: the products list can. */
export class ListCustomerPricesQueryDto extends PaginationQueryDto {
  @FilterId()
  itemId?: string;

  // Default: updatedAt, newest first
  @SortBy(CUSTOMER_PRICE_SORT_COLUMNS)
  sortBy?: (typeof CUSTOMER_PRICE_SORT_COLUMNS)[number];

  @SortOrder()
  sortOrder?: 'asc' | 'desc';

  // Keyset: the previous page's nextCursor, instead of page
  @Cursor()
  cursor?: string;
}

/** The products with what the customer pays, by name: cursor only. */
export class CustomerProductsQueryDto extends OmitType(PaginationQueryDto, ['page'] as const) {
  @SearchText()
  search?: string; // Every word in the name or the SKU

  @IsOptional()
  @queryBoolean()
  @IsBoolean()
  ownOnly?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'cursor is not valid' })
  cursor?: string;
}

export class PriceHistoryQueryDto extends PaginationQueryDto {
  @FilterId()
  itemId?: string;

  // Business dates, on changedAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  @Cursor()
  cursor?: string;
}

export class RemoveCustomerPriceDto {
  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  @MaxLength(500)
  reason: string;
}

/** One item's own price: typed (FIXED, the default) or a percentage on a base level (PERCENT). */
export class PriceDto {
  @IsOptional()
  @IsIn(['FIXED', 'PERCENT'])
  kind?: 'FIXED' | 'PERCENT';

  @ValidateIf((o) => (o.kind ?? 'FIXED') === 'FIXED' && o.action !== 'REMOVE')
  @raw()
  @ValidateBy({ name: 'isUnitPrice', validator: { validate: isUnitPrice, defaultMessage: () => `price must be a number above 0, with at most 4 decimals, up to ${MAX_UNIT_PRICE}` } })
  price?: number;

  @ValidateIf((o) => o.kind === 'PERCENT' && o.action !== 'REMOVE')
  @IsString()
  @Matches(LEVEL_CODE, { message: "baseLevelCode is a price level's code, or CUSTOMER_LEVEL" })
  baseLevelCode?: string;

  @ValidateIf((o) => o.kind === 'PERCENT' && o.action !== 'REMOVE')
  @raw()
  @IsPercent()
  percent?: number;

  // Default: today
  @BusinessDate()
  effectiveFrom?: string;

  // The last day. Left out: the one the row has, while that is still to come; null: until it is changed
  @BusinessDate()
  effectiveTo?: string | null;

  // The version the row was read with, null when the customer had no price of its own; left out: not compared
  @ValidateIf((o) => o.version !== undefined && o.version !== null)
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  version?: number | null;
}

/** PUT /customers/:id/prices/:itemId */
export class SetCustomerPriceDto extends PriceDto {
  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  @MaxLength(500)
  reason: string;
}

export class SavePriceRowDto extends PriceDto {
  @IsString()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'itemId contains invalid characters' })
  itemId: string;

  // REMOVE takes the customer's own price off, so the rule or the level applies again
  @IsOptional()
  @IsIn(['SET', 'REMOVE'])
  action?: 'SET' | 'REMOVE';
}

/** PUT /customers/:id/prices: several rows at once, all or nothing. */
export class SaveCustomerPricesDto extends RemoveCustomerPriceDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PRICE_ROWS)
  @ValidateNested({ each: true })
  @Type(() => SavePriceRowDto)
  rows: SavePriceRowDto[];
}

export class PreviewPriceImportDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_CSV_LENGTH)
  csv: string;

  // A blank price takes the customer's own price off; left out, a blank leaves it as it is
  @IsOptional()
  @IsBoolean()
  removeBlank?: boolean;
}

export class PriceImportDto extends PreviewPriceImportDto {
  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  @MaxLength(500)
  reason: string;
}

/** The refreshes at work or stopped, oldest first. */
export class PriceRefreshesQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsIn(['UPDATING', 'STOPPED'])
  state?: 'UPDATING' | 'STOPPED';

  @Cursor()
  cursor?: string;
}

/** GET /customers/:id/price-rules, newest first. */
export class PriceRulesQueryDto extends PaginationQueryDto {
  @IsOptional()
  @queryBoolean()
  @IsBoolean()
  includeInactive?: boolean;

  @Cursor()
  cursor?: string;
}

export class CreatePriceRuleDto extends RemoveCustomerPriceDto {
  @IsIn(['ALL', 'CATEGORY', 'BRAND'])
  scope: 'ALL' | 'CATEGORY' | 'BRAND';

  // The category or brand (inventory's list); not for ALL
  @ValidateIf((o) => o.scope !== 'ALL')
  @IsString()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'scopeId contains invalid characters' })
  scopeId?: string;

  @IsString()
  @Matches(LEVEL_CODE, { message: "baseLevelCode is a price level's code, or CUSTOMER_LEVEL" })
  baseLevelCode: string;

  @raw()
  @IsPercent()
  percent: number;

  @BusinessDate()
  effectiveFrom?: string;

  @BusinessDate()
  effectiveTo?: string | null;
}

/** PUT /customers/:id/price-rules/:ruleId: what it covers never changes (end it and add another). */
export class UpdatePriceRuleDto extends RemoveCustomerPriceDto {
  @ValidateIf((o) => o.baseLevelCode !== undefined)
  @IsString()
  @Matches(LEVEL_CODE, { message: "baseLevelCode is a price level's code, or CUSTOMER_LEVEL" })
  baseLevelCode?: string;

  @ValidateIf((o) => o.percent !== undefined)
  @raw()
  @IsPercent()
  percent?: number;

  @BusinessDate()
  effectiveFrom?: string;

  @BusinessDate()
  effectiveTo?: string | null;
}
