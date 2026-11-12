import { Controller, Get, Post, Put, Patch, Delete, Body, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CustomersService } from './customers.service';
import { CreditStandingService } from './credit-standing.service';
import { CustomerPricesService } from './customer-prices.service';
import {
  SearchCustomersQueryDto,
  CreditCheckQueryDto,
  CreateCustomerDto,
  UpdateCustomerDto,
  UpdateCustomerEmailDto,
  UpdateCustomerChannelDto,
  AssignCustomerOwnerDto,
  CustomerLedgerQueryDto,
  ListCustomerPricesQueryDto,
  RemoveCustomerPriceDto,
  SetCustomerPriceDto,
} from './dto/customer.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

@ApiTags('Customers')
@ApiBearerAuth()
@Controller('customers')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CustomersController {
  constructor(
    private readonly customersService: CustomersService,
    private readonly creditStanding: CreditStandingService,
    private readonly customerPrices: CustomerPricesService,
  ) {}

  // Search customer directory with real-time credit standing (paginated)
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
  async createCustomer(@CompanyId() companyId: string, @Body() dto: CreateCustomerDto) {
    return this.customersService.createCustomer(companyId, dto);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.CUSTOMER_READ)
  async getCustomer(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.customersService.getCustomer(companyId, id);
  }

  // Edit customer master & credit terms
  @Patch(':id')
  @RequirePermissions(PERMISSIONS.CUSTOMER_MANAGE)
  async updateCustomer(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: UpdateCustomerDto) {
    return this.customersService.updateCustomer(user, companyId, id, dto);
  }

  // Credit standing for an order about to be submitted (used by order-sales-service)
  @Get(':id/credit-check')
  @RequirePermissions(PERMISSIONS.CUSTOMER_READ, PERMISSIONS.ORDER_CREATE)
  async creditCheck(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: CreditCheckQueryDto) {
    return this.creditStanding.checkCredit(companyId, id, query.orderAmount);
  }

  // Bill-wise ledger of open and partially settled bills (paginated)
  @Get(':id/ledger')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW)
  async getLedger(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: CustomerLedgerQueryDto) {
    return this.customersService.getLedger(companyId, id, query);
  }

  // The customer's own prices beside the level price (paginated)
  @Get(':id/prices')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async listPrices(
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Query() query: ListCustomerPricesQueryDto,
  ) {
    return this.customerPrices.list(companyId, id, query);
  }

  // Sets the customer's own price for an item, overriding the level (audited)
  @Put(':id/prices/:itemId')
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async setPrice(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Param('itemId', SafeIdPipe) itemId: string,
    @Body() dto: SetCustomerPriceDto,
  ) {
    return this.customerPrices.set(user, companyId, id, itemId, dto);
  }

  // Removes the customer's own price, so the level applies again (audited)
  @Delete(':id/prices/:itemId')
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async removePrice(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Param('itemId', SafeIdPipe) itemId: string,
    @Body() dto: RemoveCustomerPriceDto,
  ) {
    return this.customerPrices.remove(user, companyId, id, itemId, dto);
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
