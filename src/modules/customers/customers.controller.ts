import { Controller, Get, Post, Put, Patch, Body, Param, Query, Res, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { FastifyReply } from 'fastify';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CustomersService } from './customers.service';
import { CreditStandingService } from './credit-standing.service';
import { CustomerImportService } from './customer-import.service';
import { CustomerHistoryService } from './customer-history.service';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import {
  SearchCustomersQueryDto,
  CreditCheckQueryDto,
  CreateCustomerDto,
  UpdateCustomerDto,
  UpdateCustomerEmailDto,
  UpdateCustomerChannelDto,
  AssignCustomerOwnerDto,
  CustomerLedgerQueryDto,
  CustomerOpenBillsQueryDto,
  CustomerHistoryQueryDto,

  PreviewCustomerImportDto,
  UpdateCreditTermsDto,
  UpdateShelfLifeDto,
  CustomerStatusDto,
  SisterCompanyDto,
} from './dto/customer.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

/** Sends a CSV as a download (the response envelope does not apply to a file). */
function sendCsv(reply: FastifyReply, fileName: string, csv: string) {
  reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${fileName}"`).send(csv);
}

@ApiTags('Customers')
@ApiBearerAuth()
@Controller('customers')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CustomersController {
  constructor(
    private readonly customersService: CustomersService,
    private readonly creditStanding: CreditStandingService,

    private readonly customerImport: CustomerImportService,
    private readonly history: CustomerHistoryService,
  ) {}

  // Search customer directory with real-time credit standing (paginated). Deactivated customers only with includeInactive=true
  @Get()
  @RequirePermissions(PERMISSIONS.CUSTOMER_READ)
  async searchCustomers(@CompanyId() companyId: string, @Query() query: SearchCustomersQueryDto) {
    return this.customersService.searchCustomers(companyId, query);
  }

  // Assign one customer or many to a collection owner (declared ahead of the :id routes)
  // Supervisor only by default, as the demo's requireAdmin: billing holds customer:manage, not customer:owner_assign
  @Put('owner')
  @RequirePermissions(PERMISSIONS.CUSTOMER_OWNER_ASSIGN)
  async assignOwner(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Body() dto: AssignCustomerOwnerDto,
  ) {
    return this.customersService.assignOwner(user, companyId, dto);
  }

  // Add customer to master
  @Post()
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async createCustomer(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: CreateCustomerDto) {
    return this.customersService.createCustomer(user, companyId, dto);
  }

  // This book's customers as a CSV to edit and import again. Static paths, ahead of the :id routes
  @Get('export.csv')
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async exportCustomers(@CompanyId() companyId: string, @Res() reply: FastifyReply) {
    const file = await this.customerImport.exportCsv(companyId);
    sendCsv(reply, file.fileName, file.csv);
  }

  @Get('sample.csv')
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async sampleCustomers(@CompanyId() companyId: string, @Res() reply: FastifyReply) {
    const file = await this.customerImport.sampleCsv(companyId);
    sendCsv(reply, file.fileName, file.csv);
  }

  // Every row checked; nothing is saved. A row changing credit terms is refused without customer:credit_terms_manage
  @Post('import/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async previewCustomerImport(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Query() query: PaginationQueryDto,
    @Body() dto: PreviewCustomerImportDto,
  ) {
    return this.customerImport.previewImport(user, companyId, dto.csv, query);
  }

  // Applies a file with no refused rows, all or nothing
  @Post('import')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async importCustomers(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: PreviewCustomerImportDto) {
    return this.customerImport.importCsv(user, companyId, dto.csv);
  }

  // One customer, deactivated or not (history)
  @Get(':id')
  @RequirePermissions(PERMISSIONS.CUSTOMER_READ)
  async getCustomer(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.customersService.getCustomer(companyId, id);
  }

  // Edit the customer master. Credit days, cycle and limit change only with customer:credit_terms_manage as well (D-C2)
  @Patch(':id')
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async updateCustomer(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: UpdateCustomerDto) {
    return this.customersService.updateCustomer(user, companyId, id, dto);
  }

  // Credit days, credit cycle (null: back to Days) and credit limit, with a reason (audited). Open bills keep their due dates
  @Put(':id/credit-terms')
  @RequirePermissions(PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE)
  async updateCreditTerms(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Body() dto: UpdateCreditTermsDto,
  ) {
    return this.customersService.updateCreditTerms(user, companyId, id, dto);
  }

  // The fewest days of shelf life a batch must have left for this customer (0: none), with a reason (audited). A7, D-B7
  @Put(':id/shelf-life')
  @RequirePermissions(PERMISSIONS.CUSTOMER_SHELF_LIFE_MANAGE)
  async updateShelfLife(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Body() dto: UpdateShelfLifeDto,
  ) {
    return this.customersService.updateShelfLife(user, companyId, id, dto);
  }

  // The sister company this ledger stands for (one customer per sister company in a book), or null to take the mark off (P6 M3)
  @Put(':id/sister-company')
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async setSisterCompany(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: SisterCompanyDto) {
    return this.customersService.setSisterCompany(user, companyId, id, dto);
  }

  // M3: left out of lists, pickers and new orders, kept for history (audited, with a reason)
  @Post(':id/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async deactivateCustomer(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CustomerStatusDto) {
    return this.customersService.setActive(user, companyId, id, false, dto);
  }

  @Post(':id/reactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async reactivateCustomer(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CustomerStatusDto) {
    return this.customersService.setActive(user, companyId, id, true, dto);
  }

  // Credit standing for an order about to be submitted (used by order-sales-service)
  @Get(':id/credit-check')
  @RequirePermissions(PERMISSIONS.CUSTOMER_READ, PERMISSIONS.ORDER_CREATE)
  async creditCheck(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: CreditCheckQueryDto) {
    return this.creditStanding.checkCredit(companyId, id, query.orderAmount);
  }

  // The running ledger, a page of entries at a time; the first page carries the summary (0.2.0 A3)
  @Get(':id/ledger')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW)
  async getLedger(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: CustomerLedgerQueryDto) {
    return this.customersService.getLedger(companyId, id, query);
  }

  // Every open bill of the customer, a page at a time (by page or cursor), under the ledger's permission (0.2.0 A3)
  @Get(':id/open-bills')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW)
  async getOpenBills(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: CustomerOpenBillsQueryDto) {
    return this.customersService.getOpenBills(companyId, id, query);
  }

  // The customer's audit trail, newest first by cursor (0.2.0 step 5-16): master, price, credit terms, groups, collections and
  // notes. Money and terms are on it, so the ledger's readers or the customer's managers read it
  @Get(':id/history')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW, PERMISSIONS.CUSTOMER_MANAGE)
  async getHistory(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: CustomerHistoryQueryDto) {
    return this.history.history(companyId, id, query);
  }

  @Put(':id/email')
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async updateEmail(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: UpdateCustomerEmailDto) {
    return this.customersService.updateEmail(user, companyId, id, dto);
  }

  // Default billing channel: picks the invoice series and default price level (audited)
  @Put(':id/channel')
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async updateChannel(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Body() dto: UpdateCustomerChannelDto,
  ) {
    return this.customersService.updateChannel(user, companyId, id, dto);
  }
}
