import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OwnersService } from './owners.service';
import { CreateOwnerDto, LinkOwnerStaffDto, ListOwnersQueryDto, OwnerStatusDto, UpdateOwnerDto } from './dto/customer.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

@ApiTags('Collection Owners')
@ApiBearerAuth()
@Controller('owners')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OwnersController {
  constructor(private readonly ownersService: OwnersService) {}

  // Collection owners of the company with customer counts and receivables totals (paginated)
  @Get()
  @RequirePermissions(PERMISSIONS.CUSTOMER_READ)
  async listOwners(@CompanyId() companyId: string, @Query() query: ListOwnersQueryDto) {
    return this.ownersService.listOwners(companyId, query);
  }

  // The owner master (P6 M1; admin:settings:manage). Every change is audited; an owner is deactivated, never deleted
  @Post()
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async createOwner(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: CreateOwnerDto) {
    return this.ownersService.createOwner(user, companyId, dto);
  }

  // Renaming never changes the Tally group; changing the group queues its customers' move to the next Tally sync
  @Put(':id')
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async updateOwner(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: UpdateOwnerDto) {
    return this.ownersService.updateOwner(user, companyId, id, dto);
  }

  // Refused while active customers belong to it (409 OWNER_IN_USE, with how many)
  @Post(':id/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async deactivateOwner(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: OwnerStatusDto) {
    return this.ownersService.setActive(user, companyId, id, false, dto);
  }

  @Post(':id/reactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async reactivateOwner(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: OwnerStatusDto) {
    return this.ownersService.setActive(user, companyId, id, true, dto);
  }

  // Link a staff user to an owner, or unlink with null
  @Put(':id/staff')
  @RequirePermissions(PERMISSIONS.ADMIN_USERS_MANAGE)
  async linkStaff(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Body() dto: LinkOwnerStaffDto,
  ) {
    return this.ownersService.linkStaff(user, companyId, id, dto);
  }
}
