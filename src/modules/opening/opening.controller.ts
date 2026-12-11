import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { FastifyReply } from 'fastify';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { PostOpeningDto, PreviewOpeningDto, PreviewOpeningQueryDto } from './dto/opening.dto';
import { OpeningService } from './opening.service';

function sendCsv(reply: FastifyReply, fileName: string, csv: string) {
  reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${fileName}"`).send(csv);
}

/**
 * Opening balances this service owns, per company: customer outstandings (bill-wise) and cash and bank balances.
 * Every route is for the supervisor. Static paths, so they win over CustomersController's /customers/:id routes.
 */
@ApiTags('Opening Balances')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Company-Id', required: false, description: 'CTL (default) or FS' })
@Controller('customers/opening')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OpeningController {
  constructor(private readonly opening: OpeningService) {}

  @Get('sample.csv')
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async billsSample(@CompanyId() companyId: string, @Res() reply: FastifyReply) {
    sendCsv(reply, 'opening-customer-bills-sample.csv', await this.opening.billsSampleCsv(companyId));
  }

  // Checks every row; saves nothing
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async previewBills(@CompanyId() companyId: string, @Query() query: PreviewOpeningQueryDto, @Body() dto: PreviewOpeningDto) {
    return this.opening.previewBills(companyId, dto.csv, query);
  }

  @Post('post')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async postBills(@CompanyId() companyId: string, @CurrentUser() user: RequestUser, @Body() dto: PostOpeningDto) {
    return this.opening.postBills(companyId, user, dto);
  }

  @Get('cash-bank/sample.csv')
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  cashBankSample(@Res() reply: FastifyReply) {
    sendCsv(reply, 'opening-cash-bank-sample.csv', this.opening.cashBankSampleCsv());
  }

  // Checks every row; saves nothing
  @Post('cash-bank/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async previewCashBank(@CompanyId() companyId: string, @Query() query: PreviewOpeningQueryDto, @Body() dto: PreviewOpeningDto) {
    return this.opening.previewCashBank(companyId, dto.csv, query);
  }

  @Post('cash-bank/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async postCashBank(@CompanyId() companyId: string, @CurrentUser() user: RequestUser, @Body() dto: PostOpeningDto) {
    return this.opening.postCashBank(companyId, user, dto);
  }

  // GET /customers/opening/status was removed in 0.2.0 step 5-13 (API-CLEANUP section 2): GET /inventory/opening/status answers
  // for every kind, from this service's contract views

  // Idempotent, so inventory-godown-service's go-live can call it again after a timeout
  @Post('lock')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async lock(@CompanyId() companyId: string, @CurrentUser() user: RequestUser) {
    return this.opening.lock(companyId, user);
  }
}
