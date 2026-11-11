import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CustomersService } from './customers.service';
import { TallyGroupSyncedDto } from './dto/customer.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

/**
 * Routes other services call with a service token (svc:<service>), never a person. Not published on the gateway.
 */
@ApiTags('Internal')
@ApiBearerAuth()
@Controller('internal/customers')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class InternalCustomersController {
  constructor(private readonly customersService: CustomersService) {}

  // tally-sync-service: the ledger group move reached Tally, so the pending group is cleared (contracts section 3.1)
  @Post(':id/tally-group-synced')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_TALLY_GROUP_SYNC)
  async tallyGroupSynced(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Body() dto: TallyGroupSyncedDto,
  ) {
    return this.customersService.markTallyGroupSynced(user, companyId, id, dto);
  }
}
