import { Body, ConflictException, Controller, Delete, Get, HttpCode, HttpStatus, NotFoundException, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { FastifyReply } from 'fastify';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerPriceJobsService } from './customer-price-jobs.service';
import { CustomerPriceRulesService } from './customer-price-rules.service';
import { CustomerPricesService } from './customer-prices.service';
import {
  CreatePriceRuleDto,
  CustomerProductsQueryDto,
  ListCustomerPricesQueryDto,
  PreviewPriceImportDto,
  PriceHistoryQueryDto,
  PriceImportDto,
  PriceRefreshesQueryDto,
  PriceRulesQueryDto,
  RemoveCustomerPriceDto,
  SaveCustomerPricesDto,
  SetCustomerPriceDto,
  UpdatePriceRuleDto,
} from './dto/customer-price.dto';

/** A customer's prices and wider price rules (P6e). Read with pricing:view, changed with customer:pricing_manage. */
@ApiTags('Customer prices')
@ApiBearerAuth()
@Controller('customers')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CustomerPricesController {
  constructor(
    private readonly prices: CustomerPricesService,
    private readonly rules: CustomerPriceRulesService,
    private readonly jobs: CustomerPriceJobsService,
  ) {}

  // The products with what the customer pays and where it comes from (cursor)
  @Get(':id/products')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async products(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: CustomerProductsQueryDto) {
    return this.prices.products(companyId, id, query);
  }

  // The customer's own prices, newest change first
  @Get(':id/prices')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async list(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: ListCustomerPricesQueryDto) {
    return this.prices.list(companyId, id, query);
  }

  // Several rows at once, all or nothing: 409 PRICES_CHANGED names the rows somebody else changed
  @Put(':id/prices')
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async save(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: SaveCustomerPricesDto) {
    return this.prices.save(user, companyId, id, dto);
  }

  @Get(':id/prices.csv')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async exportCsv(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Res() reply: FastifyReply) {
    const file = await this.prices.exportCsv(companyId, id);
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${file.fileName}"`).send(file.csv);
  }

  // Every row checked; nothing is saved
  @Post(':id/prices/import/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async previewImport(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: PaginationQueryDto, @Body() dto: PreviewPriceImportDto) {
    return this.prices.previewImport(companyId, id, dto, query);
  }

  // Applies a file with no refused rows, all or nothing
  @Post(':id/prices/import')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async importCsv(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: PriceImportDto) {
    return this.prices.importCsv(user, companyId, id, dto);
  }

  // One item's own price: typed, or a percentage (audited)
  @Put(':id/prices/:itemId')
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async set(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Param('itemId', SafeIdPipe) itemId: string, @Body() dto: SetCustomerPriceDto) {
    return this.prices.set(user, companyId, id, itemId, dto);
  }

  // Takes the customer's own price off, so its rule or level applies again (audited)
  @Delete(':id/prices/:itemId')
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async remove(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Param('itemId', SafeIdPipe) itemId: string, @Body() dto: RemoveCustomerPriceDto) {
    return this.prices.remove(user, companyId, id, itemId, dto);
  }

  // Who set what, when, from and to
  @Get(':id/price-history')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async history(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: PriceHistoryQueryDto) {
    return this.prices.history(companyId, id, query);
  }

  // The refreshes at work or stopped that cover this customer's prices
  @Get(':id/price-refreshes')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async refreshes(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: PriceRefreshesQueryDto) {
    await this.prices.findCustomer(companyId, id);
    return this.jobs.refreshes(companyId, query, id);
  }

  @Get(':id/price-rules')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async listRules(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: PriceRulesQueryDto) {
    return this.rules.list(companyId, id, query);
  }

  // Refused when another active rule covers the same on one of its days: 409 RULE_OVERLAP
  @Post(':id/price-rules')
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async createRule(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CreatePriceRuleDto) {
    return this.rules.create(user, companyId, id, dto);
  }

  @Put(':id/price-rules/:ruleId')
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async updateRule(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Param('ruleId', SafeIdPipe) ruleId: string, @Body() dto: UpdatePriceRuleDto) {
    return this.rules.update(user, companyId, id, ruleId, dto);
  }

  @Post(':id/price-rules/:ruleId/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async deactivateRule(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Param('ruleId', SafeIdPipe) ruleId: string, @Body() dto: RemoveCustomerPriceDto) {
    return this.rules.setActive(user, companyId, id, ruleId, false, dto);
  }

  @Post(':id/price-rules/:ruleId/reactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE)
  async reactivateRule(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Param('ruleId', SafeIdPipe) ruleId: string, @Body() dto: RemoveCustomerPriceDto) {
    return this.rules.setActive(user, companyId, id, ruleId, true, dto);
  }
}

export class JobRunsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  limit: number = 7;
}

/** The price jobs (background-jobs.md section 4): their runs, the queue, and the resume of a parked cursor after the fix. */
@ApiTags('Jobs')
@ApiBearerAuth()
@Controller('customer-price-jobs')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CustomerPriceJobsController {
  constructor(
    private readonly jobs: CustomerPriceJobsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.SETTINGS_VIEW)
  async status(@Query() query: JobRunsQueryDto) {
    return this.jobs.status(query.limit);
  }

  // The refreshes of the book that are at work or stopped, oldest first (cursor)
  @Get('refreshes')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async refreshes(@CompanyId() companyId: string, @Query() query: PriceRefreshesQueryDto) {
    return this.jobs.refreshes(companyId, query);
  }

  // A stopped refresh back to work, after the fix: from where it stood
  @Post('refreshes/:id/resume')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMER_PRICING_MANAGE, PERMISSIONS.SETTINGS_MANAGE)
  async resumeRefresh(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.jobs.resumeRefresh(companyId, id);
  }

  @Post(':runId/cursors/:partition/resume')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async resumeCursor(@Param('runId', SafeIdPipe) runId: string, @Param('partition', SafeIdPipe) partition: string) {
    const index = /^\d{1,4}$/.test(partition) ? Number(partition) : -1;
    const cursor = index < 0 ? null : await this.prisma.jobCursor.findUnique({ where: { runId_partition: { runId, partition: index } }, select: { runId: true } });
    if (!cursor) throw new NotFoundException({ error: ERROR_CODES.JOB_RUN_NOT_FOUND, message: `No cursor ${partition} in run ${runId}` });
    if (!(await this.jobs.resumeCursor(runId, index))) throw new ConflictException({ error: ERROR_CODES.NOT_PARKED, message: `Cursor ${partition} of run ${runId} is not parked` });
    return { runId, partition: index, resumed: true };
  }
}
