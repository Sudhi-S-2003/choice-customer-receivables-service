import { customerSnapshot } from '../../common/utils/customer-snapshot';
import { BadRequestException, Injectable, ConflictException } from '@nestjs/common';
import { Prisma, RecordOrigin, TenderMode } from '@prisma/client';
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
import { financialYearOf } from '../../common/utils/financial-year.util';
import { tallyRequestView } from '../../common/utils/tally-request.util';
import type { TallyOriginColumns } from '../../common/utils/tally-bring-in.util';
import { billText } from '../../common/utils/voucher-number.util';
import type { NumberedBy } from '../../infrastructure/readers/tally-numbering-reader.service';
import { PaymentComponentDto } from './dto/receivables.dto';

type Tx = Prisma.TransactionClient;

const OVERPAYMENT_EPS = new Prisma.Decimal('0.004');
/** An open bill a payment can take from. */
// ref is the bill's number, shown only (nullable, 0.2.0 piece 13): the bill is its id
type OpenBill = { id: string; ref: string | null; billDate: Date; pending: Prisma.Decimal };

export interface BillAllocationPlan {
  billId: string;
  ref: string | null;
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
  tally?: TallyOriginColumns;
  /** A Tally bring-in only: the number already settled (Tally's, kept by broughtInNo), or null when Tally gave it none (0.2.0 step 4-4: never minted). */
  receiptNo?: string | null;
  /**
   * Who numbers the RCT series of this company, read by the caller before its transaction (seriesNumberedBy, 0.2.0 step 4-3): 'ERP'
   * takes the series' next number; TALLY, UNKNOWN or absent saves the receipt unnumbered (receiptNo null, everything else as usual), and
   * voucher.numbered brings Tally's number (TallyNumbersService). Ignored when receiptNo is given (null included: a bring-in).
   */
  numberedBy?: NumberedBy;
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
          message: `${billText(a.ref)} was settled concurrently; retry the collection`,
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
       WHERE id = ANY(${billIds}::uuid[]) AND "customerId" = ${customerId}::uuid AND pending > 0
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
                FROM customer_bills WHERE "customerId" = ${customerId}::uuid AND pending > 0) open
       WHERE before < ${amount.toFixed(2)}::numeric
       ORDER BY "billDate", ref, id`;
  }

  /**
   * Atomically issues the next receipt number of this company's book for the financial year of `at` (now; a test passes the 1 April
   * rollover), e.g. RCT-00044/26-27. Only where the RCT series is the ERP's, or for a bring-in's number on the series (broughtInNo).
   */
  async nextReceiptNo(tx: Tx, companyId: string, at: Date = new Date()): Promise<string> {
    const fy = documentNumberYear(at);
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
    // Its moment, one instant for its number's year, its createdAt (the date Tally files it under) and its financial year (0.2.0 step
    // 5-2: the number is unique per book and financial year), so the three never straddle a 1 April midnight
    const at = input.createdAt ?? new Date();
    // Numbered here only on an ERP series (0.2.0 step 4-3); otherwise unnumbered until Tally's number comes (invoicedAt is the issued state)
    const receiptNo = input.receiptNo !== undefined ? input.receiptNo : input.numberedBy === 'ERP' ? await this.nextReceiptNo(tx, input.companyId, at) : null;
    // What the receipt shows as after it (0.2.0 B14), read inside the transaction that took the money: the bills and the
    // customer it decremented are locked by it, so these are exactly the balances it left
    const billIds = [...new Set(input.allocations.map((a) => a.billId))];
    const [bills, customer] = await Promise.all([
      billIds.length ? tx.customerBill.findMany({ where: { id: { in: billIds } }, select: { id: true, pending: true }, take: billIds.length }) : Promise.resolve([]),
      tx.customer.findUnique({ where: { id: input.customerId }, select: { currentOutstanding: true } }),
    ]);
    const pendingOf = new Map(bills.map((b) => [b.id, b.pending]));
    return tx.receipt.create({
      data: {
        receiptNo,
        companyId: input.companyId,
        customerId: input.customerId,
        // What its print shows, frozen now (0.2.0 C2, B14)
        customerSnapshot: await customerSnapshot(tx, input.customerId),
        outstandingAfter: customer?.currentOutstanding ?? null,
        orderId: input.orderId ?? null,
        tripId: input.tripId ?? null,
        context: input.context,
        total: input.total,
        change: input.change ?? ZERO,
        cashAmount: this.sumCash(input.components),
        cashCustody: input.cashCustody,
        createdBy: input.createdBy,
        createdAt: at,
        fy: financialYearOf(at),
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
            balanceAfter: pendingOf.get(a.billId) ?? null,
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
        fromTally: receipt.origin === RecordOrigin.TALLY,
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
      // The customer's outstanding just after this receipt (0.2.0 B14); null on a receipt from before 0.2.0
      outstandingAfter: receipt.outstandingAfter === null ? null : toNumber(receipt.outstandingAfter),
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
        // The bill's balance just after (0.2.0 B14): 0 is settled in full
        balanceAfter: a.balanceAfter === null ? null : toNumber(a.balanceAfter),
      })),
      createdBy: receipt.createdBy,
      createdAt: receipt.createdAt.toISOString(),
      // D2-40: CHOICE_ERP made in the app, TALLY typed in Tally and brought in (fromTally kept for the web and notification)
      origin: receipt.origin,
      fromTally: receipt.origin === RecordOrigin.TALLY,
      tallyMasterId: receipt.tallyMasterId,
      tallyVoucherNo: receipt.tallyVoucherNo,
      // 0.2.0 piece 13a: the receipt's undo (ACTIVE or REVERSED, who, when, why; the number kept), where its cash is, and its Tally
      // request (a reversal waiting for Tally) with the last refusal
      status: receipt.status ?? 'ACTIVE',
      reversedAt: receipt.reversedAt?.toISOString() ?? null,
      reversedBy: receipt.reversedBy ?? null,
      reverseReason: receipt.reverseReason ?? null,
      cashCustody: receipt.cashCustody,
      ...tallyRequestView({ ...receipt, tallyCancelFinal: receipt.tallyCancelFinal ?? false }),
    };
  }
}
