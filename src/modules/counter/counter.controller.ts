import { Controller, Get, Post, Body, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CounterService } from './counter.service';
import {
  CounterDayQueryDto,
  OpenCounterDto,
  DriverHandoverDto,
  CollectorHandoverDto,
  CloseCounterDto,
} from './dto/counter.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';

@ApiTags('Counter Cash Desk')
@ApiBearerAuth()
@Controller('counter')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CounterController {
  constructor(private readonly counterService: CounterService) {}

  @Get('day')
  @RequirePermissions(PERMISSIONS.CASH_DESK_RECONCILE)
  async getDay(@CompanyId() companyId: string, @Query() query: CounterDayQueryDto) {
    return this.counterService.getDay(companyId, query.date);
  }

  // Count opening change float (kept strictly out of the books)
  @Post('open')
  @RequirePermissions(PERMISSIONS.CASH_DESK_RECONCILE)
  async openCounter(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: OpenCounterDto) {
    return this.counterService.openCounter(companyId, user, dto);
  }

  // No permission here: billing chooses any staff member as a trip's collector, and the service checks it is this caller
  @Post('handover')
  @HttpCode(HttpStatus.OK)
  async receiveDriverHandover(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: DriverHandoverDto) {
    return this.counterService.receiveDriverHandover(companyId, user, dto);
  }

  @Post('receive-collector')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CASH_DESK_RECONCILE)
  async receiveCollectorHandover(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: CollectorHandoverDto) {
    return this.counterService.receiveCollectorHandover(companyId, user, dto);
  }

  // The caller's own cash: anyone may be a driver, a field collector or a trip's collector
  @Get('my-cash')
  async getMyCash(@CurrentUser() user: RequestUser, @CompanyId() companyId: string) {
    return this.counterService.getMyCash(companyId, user.id);
  }

  // Daily closing: the counted cash moves to office cash
  @Post('close')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CASH_DESK_CLOSE)
  async closeCounter(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: CloseCounterDto) {
    return this.counterService.closeCounter(companyId, user, dto);
  }
}
