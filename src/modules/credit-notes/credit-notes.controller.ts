import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AccessToken } from '../../common/decorators/access-token.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';
import { CreditNotesService } from './credit-notes.service';
import { WithdrawTallyRequestDto } from '../../common/dto/tally-request.dto';
import {
  ApproveCreditNoteDto,
  CreditableInvoicesQueryDto,
  CreditNotePreviewDto,
  ListCreditNotesQueryDto,
  RaiseCreditNoteDto,
  RejectCreditNoteDto,
  ReverseCreditNoteDto,
  SetOffCreditDto,
  TallyCreditNoteDto,
} from './dto/credit-note.dto';

@ApiTags('Credit Notes')
@ApiBearerAuth()
@Controller('receivables/credit-notes')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CreditNotesController {
  constructor(private readonly creditNotes: CreditNotesService) {}

  @Post()
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_RAISE)
  raise(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: RaiseCreditNoteDto) {
    return this.creditNotes.raise(user, companyId, dto);
  }

  // The form's live check: no writes
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_RAISE)
  preview(@CompanyId() companyId: string, @Body() dto: CreditNotePreviewDto) {
    return this.creditNotes.preview(companyId, dto);
  }

  // Stage 3, bring-in from Tally (tally-bring-in-contract.md): called by tally-sync-service with the supervisor's token.
  // dryRun answers { ok: true }; applied, { docId, docNo }. Refusals are 409 BRING_IN_REFUSED
  @Post('tally-bring-in')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TALLY_MANAGE)
  bringInFromTally(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: TallyCreditNoteDto) {
    return this.creditNotes.bringInFromTally(user, companyId, dto);
  }

  @Get()
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_VIEW)
  list(@CompanyId() companyId: string, @Query() query: ListCreditNotesQueryDto) {
    return this.creditNotes.list(companyId, query);
  }

  // Before :id, or "invoices" would read as an id
  @Get('invoices')
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_VIEW)
  invoices(@CompanyId() companyId: string, @Query() query: CreditableInvoicesQueryDto) {
    return this.creditNotes.invoices(companyId, query);
  }

  // One invoice that can take a note, with what is left on each line (0.2.0 A8): the lines a picker reads on demand
  @Get('invoices/:orderId')
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_VIEW)
  invoice(@CompanyId() companyId: string, @Param('orderId', SafeIdPipe) orderId: string) {
    return this.creditNotes.invoice(companyId, orderId);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_VIEW)
  get(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.creditNotes.get(companyId, id);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_APPROVE)
  approve(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: ApproveCreditNoteDto) {
    return this.creditNotes.approve(user, companyId, id, dto);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_APPROVE)
  reject(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: RejectCreditNoteDto) {
    return this.creditNotes.reject(user, companyId, id, dto);
  }

  @Post(':id/set-off')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_SET_OFF)
  setOff(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: SetOffCreditDto) {
    return this.creditNotes.setOff(user, companyId, id, dto);
  }

  @Post(':id/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_REVERSE)
  reverse(@CurrentUser() user: RequestUser, @AccessToken() token: string, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: ReverseCreditNoteDto) {
    return this.creditNotes.reverse(user, token, companyId, id, dto);
  }

  // 0.2.0 piece 13a: takes back a reversal or set-off that waits for Tally and was not sent. The permission of the request itself:
  // customer:credit_note_reverse for a reversal, customer:credit_note_set_off for a set-off (checked against the open request)
  @Post(':id/tally-request/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CREDIT_NOTE_REVERSE, PERMISSIONS.CREDIT_NOTE_SET_OFF)
  withdrawTallyRequest(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: WithdrawTallyRequestDto) {
    return this.creditNotes.withdrawRequest(user, companyId, id, dto);
  }
}
