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
  IsUUID,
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
import { CODE_PATTERN, PHONE_PATTERN, TEXT_PATTERN } from '../customer-master.rules';
import { CreditCycle, creditCycleProblem } from '../credit-terms.rules';
import { Transform, Type } from 'class-transformer';

/** Trimmed and lower-cased; blank is undefined. Any other value is left for the validator to refuse. */
export const normaliseEmail = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() || undefined : value);

/** A credit cycle exactly as the contract's table (credit-terms.rules.ts); the message says what is wrong. Null is the caller's. */
export const IsCreditCycle = () =>
  ValidateBy({
    name: 'isCreditCycle',
    validator: {
      validate: (value) => creditCycleProblem(value) === null,
      defaultMessage: (args) => creditCycleProblem(args?.value) ?? 'creditCycle is not valid',
    },
  });

/** A query string's true or false (it always arrives as text); any other value is left for @IsBoolean to refuse. */
const queryBoolean = () => Transform(({ obj, key }) => (obj[key] === 'true' ? true : obj[key] === 'false' ? false : obj[key]));
import { PartialType, OmitType } from '@nestjs/swagger';
import { CustomerChannel, CustomerType } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, Cursor, FilterId, IdList, SAFE_ID, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { COMPANIES } from '../../../common/constants/business.constants';

export const CUSTOMER_SORT_COLUMNS = ['name', 'code', 'currentOutstanding', 'createdAt'] as const;
export const LEDGER_SORT_COLUMNS = ['dueDate', 'billDate'] as const;
export const OWNER_SORT_COLUMNS = ['name', 'tallyGroup'] as const;

/**
 * The list of customers grows (bounded-list.ts): `cursor` is the way through it, `page` its first pages. A customerType, channel or
 * ownerId goes with the name order (the default): with another sort it is 400 SORT_NOT_SUPPORTED.
 */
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

  // Deactivated customers (M3) are left out unless this is true. Reading one customer by id always works
  @IsOptional()
  @queryBoolean()
  @IsBoolean()
  includeInactive?: boolean;

  // 0.2.0 B2: the customers a screen holds ids of (1 to 100 uuids), with the other filters, deactivated ones included
  @IdList()
  ids?: string[];

  // Default: name ascending
  @SortBy(CUSTOMER_SORT_COLUMNS)
  sortBy?: (typeof CUSTOMER_SORT_COLUMNS)[number];

  @SortOrder()
  sortOrder?: 'asc' | 'desc';

  // Keyset: the previous page's nextCursor, instead of page
  @Cursor()
  cursor?: string;
}

/**
 * GET /customers/:id/open-bills (0.2.0 A3): one customer's open bills, a page at a time. `cursor` is the previous page's nextCursor
 * (the same sort and filters), instead of page.
 */
export class CustomerOpenBillsQueryDto extends PaginationQueryDto {
  @SearchText()
  search?: string; // Matches the bill reference

  @FilterId()
  orderId?: string;

  // Only bills past their due date (true) or not yet (false). A query string always arrives as text
  @IsOptional()
  @queryBoolean()
  @IsBoolean()
  overdue?: boolean;

  // Business dates on billDate
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Default: dueDate ascending (oldest debt first)
  @SortBy(LEDGER_SORT_COLUMNS)
  sortBy?: (typeof LEDGER_SORT_COLUMNS)[number];

  @SortOrder()
  sortOrder?: 'asc' | 'desc';

  @Cursor()
  cursor?: string;
}

/**
 * GET /customers/:id/history (0.2.0 step 5-16): the customer's audit trail, newest first. `cursor` is the previous page's
 * nextCursor, instead of page.
 */
export class CustomerHistoryQueryDto extends PaginationQueryDto {
  // Business dates on the entry's time
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  @Cursor()
  cursor?: string;
}

/**
 * GET /customers/:id/ledger: the running ledger, a page of entries at a time (0.2.0 A3). The open bills are GET /customers/:id/open-bills.
 */
export class CustomerLedgerQueryDto extends PaginationQueryDto {
  // Business dates: the entries from the start of `from` to the end of `to`
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Continues the running ledger (entries) from the previous response's nextCursor, which carries the balance the page starts from
  @Cursor()
  cursor?: string;

  // The running ledger's order. Default asc, oldest first; desc pages newest first, each row still with the balance after it. A cursor
  // works only in the order it was made in
  @IsOptional()
  @IsIn(['asc', 'desc'])
  entriesOrder?: 'asc' | 'desc';
}

export class ListOwnersQueryDto extends PaginationQueryDto {
  @SearchText()
  search?: string; // Matches name or Tally group

  @FilterId()
  staffUserId?: string;

  // Deactivated owners (P6 M1) are left out unless this is true ("Show inactive")
  @IsOptional()
  @queryBoolean()
  @IsBoolean()
  includeInactive?: boolean;

  // 0.2.0 9d: the owners a receivables screen shows (its owner filter, its totals by owner): every active owner, and an inactive one
  // only while a customer of it (not the sister company's ledger) still has a balance. Ignored with includeInactive=true (all)
  @IsOptional()
  @queryBoolean()
  @IsBoolean()
  withDues?: boolean;

  // 0.2.0 9d: one owner by its id, with its totals (a screen opened with ?owner=<id> names it and shows its ageing), active or not
  @IsOptional()
  @IsUUID()
  id?: string;

  // Default: name ascending
  @SortBy(OWNER_SORT_COLUMNS)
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

const tidy = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value);

/** A reason kept on the audit line of a master's change of state: 3 to 500 characters. */
const Reason = () => (target: object, key: string) => {
  Transform(trimmed)(target, key);
  IsString()(target, key);
  MinLength(3, { message: 'reason must be at least 3 characters' })(target, key);
  MaxLength(500)(target, key);
};

/** POST /owners (P6 M1). Left out, the Tally group is the name in capitals. */
export class CreateOwnerDto {
  @Transform(tidy)
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  @Matches(TEXT_PATTERN, { message: 'name contains invalid characters' })
  name: string;

  @IsOptional()
  @Transform(tidy)
  @IsString()
  @MaxLength(60)
  @Matches(TEXT_PATTERN, { message: 'title contains invalid characters' })
  title?: string;

  // The Tally group the customers' ledgers sit under. Renaming an owner never changes it
  @IsOptional()
  @Transform(tidy)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  @Matches(TEXT_PATTERN, { message: 'tallyGroup contains invalid characters' })
  tallyGroup?: string;
}

/** PUT /owners/:id (P6 M1): only what is sent changes; title may be cleared with null. */
export class UpdateOwnerDto {
  @ValidateIf((o) => o.name !== undefined)
  @Transform(tidy)
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  @Matches(TEXT_PATTERN, { message: 'name contains invalid characters' })
  name?: string;

  @IsOptional()
  @Transform(tidy)
  @IsString()
  @MaxLength(60)
  @Matches(TEXT_PATTERN, { message: 'title contains invalid characters' })
  title?: string | null;

  @ValidateIf((o) => o.tallyGroup !== undefined)
  @Transform(tidy)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  @Matches(TEXT_PATTERN, { message: 'tallyGroup contains invalid characters' })
  tallyGroup?: string;
}

/** POST /owners/:id/deactivate and /reactivate (P6 M1): the reason is audited. */
export class OwnerStatusDto {
  @Reason()
  reason: string;
}

/** PUT /customers/:id/sister-company (P6 M3): the sister company this ledger stands for, or null to take the mark off. */
export class SisterCompanyDto {
  @ValidateIf((o) => o.sisterCompany !== null)
  @IsIn(COMPANIES)
  sisterCompany: string | null;

  @Reason()
  reason: string;
}

export class CreateCustomerDto {
  // The book's code for the customer, e.g. CUST-002; it never changes
  @Matches(CODE_PATTERN, { message: 'code: 1 to 30 letters, digits or / _ . -' })
  code: string;

  @Transform(tidy)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  @Matches(TEXT_PATTERN, { message: 'name contains invalid characters' })
  name: string;

  // The Tally ledger name, when it differs from the name
  @IsOptional()
  @Transform(tidy)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  @Matches(TEXT_PATTERN, { message: 'tallyName contains invalid characters' })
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

  @Transform(tidy)
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  @Matches(TEXT_PATTERN, { message: 'address contains invalid characters' })
  address: string;

  @Transform(tidy)
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  @Matches(TEXT_PATTERN, { message: 'area contains invalid characters' })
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
  @Matches(PHONE_PATTERN, { message: 'phone: digits, spaces or dashes, 7 to 20' })
  phone: string;

  @Matches(/^[0-9]{2}$/, { message: 'stateCode must be a 2-digit GST state code' })
  stateCode: string;

  // The credit terms (D-C2): left out, a new customer is a cash customer (CASH_CUSTOMER_TERMS: limit 0, 0 days, no cycle).
  // Credit (a limit above 0, other days, a cycle) needs customer:credit_terms_manage as well; anyone else is refused 403
  @ValidateIf((o) => o.creditLimit !== undefined)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  creditLimit?: number;

  @ValidateIf((o) => o.creditDays !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  creditDays?: number;

  // null is Days (creditDays per bill). On the edit, null goes back to Days; sending the stored value back is not a change
  @IsOptional()
  @IsCreditCycle()
  creditCycle?: CreditCycle | null;

  // The customer's own price level (inventory's price_levels), on every channel; left out or null: its channel's (P6e)
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'priceLevelId contains invalid characters' })
  priceLevelId?: string | null;

  // The form's choice (P6 D-M2): left out, Institutional. The name is never read. Changed later by PUT /customers/:id/channel
  @IsOptional()
  @IsEnum(CustomerChannel)
  channel?: CustomerChannel;

  // Stored and compared lower-cased, as the demo: Accounts@X.in and accounts@x.in are one mailbox
  @IsOptional()
  @Transform(({ value }) => normaliseEmail(value))
  @IsEmail()
  email?: string;
}

// A change of creditDays, creditCycle or creditLimit needs customer:credit_terms_manage (D-C2)
export class UpdateCustomerDto extends PartialType(OmitType(CreateCustomerDto, ['code', 'channel'] as const)) {}

/**
 * The fields an edit may clear with null. PartialType's IsOptional lets null past the validation pipe for every field, and
 * the other columns are NOT NULL, so `{ name: null }` reached the database as a 500 (found by the API test, 18 Nov 2026).
 * creditCycle null means Days.
 */
export const CLEARABLE_CUSTOMER_FIELDS: readonly string[] = ['tallyName', 'gstin', 'email', 'creditCycle', 'priceLevelId'];

/**
 * PUT /customers/:id/credit-terms (release 0.1.0, S2): any of the three, and a reason. creditCycle null goes back to Days.
 * creditDays and creditLimit may not be null: their columns always hold a value.
 */
export class UpdateCreditTermsDto {
  @ValidateIf((o) => o.creditDays !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  creditDays?: number;

  @IsOptional()
  @IsCreditCycle()
  creditCycle?: CreditCycle | null;

  @ValidateIf((o) => o.creditLimit !== undefined)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  creditLimit?: number;

  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  reason: string;
}

/**
 * PUT /customers/:id/shelf-life (release 0.1.0 A7, D-B7): the fewest days a batch must have left to be sold to this customer,
 * 0 (no minimum) to 365, with the reason the audit line keeps.
 */
export class UpdateShelfLifeDto {
  @Type(() => Number)
  @IsInt({ message: 'minShelfLifeDays must be a whole number of days' })
  @Min(0, { message: 'minShelfLifeDays must be from 0 to 365 days' })
  @Max(365, { message: 'minShelfLifeDays must be from 0 to 365 days' })
  minShelfLifeDays: number;

  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  @MaxLength(500)
  reason: string;
}

/** POST /customers/:id/deactivate and /reactivate (M3): the reason is audited. */
export class CustomerStatusDto {
  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'reason must be at least 3 characters' })
  reason: string;
}

/** The fields of an edit sent as null that may not be cleared: each is a 400 like the validation pipe's. */
export function nullFieldsOf(dto: object): string[] {
  return Object.entries(dto)
    .filter(([field, value]) => value === null && !CLEARABLE_CUSTOMER_FIELDS.includes(field))
    .map(([field]) => field);
}

export class UpdateCustomerEmailDto {
  // A valid email; blank or null clears it. Lower-cased, as the demo
  @Transform(({ value }) => normaliseEmail(value) ?? null)
  @ValidateIf((o) => o.email !== null)
  @IsEmail({}, { message: 'Enter a valid e-mail address' })
  email: string | null;
}

/** A customer CSV's text (the same 1 MB as the opening imports). */
export class PreviewCustomerImportDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1_000_000)
  csv: string;
}
