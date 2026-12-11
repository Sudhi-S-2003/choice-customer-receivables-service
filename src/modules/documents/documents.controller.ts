import { BadRequestException, Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FastifyReply } from 'fastify';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';
import { sendRenderedPdf } from '../../infrastructure/render/document-render.client';
import { ReceivablesDocumentsService, VOUCHER_KINDS, VoucherKind } from './receivables-documents.service';

/**
 * Receivables' printed documents as PDFs (0.2.0 D2-48): the one file a person sees, prints, downloads, and that is e-mailed.
 * Each route keeps the permission of reading that record, in the caller's book (another book's is the same 404 as none);
 * notification reaches the receipt and the statement with its service token, as it reaches compliance's invoice. Answers are
 * private, no-store and nosniff (sendRenderedPdf).
 */
@ApiTags('Documents')
@ApiBearerAuth()
@Controller()
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DocumentsController {
  constructor(private readonly documents: ReceivablesDocumentsService) {}

  @Get('receivables/receipts/:id/pdf')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW, PERMISSIONS.RECEIVABLES_COLLECT)
  async receipt(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query('download') download: string | undefined, @Res() reply: FastifyReply) {
    sendRenderedPdf(reply, await this.documents.receiptPdf(companyId, id), download === 'true');
  }

  @Get('customers/:id/statement/pdf')
  @RequirePermissions(PERMISSIONS.CUSTOMER_LEDGER_VIEW)
  async statement(
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Query('kind') kind: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('download') download: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    const k = kind ?? 'OPEN_BILLS';
    if (k !== 'ACCOUNT' && k !== 'OPEN_BILLS') throw new BadRequestException({ error: 'INVALID_KIND', message: 'kind is ACCOUNT or OPEN_BILLS' });
    sendRenderedPdf(reply, await this.documents.statementPdf(companyId, id, k, from, to), download === 'true');
  }

  @Get('office-cash/vouchers/:kind/:id/pdf')
  @RequirePermissions(PERMISSIONS.OFFICE_CASH_VIEW)
  async voucher(@CompanyId() companyId: string, @Param('kind') kind: string, @Param('id', SafeIdPipe) id: string, @Query('download') download: string | undefined, @Res() reply: FastifyReply) {
    if (!(VOUCHER_KINDS as readonly string[]).includes(kind)) throw new BadRequestException({ error: 'INVALID_KIND', message: `kind is one of ${VOUCHER_KINDS.join(', ')}` });
    sendRenderedPdf(reply, await this.documents.voucherPdf(companyId, kind as VoucherKind, id), download === 'true');
  }
}
