import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OfficeCashService } from './office-cash.service';
import {
  ApprovePettyDto,
  CashToMdDto,
  ContraDto,
  OfficeCashEntriesQueryDto,
  RaisePettyDto,
  RejectPettyDto,
  ReverseVoucherDto,
  SaveBankDto,
  SaveHeadDto,
  TallyCashLineDto,
  TallyContraDto,
  TallyMdDto,
  TallyPettyDto,
} from './dto/office-cash.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';
import { WithdrawTallyRequestDto } from '../../common/dto/tally-request.dto';

@ApiTags('Office Cash')
@ApiBearerAuth()
@Controller('office-cash')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OfficeCashController {
  constructor(private readonly officeCash: OfficeCashService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_VIEW)
  overview(@CompanyId() companyId: string) {
    return this.officeCash.overview(companyId);
  }

  // The book newest first, by keyset on (at, seq): the lines older than the overview's latest 200
  @Get('entries')
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_VIEW)
  entries(@CompanyId() companyId: string, @Query() query: OfficeCashEntriesQueryDto) {
    return this.officeCash.entries(companyId, query);
  }

  // GET /office-cash/petty, /cash-to-md and /contra, every voucher of a kind by page, were removed in 0.2.0 step 5-13 (API-CLEANUP
  // section 4, D2-51): the web reads the overview and /entries; the badge's waiting count stays

  // The petty vouchers awaiting approval, for the menu's badge: { count, capped }, counted to 1,000 at most (0.2.0)
  @Get('petty/waiting-count')
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_VIEW)
  pettyWaitingCount(@CompanyId() companyId: string) {
    return this.officeCash.pettyWaitingCount(companyId);
  }

  // What the voucher forms choose from, so whoever can raise one can read it
  @Get('lists')
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_VIEW, PERMISSIONS.OFFICE_CASH_CONTRA, PERMISSIONS.PETTY_CASH_RAISE, PERMISSIONS.CASH_LISTS_MANAGE)
  lists(@CompanyId() companyId: string) {
    return this.officeCash.lists(companyId);
  }

  @Post('cash-to-md')
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_MD_PAYOUT)
  cashToMd(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: CashToMdDto) {
    return this.officeCash.cashToMd(companyId, user, dto);
  }

  @Post('contra')
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_CONTRA)
  contra(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: ContraDto) {
    return this.officeCash.recordContra(companyId, user, dto);
  }

  @Post('petty')
  @RequirePermissions(PERMISSIONS.PETTY_CASH_RAISE)
  raisePetty(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: RaisePettyDto) {
    return this.officeCash.raisePetty(companyId, user, dto);
  }

  @Post('petty/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.PETTY_CASH_APPROVE)
  approvePetty(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: ApprovePettyDto) {
    return this.officeCash.approvePetty(companyId, user, id, dto);
  }

  @Post('petty/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.PETTY_CASH_APPROVE)
  rejectPetty(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: RejectPettyDto) {
    return this.officeCash.rejectPetty(companyId, user, id, dto);
  }

  // Stage 3, bring-in from Tally (tally-bring-in-contract.md): called by tally-sync-service with the supervisor's token.
  // dryRun answers { ok: true }; applied, { docId, docNo }. Refusals are 409 BRING_IN_REFUSED
  @Post('tally-bring-in/md')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TALLY_MANAGE)
  bringInMd(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: TallyMdDto) {
    return this.officeCash.bringInMd(companyId, user, dto);
  }

  @Post('tally-bring-in/petty')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TALLY_MANAGE)
  bringInPetty(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: TallyPettyDto) {
    return this.officeCash.bringInPetty(companyId, user, dto);
  }

  @Post('tally-bring-in/contra')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TALLY_MANAGE)
  bringInContra(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: TallyContraDto) {
    return this.officeCash.bringInContra(companyId, user, dto);
  }

  @Post('tally-bring-in/cash-line')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TALLY_MANAGE)
  bringInCashLine(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: TallyCashLineDto) {
    return this.officeCash.bringInCashLine(companyId, user, dto);
  }

  // :id is a voucher's id (CMD, CTR or PCV). A book line carries it as voucherId
  @Post(':id/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_REVERSE)
  reverse(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: ReverseVoucherDto) {
    return this.officeCash.reverse(companyId, user, id, dto);
  }

  // 0.2.0 piece 13a: takes back a reversal that waits for Tally and was not sent (409 TALLY_REQUEST_SENT, 503 TALLY_STATE_UNAVAILABLE)
  @Post(':id/tally-request/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_REVERSE)
  withdrawTallyRequest(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: WithdrawTallyRequestDto) {
    return this.officeCash.withdrawRequest(companyId, user, id, dto);
  }

  @Put('banks')
  @RequirePermissions(PERMISSIONS.CASH_LISTS_MANAGE)
  saveBank(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: SaveBankDto) {
    return this.officeCash.saveBank(companyId, user, dto);
  }

  @Put('heads')
  @RequirePermissions(PERMISSIONS.CASH_LISTS_MANAGE)
  saveHead(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: SaveHeadDto) {
    return this.officeCash.saveHead(companyId, user, dto);
  }
}
