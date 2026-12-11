import { Injectable } from '@nestjs/common';
import { OfficeCashKind, Prisma, TenderMode } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CASH_CUSTODY, CUSTOMER_AUDIT_ACTIONS, DOCUMENT_SERIES, ERROR_CODES, RECEIPT_CONTEXT } from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { assertSameBringIn, bringInRefused, broughtInNo, BringInResult, NumberHolder, originColumns, runBringIn, tallyRefs, tallyVoucherText, voucherInstant } from '../../common/utils/tally-bring-in.util';import { BOOK_TX_OPTIONS, OfficeCashBookService } from '../office-cash/office-cash-book.service';
import { BillAllocationPlan, ReceiptLedgerService } from './receipt-ledger.service';
import { PaymentComponentDto, TallyReceiptDto } from './dto/receivables.dto';
import { billText, receiptText } from '../../common/utils/voucher-number.util';
import { financialYearOf } from '../../common/utils/financial-year.util';
import { toDbDate } from '../../common/utils/date.util';

/** A value a hair above what is open still counts as what is open, as the demo's 0.004. */
const EPS = new Prisma.Decimal('0.004');

/**
 * Stage 3: a receipt entered only in Tally becomes an ERP collection receipt (tally-bring-in-contract.md; demo tally/bringIn.ts
 * bringInReceipt). Agst Ref only: tally-sync refuses a New Ref before calling, and every bill named must be open for the customer
 * with enough pending. The bills and the outstanding fall, the receipt keeps Tally's number (S1-17, broughtInNo; none when Tally gave it
 * none, 0.2.0 step 4-4: never minted), its origin is TALLY (D2-40), and the cash Tally put in the office
 * cash ledger lands in office cash as one FROM_TALLY line ("Receipt from X entered in Tally"): it never passed through a drawer,
 * a driver or a collector, so the receipt's custody is OFFICE and the counter closing never expects it.
 */
@Injectable()
export class TallyReceiptService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: ReceiptLedgerService,
    private readonly book: OfficeCashBookService,
  ) {}

  /** POST /receivables/tally-bring-in/receipt */
  async bringIn(user: RequestUser, companyId: string, dto: TallyReceiptDto): Promise<BringInResult> {
    const at = voucherInstant(dto.tallyOrigin.voucherDate);
    const total = dto.allocations.reduce((acc, a) => acc.plus(dec(a.amount)), ZERO);
    const find = async () => {
      const row = await this.prisma.receipt.findUnique({
        where: { companyId_sourceRequestId: { companyId, sourceRequestId: dto.sourceRequestId } },
        select: { id: true, receiptNo: true, customerId: true, total: true, tallyMasterId: true },
      });
      return row && assertSameBringIn(row.customerId === dto.customerId && row.total.equals(total) && row.tallyMasterId === dto.tallyOrigin.masterId, row);
    };

    return runBringIn(
      dto.dryRun,
      find,
      async (endIfDry) => {
        const customer = await this.prisma.customer.findFirst({ where: { id: dto.customerId, companyId } });
        if (!customer) {
          throw bringInRefused(ERROR_CODES.CUSTOMER_NOT_FOUND, `Customer ${dto.customerId} is not in the app. Add the customer first, or resolve this with a note: nothing was created.`);
        }
        const tendered = dto.tenders.reduce((acc, t) => acc.plus(dec(t.amount)), ZERO);
        if (!tendered.equals(total)) {
          throw bringInRefused(
            ERROR_CODES.COLLECTION_AMOUNT_MISMATCH,
            `This receipt in Tally takes ${formatInr(tendered)} into cash and bank but sets ${formatInr(total)} against bills. Correct it in Tally first.`,
            { tendered: toNumber(tendered), allocated: toNumber(total) },
          );
        }
        const components = await this.components(companyId, dto);
        const cash = this.ledger.sumCash(components);
        // One amount per bill, in the order Tally names them
        const byRef = new Map<string, Prisma.Decimal>();
        for (const a of dto.allocations) byRef.set(a.billRef.trim(), (byRef.get(a.billRef.trim()) ?? ZERO).plus(dec(a.amount)));

        return this.prisma.$transaction(async (tx) => {
          const allocations: BillAllocationPlan[] = [];
          for (const [ref, amount] of byRef) {
            // An invoice and an opening bill can share a reference: the open one is taken, the invoice before the opening bill. 0.2.0
            // step 5-3b: an invoice number is unique only per financial year (CTL's yearly series restart on 1 April) and Tally's Agst
            // Ref names no year, so a sale's bill dated after the receipt is never taken (Tally lists only the bills open on the voucher's
            // date); of those left, the oldest first, as before. An opening bill is one per customer and reference: not bounded
            const bill = await tx.customerBill.findFirst({
              where: { companyId, customerId: customer.id, ref, pending: { gt: 0 }, OR: [{ opening: true }, { billDate: { lte: toDbDate(dto.tallyOrigin.voucherDate) } }] },
              orderBy: [{ opening: 'asc' }, { billDate: 'asc' }, { id: 'asc' }],
            });
            if (!bill) throw bringInRefused(ERROR_CODES.BILL_NOT_OPEN, `Bill ${ref} is not open for ${customer.name} in the app.`, { billRef: ref });
            if (bill.pending.plus(EPS).lt(amount)) {
              throw bringInRefused(ERROR_CODES.OVERPAYMENT, `Bill ${ref} has only ${formatInr(bill.pending)} open in the app, and Tally received ${formatInr(amount)} against it.`, {
                billRef: ref,
                pending: toNumber(bill.pending),
                amount: toNumber(amount),
              });
            }
            const take = Prisma.Decimal.min(bill.pending, amount);
            // Guarded: a collection racing this one cannot take the same balance twice
            const res = await tx.customerBill.updateMany({ where: { id: bill.id, pending: { gte: take } }, data: { pending: { decrement: take } } });
            if (res.count !== 1) throw bringInRefused(ERROR_CODES.COLLECTION_CONFLICT, `Bill ${ref} was settled while this was brought in. Bring it in again.`, { billRef: ref });
            allocations.push({ billId: bill.id, ref: bill.ref, amount: take });
          }
          const taken = allocations.reduce((acc, a) => acc.plus(a.amount), ZERO);
          await tx.customer.update({ where: { id: customer.id }, data: { currentOutstanding: { decrement: taken } } });

          // Tally's number (where it is on the series, under the series' lock: before the book), or none when Tally gave it none
          const { no: receiptNo, note } = await broughtInNo(tx, dto, this.doc(companyId), (no) => this.holding(tx, companyId, no, financialYearOf(dto.tallyOrigin.voucherDate)));
          const receipt = await this.ledger.mint(tx, {
            receiptNo,
            companyId,
            customerId: customer.id,
            context: RECEIPT_CONTEXT.COLLECTION,
            total: taken,
            cashCustody: cash.gt(0) ? CASH_CUSTODY.OFFICE : CASH_CUSTODY.DESK,
            createdBy: user.id,
            components,
            allocations,
            createdAt: at,
            sourceRequestId: dto.sourceRequestId,
            tally: originColumns(dto, user),
          });
          let cashText = '';
          if (cash.gt(0)) {
            // Number first, then the book: the lock order every writer keeps
            const { balance } = await this.book.receive(tx, {
              companyId,
              kind: OfficeCashKind.FROM_TALLY,
              ref: receipt.receiptNo,
              amount: cash,
              narration: `Receipt from ${customer.name} entered in Tally`,
              actorId: user.id,
              voucherId: receipt.id,
            });
            cashText = `; ${formatInr(cash)} cash into office cash, now ${formatInr(balance)}`;
          }
          await tx.customerAuditLog.create({
            data: {
              companyId,
              action: CUSTOMER_AUDIT_ACTIONS.COLLECTION,
              customerId: customer.id,
              detail: `${receiptText(receipt.receiptNo, receipt.origin)}: ${formatInr(taken)} from ${customer.name} against ${allocations.map((a) => `${billText(a.ref)} ${formatInr(a.amount)}`).join(', ')}, brought in from ${tallyVoucherText(dto)} (${note})${cashText}`,
              actorId: user.id,
              actorRole: user.roleCode ?? 'UNKNOWN',
              refs: { receiptId: receipt.id, receiptNo: receipt.receiptNo, receiptContext: receipt.context, amount: toNumber(taken), against: allocations.map((a) => a.ref).join(', '), ...tallyRefs(dto) },
            },
          });
          await this.ledger.publishMinted(tx, receipt);
          endIfDry();
          return { id: receipt.id, receiptNo: receipt.receiptNo, customerId: receipt.customerId, total: receipt.total, tallyMasterId: receipt.tallyMasterId };
        }, BOOK_TX_OPTIONS);
      },
      (row) => ({ docId: row.id, docNo: row.receiptNo }),
      { field: 'receiptNo', series: DOCUMENT_SERIES.RECEIPT, label: this.doc(companyId).label, dto, holder: (no) => this.holding(this.prisma, companyId, no, financialYearOf(dto.tallyOrigin.voucherDate)) },
    );
  }

  private doc(companyId: string) {
    return { series: DOCUMENT_SERIES.RECEIPT, companyId, label: 'receipt' };
  }

  /**
   * The receipt of this book carrying this number in the financial year `fy` (the brought-in voucher's, from its date), reversed or
   * not: the unique key (companyId, receiptNo, fy), exact. One gone from Tally has given its number up, and the same number in another year is another receipt (0.2.0 step 5-2).
   */
  private async holding(client: Pick<Prisma.TransactionClient, 'receipt'>, companyId: string, no: string, fy: number): Promise<NumberHolder> {
    const row = await client.receipt.findFirst({ where: { companyId, receiptNo: no, fy, tallyGone: null }, select: { receiptNo: true, tallyMasterId: true } });
    return row && { no, tallyMasterId: row.tallyMasterId }; // Found by the number, so it is this one
  }

  /** Cash is the office cash ledger; a bank tender names a bank on the list and carries the Tally voucher as its reference. */
  private async components(companyId: string, dto: TallyReceiptDto): Promise<PaymentComponentDto[]> {
    const bankIds = [...new Set(dto.tenders.flatMap((t) => (t.mode === TenderMode.BANK && t.bankId ? [t.bankId] : [])))];
    const banks = bankIds.length ? await this.prisma.bankAccount.findMany({ where: { companyId, id: { in: bankIds } } }) : [];
    return dto.tenders.map((t) => {
      if (t.mode === TenderMode.CASH) return { mode: TenderMode.CASH, amount: t.amount };
      const bank = t.bankId ? banks.find((b) => b.id === t.bankId) : undefined;
      if (t.bankId && !bank) throw bringInRefused(ERROR_CODES.BANK_NOT_FOUND, `Bank ${t.bankId} is not on this company's list. Add it first, or resolve this with a note.`);
      return { mode: TenderMode.BANK, amount: t.amount, reference: `Tally ${dto.tallyOrigin.masterId}`, bankName: bank?.name };
    });
  }
}
