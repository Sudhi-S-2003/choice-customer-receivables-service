import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import {
  CreateCustomerGroupDto,
  CustomerGroupFromFiltersDto,
  CustomerGroupMembersDto,
  CustomerGroupVersionDto,
  ListCustomerGroupMembersQueryDto,
  ListCustomerGroupsQueryDto,
  UpdateCustomerGroupDto,
} from './dto/customer-group.dto';
import { CustomerGroupsService } from './customer-groups.service';

/**
 * Customer groups (0.2.0 step 5-11, GROUPS.md section 3; D2-8, D2-27): named sets of one book's customers, who a notice or a
 * statement goes to. Managing them is customer:group_manage. The list and one group are also open to customer:read, for the
 * notice audience's picker. Who is in a group stays with its managers. Groups are never deleted: deactivate one to stop it
 * reaching anyone. Static paths under customers/, so the gateway's customers route serves them.
 */
@ApiTags('Customer Groups')
@ApiBearerAuth()
@Controller()
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CustomerGroupsController {
  constructor(private readonly groups: CustomerGroupsService) {}

  // By name, page or cursor; ACTIVE (default), INACTIVE or ALL; search on the name
  @Get('customers/groups')
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE, PERMISSIONS.CUSTOMER_READ)
  list(@CompanyId() companyId: string, @Query() query: ListCustomerGroupsQueryDto) {
    return this.groups.list(companyId, query);
  }

  @Post('customers/groups')
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE)
  create(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: CreateCustomerGroupDto) {
    return this.groups.create(user, companyId, dto);
  }

  @Get('customers/groups/:id')
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE, PERMISSIONS.CUSTOMER_READ)
  get(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.groups.get(companyId, id);
  }

  // A new name, a new description or both, with the version the screen showed
  @Patch('customers/groups/:id')
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE)
  update(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: UpdateCustomerGroupDto) {
    return this.groups.update(user, companyId, id, dto);
  }

  // Keeps its members and reaches nobody until it is brought back
  @Post('customers/groups/:id/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE)
  deactivate(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CustomerGroupVersionDto) {
    return this.groups.setActive(user, companyId, id, false, dto);
  }

  @Post('customers/groups/:id/reactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE)
  reactivate(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CustomerGroupVersionDto) {
    return this.groups.setActive(user, companyId, id, true, dto);
  }

  // Newest first, 1 to 100 a page, by cursor after the first; search on name or code
  @Get('customers/groups/:id/members')
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE)
  members(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: ListCustomerGroupMembersQueryDto) {
    return this.groups.members(companyId, id, query);
  }

  // 1 to 100 customers; one already in the group, unknown, deactivated or the sister company's ledger is reported, not added
  @Post('customers/groups/:id/members')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE)
  addMembers(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CustomerGroupMembersDto) {
    return this.groups.addMembers(user, companyId, id, dto.customerIds);
  }

  // One page (at most 100) of the customer list's filters (area, collection owner, type) added; call again with nextCursor until null
  @Post('customers/groups/:id/members/from-filters')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE)
  addFromFilters(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CustomerGroupFromFiltersDto) {
    return this.groups.addFromFilters(user, companyId, id, dto);
  }

  // 1 to 100 customers; one not in the group is simply not taken off
  @Post('customers/groups/:id/members/remove')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_GROUP_MANAGE)
  removeMembers(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CustomerGroupMembersDto) {
    return this.groups.removeMembers(user, companyId, id, dto.customerIds);
  }
}
