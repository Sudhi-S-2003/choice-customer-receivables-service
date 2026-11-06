import { Controller, Get, Post, Body, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ReceivablesService } from './receivables.service';
import {
  RecordCollectionDto,
  CounterSaleReceiptDto,
  ListReceiptsQueryDto,
  ReceivablesOverviewQueryDto,
} from './dto/receivables.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';

@ApiTags('Receivables')
@ApiBearerAuth()
@Controller('receivables')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ReceivablesController {
  constructor(private readonly receivablesService: ReceivablesService) {}

  // Receivables overview: totals, aging buckets and customers with outstanding (paginated)
  @Get()
  @RequirePermissions(PERMISSIONS.CUSTOMER_READ)
  async getOverview(@CompanyId() companyId: string, @Query() query: ReceivablesOverviewQueryDto) {
    return this.receivablesService.getOverview(companyId, query);
  }

  // Record bill-wise debt collection and issue an RCT receipt
  @Post('collections')
  @RequirePermissions(PERMISSIONS.RECEIVABLES_COLLECT)
  async recordCollection(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: RecordCollectionDto) {
    return this.receivablesService.recordCollection(user, companyId, dto);
  }

  // Counter cash-sale receipt (called by order-sales-service on counter checkout)
  @Post('counter-receipts')
  @RequirePermissions(PERMISSIONS.ORDER_COUNTER_SALE)
  async recordCounterSale(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: CounterSaleReceiptDto) {
    return this.receivablesService.recordCounterSale(user, companyId, dto);
  }

  @Get('receipts')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW, PERMISSIONS.RECEIVABLES_COLLECT)
  async listReceipts(@CompanyId() companyId: string, @Query() query: ListReceiptsQueryDto) {
    return this.receivablesService.listReceipts(companyId, query);
  }
}
