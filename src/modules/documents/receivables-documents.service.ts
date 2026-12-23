import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PettyVoucherStatus, Prisma, RecordOrigin } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { frozenCustomer } from '../../common/utils/customer-snapshot';
import { businessDateOf, businessToday, daysBetween, dayRange, fromDbDate, parseBusinessDate } from '../../common/utils/date.util';
import { toNumber } from '../../common/utils/money.util';
import { NUMBER_PENDING_TEXT } from '../../common/utils/voucher-number.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { DocumentRenderClient, RenderedDocument } from '../../infrastructure/render/document-render.client';

/** A statement holds at most this many moves and open bills; past them it says so (the closing balance still counts all). */
const STATEMENT_MAX_LINES = 500;
const STATEMENT_MAX_BILLS = 200;
const PARTICULARS: Record<string, string> = { INVOICE: 'Bill', OPENING_BILL: 'Opening bill', RECEIPT: 'Payment', CREDIT_NOTE: 'Credit note', CASH_REFUND: 'Cash refund', CREDIT_NOTE_REVERSAL: 'Credit note reversed', RECEIPT_REVERSAL: 'Payment reversed' };
export const VOUCHER_KINDS = ['petty', 'cash-to-md', 'contra', 'refund'] as const;
export type VoucherKind = (typeof VOUCHER_KINDS)[number];

const n = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? 0 : toNumber(v));
const party = (c: any) => ({ name: c?.name ?? '', code: c?.code ?? null, address: c?.address ?? null, city: c?.area ?? null, pincode: c?.pincode ?? null, stateCode: c?.stateCode ?? null, gstin: c?.gstin ?? null, phone: c?.phone ?? null });

/**
 * A receipt, credit note or office cash voucher waiting for its number from Tally (0.2.0 step 4-3) is not printed: a paper voucher
 * never goes out without the number Tally gives it (409 NUMBER_PENDING). The render cache keys on the content, so once the number
 * comes the next print draws it with the number. A document brought in from a Tally voucher with no number (0.2.0 step 4-4) never gets one:
 * the same refusal, in its own words.
 */
const numberPending = (what: string, id: string, origin?: RecordOrigin) =>
  new ConflictException({
    error: ERROR_CODES.NUMBER_PENDING,
    message:
      origin === RecordOrigin.TALLY
        ? `This ${what} was brought in from Tally, where it has no number: it is not printed without one`
        : `This ${what} is waiting for its number from Tally: it can be printed once the number comes`,
    details: { id },
  });

/**
 * Receivables' printed documents (0.2.0 D2-48): the receipt, the customer statement and the office cash vouchers, each one
 * PDF drawn by document-render-service from this service's frozen data (the customer as the receipt or note was made for
 * them, C2; the balances a receipt left, B14). The same file is shown, printed, downloaded and e-mailed. The caller has
 * already been checked by the route (permission, and the book: another book's document is the same 404 as none).
 */
@Injectable()
export class ReceivablesDocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly compliance: ComplianceSettingsReaderService,
    private readonly orders: OrderReaderService,
    private readonly staff: StaffReaderService,
    private readonly render: DocumentRenderClient,
  ) {}

  async receiptPdf(companyId: string, id: string): Promise<RenderedDocument> {
    const r = await this.prisma.receipt.findFirst({
      where: { id, companyId },
      include: { components: { orderBy: { id: 'asc' } }, allocations: { orderBy: { id: 'asc' }, include: { bill: { select: { billDate: true, amount: true } } } }, customer: true },
    });
    if (!r) throw new NotFoundException({ error: ERROR_CODES.RECEIPT_NOT_FOUND, message: `Receipt ${id} does not exist` });
    if (r.receiptNo === null) throw numberPending('receipt', r.id, r.origin);
    const [seller, orders, names] = await Promise.all([
      this.compliance.sellerOf(companyId),
      r.orderId ? this.orders.ordersOf([r.orderId]) : Promise.resolve(new Map()),
      this.staff.namesOf([r.createdBy]),
    ]);
    const order = r.orderId ? orders.get(r.orderId) : undefined;
    const data = {
      receiptNo: r.receiptNo,
      receivedAt: r.createdAt.toISOString(),
      context: r.context,
      seller,
      customer: party(frozenCustomer(r.customer, r.customerSnapshot)),
      invoice: order?.invoiceNo ? { invoiceNo: order.invoiceNo, invoiceTotal: n(order.grandTotal) } : null,
      tenders: r.components.map((c) => ({ mode: c.mode, amount: n(c.amount), reference: c.reference, bankName: c.bankName, chequeDate: c.chequeDate ? fromDbDate(c.chequeDate) : null })),
      total: n(r.total),
      change: n(r.change),
      bills: r.allocations.map((a) => ({ billRef: a.ref ?? NUMBER_PENDING_TEXT, billDate: fromDbDate(a.bill.billDate), billAmount: n(a.bill.amount), applied: n(a.amount), balanceAfter: n(a.balanceAfter) })),
      // Frozen at the receipt (B14); every receipt of 0.2.0 has it (a clean install)
      outstandingAfter: n(r.outstandingAfter),
      receivedBy: names.get(r.createdBy) ?? null,
    };
    return this.render.render('receipt', { companyId, docId: r.id, version: r.createdAt.toISOString(), final: true, data });
  }

  /**
   * The customer statement: of account for a period (from and to, business dates, at most a year) with its opening and closing
   * balances and the bills open today, or of open bills alone.
   */
  async statementPdf(companyId: string, customerId: string, kind: 'ACCOUNT' | 'OPEN_BILLS', from?: string, to?: string): Promise<RenderedDocument> {
    const customer = await this.prisma.customer.findFirst({ where: { id: customerId, companyId } });
    if (!customer) throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_NOT_FOUND, message: `Customer ${customerId} does not exist` });
    const today = businessToday();
    let period: { from: string; to: string } | null = null;
    let opening: number | null = null;
    let closing: number | null = null;
    let lines: { date: string; particulars: string; ref: string; debit: number; credit: number; balance: number }[] | undefined;
    let linesTruncated = false;
    if (kind === 'ACCOUNT') {
      const start = parseBusinessDate(from);
      const end = parseBusinessDate(to);
      // One day to 366, both dates counted (a year, a leap year's too)
      if (start > end || daysBetween(start, end) + 1 > 366) throw new BadRequestException({ error: ERROR_CODES.RANGE_TOO_LARGE, message: 'A statement covers one day to one year: check the dates.' });
      period = { from: start, to: end };
      const range = dayRange(start, end);
      const before = await this.prisma.$queryRaw<{ balance: Prisma.Decimal }[]>`
        SELECT COALESCE(SUM(amount), 0) AS balance FROM v_customer_ledger_moves WHERE customer_id = ${customerId}::uuid AND at < ${range.gte!}`;
      const moves = await this.prisma.$queryRaw<{ at: Date; amount: Prisma.Decimal; ref: string | null; kind: string }[]>`
        SELECT at, amount, ref, kind FROM v_customer_ledger_moves
         WHERE customer_id = ${customerId}::uuid AND at >= ${range.gte!} AND at < ${range.lt!}
         ORDER BY at, kind, ref LIMIT ${STATEMENT_MAX_LINES + 1}`;
      linesTruncated = moves.length > STATEMENT_MAX_LINES;
      opening = n(before[0]?.balance);
      let balance = opening;
      lines = moves.slice(0, STATEMENT_MAX_LINES).map((m) => {
        const amount = n(m.amount);
        balance += amount;
        return { date: businessDateOf(m.at), particulars: PARTICULARS[m.kind] ?? m.kind, ref: m.ref ?? NUMBER_PENDING_TEXT, debit: amount > 0 ? amount : 0, credit: amount < 0 ? -amount : 0, balance: Math.round(balance * 100) / 100 };
      });
      if (linesTruncated) {
        const all = await this.prisma.$queryRaw<{ balance: Prisma.Decimal }[]>`
          SELECT COALESCE(SUM(amount), 0) AS balance FROM v_customer_ledger_moves WHERE customer_id = ${customerId}::uuid AND at < ${range.lt!}`;
        closing = n(all[0]?.balance);
      } else {
        closing = Math.round(balance * 100) / 100;
      }
    }
    const bills = await this.prisma.customerBill.findMany({
      where: { companyId, customerId, pending: { gt: 0 } },
      orderBy: [{ dueDate: 'asc' }, { ref: 'asc' }, { id: 'asc' }],
      take: STATEMENT_MAX_BILLS + 1,
      select: { ref: true, billDate: true, dueDate: true, amount: true, pending: true },
    });
    const seller = await this.compliance.sellerOf(companyId);
    const data = {
      kind,
      seller,
      customer: party(customer),
      period,
      opening,
      closing,
      lines,
      linesTruncated,
      bills: bills.slice(0, STATEMENT_MAX_BILLS).map((b) => ({ billRef: b.ref ?? NUMBER_PENDING_TEXT, billDate: fromDbDate(b.billDate), dueDate: fromDbDate(b.dueDate), amount: n(b.amount), pending: n(b.pending), overdueDays: Math.max(0, daysBetween(fromDbDate(b.dueDate), today)) })),
      billsTruncated: bills.length > STATEMENT_MAX_BILLS,
      asAt: today,
      // To the minute: a statement asked again within the minute is served from the render cache
      generatedAt: new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString(),
    };
    // Made on the day: its version is the day (the cache also keys on the content, so a new move draws it again)
    return this.render.render('statement', { companyId, docId: period ? `${customerId}:ACCOUNT:${period.from}:${period.to}` : `${customerId}:OPEN_BILLS`, version: today, final: true, data });
  }

  /** An office cash voucher by its kind and id: petty cash, cash to MD, Contra, or the cash refund of a credit note. */
  async voucherPdf(companyId: string, kind: VoucherKind, id: string): Promise<RenderedDocument> {
    const notFound = () => new NotFoundException({ error: ERROR_CODES.VOUCHER_NOT_FOUND, message: `Voucher ${id} does not exist` });
    const seller = await this.compliance.sellerOf(companyId);
    if (kind === 'petty') {
      const v = await this.prisma.pettyVoucher.findFirst({ where: { id, companyId }, include: { head: true } });
      if (!v) throw notFound();
      if (v.voucherNo === null) throw numberPending('voucher', v.id, v.origin);
      const names = await this.staff.namesOf([v.createdBy, v.decidedBy ?? '', v.reversedBy ?? ''].filter(Boolean));
      return this.render.render('office-voucher', {
        companyId,
        docId: v.id,
        version: `${v.status}:${(v.reversedAt ?? v.decidedAt ?? v.createdAt).toISOString()}`,
        // Paid, or paid and reversed since: before that it is a request
        final: v.status === PettyVoucherStatus.PAID || v.status === PettyVoucherStatus.REVERSED,
        data: {
          kind: 'PETTY_CASH',
          voucherNo: v.voucherNo,
          at: (v.paidAt ?? v.createdAt).toISOString(),
          seller,
          amount: n(v.amount),
          paidTo: v.paidTo,
          head: v.head.name,
          headGroup: v.head.group,
          note: v.note,
          status: v.status,
          preparedBy: names.get(v.createdBy) ?? null,
          approvedBy: v.decidedBy ? (names.get(v.decidedBy) ?? null) : null,
          approvedAt: v.decidedAt?.toISOString() ?? null,
          reversal: v.reversedAt ? { at: v.reversedAt.toISOString(), by: v.reversedBy ? (names.get(v.reversedBy) ?? null) : null, reason: v.reversalReason } : null,
        },
      });
    }
    if (kind === 'cash-to-md') {
      const v = await this.prisma.mdCashVoucher.findFirst({ where: { id, companyId } });
      if (!v) throw notFound();
      if (v.voucherNo === null) throw numberPending('voucher', v.id, v.origin);
      const names = await this.staff.namesOf([v.createdBy, v.reversedBy ?? ''].filter(Boolean));
      return this.render.render('office-voucher', {
        companyId,
        docId: v.id,
        version: (v.reversedAt ?? v.createdAt).toISOString(),
        final: true,
        data: {
          kind: 'CASH_TO_MD',
          voucherNo: v.voucherNo,
          at: v.createdAt.toISOString(),
          seller,
          amount: n(v.amount),
          paidTo: v.debitLedger,
          debitLedger: v.debitLedger,
          creditLedger: v.creditLedger,
          note: v.note,
          preparedBy: names.get(v.createdBy) ?? null,
          reversal: v.reversedAt ? { at: v.reversedAt.toISOString(), by: v.reversedBy ? (names.get(v.reversedBy) ?? null) : null, reason: v.reversalReason } : null,
        },
      });
    }
    if (kind === 'contra') {
      const v = await this.prisma.contraVoucher.findFirst({ where: { id, companyId }, include: { fromBank: { select: { name: true } }, toBank: { select: { name: true } } } });
      if (!v) throw notFound();
      if (v.voucherNo === null) throw numberPending('voucher', v.id, v.origin);
      const names = await this.staff.namesOf([v.createdBy, v.reversedBy ?? ''].filter(Boolean));
      const office = 'Office cash';
      return this.render.render('office-voucher', {
        companyId,
        docId: v.id,
        version: (v.reversedAt ?? v.createdAt).toISOString(),
        final: true,
        data: {
          kind: 'CONTRA',
          voucherNo: v.voucherNo,
          at: v.createdAt.toISOString(),
          seller,
          amount: n(v.amount),
          contra: { type: v.type, from: v.fromBank?.name ?? office, to: v.toBank?.name ?? office, reference: v.reference },
          note: v.note,
          preparedBy: names.get(v.createdBy) ?? null,
          reversal: v.reversedAt ? { at: v.reversedAt.toISOString(), by: v.reversedBy ? (names.get(v.reversedBy) ?? null) : null, reason: v.reversalReason } : null,
        },
      });
    }
    // The cash refund of a credit note: the note's own number, its customer as the note was made for them (C2)
    const note = await this.prisma.creditNote.findFirst({ where: { id, companyId, refundCash: true, issuedAt: { not: null } }, include: { customer: true } });
    if (!note) throw notFound();
    if (note.cnNo === null) throw numberPending('refund voucher', note.id);
    const names = await this.staff.namesOf([note.decidedBy ?? '', note.createdBy].filter(Boolean));
    return this.render.render('office-voucher', {
      companyId,
      docId: note.id,
      version: (note.reversedAt ?? note.issuedAt!).toISOString(),
      final: true,
      data: {
        kind: 'REFUND',
        voucherNo: note.cnNo,
        at: note.issuedAt!.toISOString(),
        seller,
        amount: n(note.cashRefunded),
        refund: { customer: party(frozenCustomer(note.customer, note.customerSnapshot)), creditNoteNo: note.cnNo, creditNoteDate: businessDateOf(note.issuedAt!), invoiceNo: note.invoiceNo },
        note: note.note,
        preparedBy: names.get(note.createdBy) ?? null,
        approvedBy: note.decidedBy ? (names.get(note.decidedBy) ?? null) : null,
        approvedAt: note.decidedAt?.toISOString() ?? null,
        reversal: note.reversedAt ? { at: note.reversedAt.toISOString(), reason: note.reversalReason } : null,
      },
    });
  }
}
