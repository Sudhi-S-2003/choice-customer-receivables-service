import { BadRequestException, Injectable, ConflictException } from '@nestjs/common';
import { Prisma, TenderMode } from '@prisma/client';
import {
  DOCUMENT_SERIES,
  ERROR_CODES,
  KAFKA_EVENTS,
  KAFKA_TOPICS,
} from '../../common/constants/business.constants';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { fromDbDate, toDbDate } from '../../common/utils/date.util';
import { documentNumberYear } from '../../common/utils/document-sequence.util';
import { PaymentComponentDto } from './dto/receivables.dto';

type Tx = Prisma.TransactionClient;

const OVERPAYMENT_EPS = new Prisma.Decimal('0.004');
/** An open bill a payment can take from. */
type OpenBill = { id: string; ref: string; billDate: Date; pending: Prisma.Decimal };

export interface BillAllocationPlan {
  billId: string;
  ref: string;
  amount: Prisma.Decimal;
}

export interface AllocationRequest {
  customerId: string;
  amount: Prisma.Decimal;
  // Only these bills, oldest first, the last possibly in part. Absent: every open bill
  billIds?: string[];
}

export interface MintReceiptInput {
  companyId: string;
  customerId: string;
  orderId?: string | null;
  tripId?: string | null;
  context: string;
  total: Prisma.Decimal;
  change?: Prisma.Decimal;
  cashCustody: string;
  createdBy: string;
  components: PaymentComponentDto[];
  allocations: BillAllocationPlan[];
  /** A Tally bring-in only: when it happened (the voucher's date), its key and its Tally origin. */
  createdAt?: Date;
  sourceRequestId?: string;
  tally?: { tallyMasterId: number; tallyVoucherNo: string | null; tallyBroughtInAt: Date; tallyBroughtInBy: string };
  /** A Tally bring-in only: the number already settled (Tally's, kept by broughtInNo); otherwise the series' next is taken. */
  receiptNo?: string;
}

export type MintedReceipt = Prisma.ReceiptGetPayload<{
  include: { components: true; allocations: true };
}>;

/**
 * Bill-Wise Ledger Engine: allocation, receipt numbering and receipt minting.
 * All methods run inside the caller's transaction.
 */
@Injectable()
export class ReceiptLedgerService {
  constructor(private readonly outbox: OutboxService) {}

  sumComponents(components: PaymentComponentDto[]): Prisma.Decimal {
    return components.reduce((acc, c) => acc.plus(dec(c.amount)), ZERO);
  }

  sumCash(components: PaymentComponentDto[]): Prisma.Decimal {
    return components
      .filter((c) => c.mode === TenderMode.CASH)
      .reduce((acc, c) => acc.plus(dec(c.amount)), ZERO);
  }

  /** Trims references and enforces them where the bank needs one (cheque number, UTR). */
  normalizeTenders(components: PaymentComponentDto[]): PaymentComponentDto[] {
    const out = components.map((c) => ({ ...c, reference: c.reference?.trim() || undefined }));
    for (const c of out) {
      if ((c.mode === TenderMode.CHEQUE || c.mode === TenderMode.BANK) && !c.reference) {
        throw new BadRequestException({
          error: ERROR_CODES.REFERENCE_REQUIRED,
          message: `${c.mode === TenderMode.CHEQUE ? 'Cheque number' : 'Bank transfer reference'} is required.`,
        });
      }
    }
    return out;
  }

  /**
   * Splits a payment across open bills, oldest bill date first. With `billIds` only those bills are settled. Advances are
   * not modelled, so a payment above what the target bills owe is refused. The customer's outstanding falls by the
   * amount allocated, so it always tracks bill-wise pending.
   */
  async allocate(tx: Tx, req: AllocationRequest): Promise<BillAllocationPlan[]> {
    if (req.amount.lte(0)) {
      throw new BadRequestException({ error: ERROR_CODES.NO_AMOUNT, message: 'Enter the amount received.' });
    }
    const targets = req.billIds ? await this.selectedBills(tx, req.customerId, req.billIds) : await this.oldestBills(tx, req.customerId, req.amount);
    if (req.billIds && targets.length !== new Set(req.billIds).size) {
      throw new BadRequestException({
        error: ERROR_CODES.BILL_NOT_OPEN,
        message: 'One of the selected bills is not open any more.',
        details: { billIds: req.billIds },
      });
    }
    const owed = targets.reduce((acc, b) => acc.plus(b.pending), ZERO);
    if (req.amount.gt(owed.plus(OVERPAYMENT_EPS))) {
      throw new BadRequestException({
        error: ERROR_CODES.OVERPAYMENT,
        message: `${formatInr(req.amount)} is more than the ${formatInr(owed)} due on ${req.billIds ? 'the selected bills' : 'open bills'}. Advance receipts are not supported yet.`,
        details: { amount: toNumber(req.amount), owed: toNumber(owed) },
      });
    }

    const plan: BillAllocationPlan[] = [];
    let left = req.amount;
    for (const b of targets) {
      if (left.lte(0)) break;
      const amount = Prisma.Decimal.min(b.pending, left);
      plan.push({ billId: b.id, ref: b.ref, amount });
      left = left.minus(amount);
    }

    for (const a of plan) {
      // Guarded decrement: fails if a concurrent receipt already consumed this balance
      const res = await tx.customerBill.updateMany({
        where: { id: a.billId, pending: { gte: a.amount } },
        data: { pending: { decrement: a.amount } },
      });
      if (res.count !== 1) {
        throw new ConflictException({
          error: ERROR_CODES.COLLECTION_CONFLICT,
          message: `Bill ${a.ref} was settled concurrently; retry the collection`,
        });
      }
    }

    await tx.customer.update({
      where: { id: req.customerId },
      data: { currentOutstanding: { decrement: req.amount } },
    });
    return plan;
  }

  /** The chosen bills that are open, oldest first: at most 1,000 of them (RecordCollectionDto.billIds). */
  private selectedBills(tx: Tx, customerId: string, billIds: string[]): Promise<OpenBill[]> {
    return tx.$queryRaw<OpenBill[]>`
      SELECT id, ref, "billDate", pending FROM customer_bills
       WHERE id = ANY(${billIds}::text[]) AND "customerId" = ${customerId} AND pending > 0
       ORDER BY "billDate", ref, id LIMIT ${billIds.length}`;
  }

  /**
   * The customer's open bills, oldest first, as far as the amount reaches, and all of them when it is more: one read of one customer's
   * open bills (pending > 0 is written out: the partial index of them, which a value the client sends cannot prove), of which only
   * the bills the payment takes from come back.
   */
  private oldestBills(tx: Tx, customerId: string, amount: Prisma.Decimal): Promise<OpenBill[]> {
    return tx.$queryRaw<OpenBill[]>`
      SELECT id, ref, "billDate", pending
        FROM (SELECT id, ref, "billDate", pending, SUM(pending) OVER (ORDER BY "billDate", ref, id) - pending AS before
                FROM customer_bills WHERE "customerId" = ${customerId} AND pending > 0) open
       WHERE before < ${amount.toFixed(2)}::numeric
       ORDER BY "billDate", ref, id`;
  }

  /**
   * Atomically issues the next receipt number of this company's book for the current financial year, e.g. RCT-00044/26-27.
   */
  async nextReceiptNo(tx: Tx, companyId: string): Promise<string> {
    const fy = documentNumberYear();
    const key = `${DOCUMENT_SERIES.RECEIPT}:${companyId}:${fy}`;
    const rows = await tx.$queryRaw<{ issued: number }[]>`
      INSERT INTO document_sequences (key, "lastValue", "highestIssued", "updatedAt")
      VALUES (${key}, 1, 1, now())
      ON CONFLICT (key) DO UPDATE
        SET "lastValue" = document_sequences."lastValue" + 1,
            "highestIssued" = document_sequences."lastValue" + 1,
            "updatedAt" = now()
      RETURNING "lastValue" AS issued`;
    return `${DOCUMENT_SERIES.RECEIPT}-${String(rows[0].issued).padStart(5, '0')}/${fy}`;
  }

  async mint(tx: Tx, input: MintReceiptInput): Promise<MintedReceipt> {
    const receiptNo = input.receiptNo ?? (await this.nextReceiptNo(tx, input.companyId));
    return tx.receipt.create({
      data: {
        receiptNo,
        companyId: input.companyId,
        customerId: input.customerId,
        orderId: input.orderId ?? null,
        tripId: input.tripId ?? null,
        context: input.context,
        total: input.total,
        change: input.change ?? ZERO,
        cashAmount: this.sumCash(input.components),
        cashCustody: input.cashCustody,
        createdBy: input.createdBy,
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
        sourceRequestId: input.sourceRequestId ?? null,
        ...(input.tally ?? {}),
        components: {
          create: input.components.map((c) => ({
            mode: c.mode,
            amount: dec(c.amount),
            reference: c.reference ?? null,
            bankName: c.bankName ?? null,
            // A business date (YYYY-MM-DD): the day written on the cheque
            chequeDate: c.chequeDate ? toDbDate(c.chequeDate) : null,
            photoUrl: c.photoUrl ?? null,
          })),
        },
        allocations: {
          create: input.allocations.map((a) => ({
            billId: a.billId,
            ref: a.ref,
            amount: a.amount,
          })),
        },
      },
      include: { components: true, allocations: true },
    });
  }

  /**
   * Records choice.customer.receipt_minted. Call inside the minting transaction.
   */
  async publishMinted(tx: Tx, receipt: MintedReceipt) {
    await this.outbox.add(tx, {
      topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
      key: receipt.customerId,
      headers: { eventType: KAFKA_EVENTS.RECEIPT_MINTED },
      value: {
        eventType: KAFKA_EVENTS.RECEIPT_MINTED,
        receiptId: receipt.id,
        receiptNo: receipt.receiptNo,
        companyId: receipt.companyId,
        customerId: receipt.customerId,
        orderId: receipt.orderId,
        tripId: receipt.tripId,
        amount: toNumber(receipt.total),
        context: receipt.context,
        components: receipt.components.map((c) => ({
          mode: c.mode,
          amount: toNumber(c.amount),
          reference: c.reference,
        })),
        againstRefs: receipt.allocations.map((a) => a.ref),
        // Entered only in Tally and brought in: already in Tally, so nothing is posted back
        fromTally: receipt.tallyMasterId !== null,
        tallyMasterId: receipt.tallyMasterId,
        timestamp: receipt.createdAt.toISOString(),
      },
    });
  }

  toReceiptView(receipt: MintedReceipt) {
    return {
      id: receipt.id,
      receiptNo: receipt.receiptNo,
      customerId: receipt.customerId,
      orderId: receipt.orderId,
      tripId: receipt.tripId,
      total: toNumber(receipt.total),
      change: toNumber(receipt.change),
      context: receipt.context,
      components: receipt.components.map((c) => ({
        mode: c.mode,
        amount: toNumber(c.amount),
        reference: c.reference,
        bankName: c.bankName,
        chequeDate: c.chequeDate ? fromDbDate(c.chequeDate) : null,
        photoUrl: c.photoUrl,
      })),
      allocations: receipt.allocations.map((a) => ({
        billId: a.billId,
        ref: a.ref,
        amount: toNumber(a.amount),
      })),
      createdBy: receipt.createdBy,
      createdAt: receipt.createdAt.toISOString(),
      fromTally: receipt.tallyMasterId !== null,
      tallyMasterId: receipt.tallyMasterId,
      tallyVoucherNo: receipt.tallyVoucherNo,
    };
  }
}
