import { Body, Controller, Get, Param, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OwnersService } from './owners.service';
import { LinkOwnerStaffDto, ListOwnersQueryDto } from './dto/customer.dto';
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
