import { Controller, Get, Post, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ReceivablesService } from './receivables.service';
import { TallyReceiptService } from './tally-receipt.service';
import {
  RecordCollectionDto,
  CounterSaleReceiptDto,
  ListReceiptsQueryDto,
  ReceivablesOverviewQueryDto,
  TallyReceiptDto,
} from './dto/receivables.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

@ApiTags('Receivables')
@ApiBearerAuth()
@Controller('receivables')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ReceivablesController {
  constructor(
    private readonly receivablesService: ReceivablesService,
    private readonly tallyReceipts: TallyReceiptService,
  ) {}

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

  // Stage 3, bring-in from Tally (tally-bring-in-contract.md): called by tally-sync-service with the supervisor's token.
  // dryRun answers { ok: true }; applied, { docId, docNo }. Refusals are 409 BRING_IN_REFUSED
  @Post('tally-bring-in/receipt')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TALLY_MANAGE)
  async bringInReceipt(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: TallyReceiptDto) {
    return this.tallyReceipts.bringIn(user, companyId, dto);
  }

  @Get('receipts')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW, PERMISSIONS.RECEIVABLES_COLLECT)
  async listReceipts(@CompanyId() companyId: string, @Query() query: ListReceiptsQueryDto) {
    return this.receivablesService.listReceipts(companyId, query);
  }

  // One receipt, as a row of the list: the list's permissions. Another book's receipt is the same 404 as an unknown id
  @Get('receipts/:id')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW, PERMISSIONS.RECEIVABLES_COLLECT)
  async getReceipt(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.receivablesService.getReceipt(companyId, id);
  }
}
