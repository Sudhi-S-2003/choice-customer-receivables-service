import { applyDecorators } from '@nestjs/common';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { CustomerType } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { Cursor, FilterId, SearchText } from '../../../common/dto/list-query';

/**
 * Customer groups (0.2.0 step 5-11, GROUPS.md section 3, D2-8): the requests of customer-groups.controller.ts. The limits are
 * the staff groups' (auth-staff-service): a name of 2 to 80 characters, a description of 300, 100 customers a call, 100 rows a page.
 */
export const GROUP_NAME_MIN = 2;
export const GROUP_NAME_MAX = 80;
export const GROUP_DESCRIPTION_MAX = 300;
/** The most customers one add or remove names, and the most one add-from-filters page takes (the members list's page is 100 too). */
export const GROUP_MEMBERS_PER_CALL = 100;

const NO_CONTROL_CHARS = /^[^\x00-\x1F\x7F]*$/;
const LIST_STATUS = ['ACTIVE', 'INACTIVE', 'ALL'] as const;

/** Trimmed, with single spaces: "  North   coast " is "North coast". */
const tidyName = (value: unknown) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value);

const GroupName = () =>
  applyDecorators(
    Transform(({ value }) => tidyName(value)),
    IsString(),
    MinLength(GROUP_NAME_MIN, { message: `the group name needs at least ${GROUP_NAME_MIN} characters` }),
    MaxLength(GROUP_NAME_MAX, { message: `the group name has at most ${GROUP_NAME_MAX} characters` }),
    Matches(NO_CONTROL_CHARS, { message: 'the group name contains invalid characters' }),
  );

/** One line or a few: trimmed, at most 300 characters; line breaks are fine, a NUL or another control character is not. */
const Description = () =>
  applyDecorators(
    IsOptional(),
    Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)),
    IsString(),
    MaxLength(GROUP_DESCRIPTION_MAX, { message: `the description has at most ${GROUP_DESCRIPTION_MAX} characters` }),
    Matches(/^[^\x00-\x09\x0B\x0C\x0E-\x1F\x7F]*$/, { message: 'the description contains invalid characters' }),
  );

const Version = () => applyDecorators(Type(() => Number), IsInt(), Min(1));

/** GET /customers/groups: by name, page or cursor; ACTIVE (default), INACTIVE or ALL; search on the name. */
export class ListCustomerGroupsQueryDto extends PaginationQueryDto {
  @SearchText()
  search?: string;

  @IsOptional()
  @IsIn([...LIST_STATUS])
  status: (typeof LIST_STATUS)[number] = 'ACTIVE';

  @Cursor()
  cursor?: string;
}

/** POST /customers/groups. */
export class CreateCustomerGroupDto {
  @GroupName()
  name: string;

  @Description()
  description?: string;
}

/** PATCH /customers/groups/:id: a new name, a new description or both, with the version the screen showed. */
export class UpdateCustomerGroupDto {
  @Version()
  version: number;

  @IsOptional()
  @GroupName()
  name?: string;

  @Description()
  description?: string;
}

/** Deactivate and reactivate, with the version the screen showed. */
export class CustomerGroupVersionDto {
  @Version()
  version: number;
}

/** GET /customers/groups/:id/members: newest first, by cursor after the first page (100 at most a page); search on name or code. */
export class ListCustomerGroupMembersQueryDto extends PaginationQueryDto {
  @SearchText()
  search?: string;

  @Cursor()
  cursor?: string;
}

/** POST /customers/groups/:id/members and .../members/remove: 1 to 100 customers at once, by their ids. */
export class CustomerGroupMembersDto {
  @Transform(({ value }) => (Array.isArray(value) ? [...new Set(value.map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v)))] : value))
  @IsArray()
  @ArrayMinSize(1, { message: 'customerIds: give at least one customer' })
  @ArrayMaxSize(GROUP_MEMBERS_PER_CALL, { message: `customerIds: at most ${GROUP_MEMBERS_PER_CALL} customers at once` })
  @IsUUID('all', { each: true, message: 'customerIds: each id must be a uuid' })
  customerIds: string[];
}

/**
 * POST /customers/groups/:id/members/from-filters: the customer list's filters (area, collection owner, type), one page of the
 * matching customers added, by name as the list shows them, `limit` of them (1 to 100, 100 when left out); `cursor` is the
 * previous answer's nextCursor. Only active customers of the book, never the sister company's ledger. At least one filter.
 */
export class CustomerGroupFromFiltersDto {
  @IsOptional()
  @IsEnum(CustomerType)
  customerType?: CustomerType;

  /** A collection owner's id, or UNASSIGNED for the customers with none */
  @FilterId()
  ownerId?: string;

  /** Part of the area, any case, as the list's search matches it */
  @IsOptional()
  @Transform(({ value }) => tidyName(value))
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  @Matches(NO_CONTROL_CHARS, { message: 'area contains invalid characters' })
  area?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(GROUP_MEMBERS_PER_CALL)
  limit: number = GROUP_MEMBERS_PER_CALL;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'cursor is not valid' })
  cursor?: string;
}
