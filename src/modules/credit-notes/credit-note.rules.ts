import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { CreditNoteKind, CreditNoteReason, Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { LineAmounts, lineAmounts, orderTotals, OrderTotals, round2 } from '../../common/utils/gst-calc.util';
import { PRICE_DECIMALS } from '../../common/utils/customer-price.util';
import { dec, formatInr, ZERO } from '../../common/utils/money.util';
import { CreditItemFacts } from '../../infrastructure/readers/inventory-reader.service';
import { CreditableInvoice } from '../../infrastructure/readers/order-reader.service';
import { CreditNotePreviewDto } from './dto/credit-note.dto';

const D = Prisma.Decimal;
/** A value a hair above what is left still counts as what is left: floats arrive from a form. */
const EPS = new D('0.004');
const QTY_EPS = new D('0.0001');
const round3 = (n: Prisma.Decimal) => n.toDecimalPlaces(3, D.ROUND_HALF_UP);
/** A rate has up to 4 decimals, as a line's. */
const rate4 = (n: number) => dec(n).toDecimalPlaces(PRICE_DECIMALS, D.ROUND_HALF_UP);

export const CREDIT_NOTE_KIND_LABEL: Record<CreditNoteKind, string> = {
  GOODS_RETURN: 'Goods returned',
  PRICE_CORRECTION: 'Price correction',
  ON_ACCOUNT: 'On account',
};

export const CREDIT_NOTE_REASON_LABEL: Record<CreditNoteReason, string> = {
  GOODS_RETURNED: 'Goods returned by the customer',
  DAMAGED_IN_TRANSIT: 'Damaged on the way or on arrival',
  NEAR_EXPIRY: 'Near expiry or expired',
  WRONG_ITEM: 'Wrong item supplied',
  SHORT_SUPPLY: 'Short supply',
  RATE_CORRECTION: 'Rate billed too high',
  SCHEME: 'Scheme or promotion',
  OTHER: 'Other (note required)',
};

export interface BuiltLine extends LineAmounts {
  lineNo: number;
  itemId: string;
  sku: string;
  itemName: string;
  uom: string;
  hsnCode: string | null;
  orderItemId: string | null;
  qty: Prisma.Decimal | null;
  rate: Prisma.Decimal | null;
  gstRate: Prisma.Decimal;
  godownId: string | null;
  batchId: string | null;
}

export interface BuiltNote {
  kind: CreditNoteKind;
  customerId: string;
  order: CreditableInvoice | null;
  lines: BuiltLine[];
  totals: OrderTotals;
  isInterState: boolean;
  placeOfSupply: string | null;
  refundCash: boolean;
  approvalReasons: string[];
  hasGoods: boolean;
}

export interface EarlierLine {
  qty: Prisma.Decimal;
  returned: Prisma.Decimal;
  value: Prisma.Decimal;
}
export const NOTHING_TAKEN: EarlierLine = { qty: ZERO, returned: ZERO, value: ZERO };

/** What earlier live notes already took from one invoice: waiting and issued count, rejected and reversed do not. */
export interface EarlierCredit {
  /** Per invoice line: the quantity returned, its taxable value, and the value with price corrections. */
  byLine: Map<string, EarlierLine>;
  /** Their totals, which an invoice can never be credited past. */
  total: Prisma.Decimal;
  /** Their totals for notes with a cash refund. */
  refunds: Prisma.Decimal;
}

export interface BuildFacts {
  creditNoteLimit: Prisma.Decimal;
  companyStateCode: string;
  /** The on-account customer's state. */
  customerStateCode?: string;
  customerId: string;
  order: CreditableInvoice | null;
  /** On account: the items named on the lines. */
  items: Map<string, CreditItemFacts>;
  earlier: EarlierCredit;
  cashReceived: Prisma.Decimal;
}

export const NOTHING_EARLIER: EarlierCredit = { byLine: new Map(), total: ZERO, refunds: ZERO };

/** Cash that can still go back on an invoice: cash sales only (nothing on account), less earlier refunds and refunds waiting. */
export function refundableCash(order: Pick<CreditableInvoice, 'creditAmount'>, cashReceived: Prisma.Decimal, refunds: Prisma.Decimal): Prisma.Decimal {
  if (order.creditAmount.gt(0)) return ZERO;
  return Prisma.Decimal.max(0, cashReceived.minus(refunds));
}

const qtyText = (n: Prisma.Decimal) => n.toDecimalPlaces(3).toString();

/** Value-only line: the taxable value and its GST at the line's rate. */
const valueLine = (value: Prisma.Decimal, gstRate: Prisma.Decimal, interState: boolean) => lineAmounts(1, round2(value), gstRate, interState);

/** What a saved note holds that its request decided, for comparing a repeat of the same sourceRequestId. */
export interface SavedNoteRequest {
  kind: CreditNoteKind;
  orderId: string | null;
  customerId: string;
  reason: CreditNoteReason;
  note: string | null;
  refundCash: boolean;
  lines: { lineNo: number; itemId: string; orderItemId: string | null; qty: Prisma.Decimal | null; rate: Prisma.Decimal | null; taxableAmount: Prisma.Decimal }[];
}

/**
 * Whether a raise repeated with the same sourceRequestId asks for the note already saved: the same kind, invoice or
 * customer, reason, note, refund and lines. Anything else is a different request, refused with REQUEST_KEY_REUSED rather
 * than answered with the first note (API test, 11 Nov 2026: the key reused with 1 back instead of 2 returned the 2-back note).
 * The saved lines are in the request's order (lineNo is index + 1), and hold what buildNote made of each request line.
 */
export function sameRaiseRequest(dto: CreditNotePreviewDto, saved: SavedNoteRequest): boolean {
  const sameDec = (a: Prisma.Decimal | null, b: Prisma.Decimal | null) => (a === null || b === null ? a === b : a.equals(b));
  if (saved.kind !== dto.kind || saved.reason !== dto.reason) return false;
  if (saved.orderId !== (dto.orderId ?? null)) return false;
  if (dto.kind === CreditNoteKind.ON_ACCOUNT && saved.customerId !== dto.customerId) return false;
  if ((saved.note ?? null) !== (dto.note?.trim() || null)) return false;
  if (saved.refundCash !== !!dto.refundCash) return false;
  const lines = [...saved.lines].sort((a, b) => a.lineNo - b.lineNo);
  if (lines.length !== dto.lines.length) return false;
  return dto.lines.every((l, i) => {
    const s = lines[i];
    const hasQty = l.qty !== undefined && l.qty !== null;
    if (dto.kind === CreditNoteKind.ON_ACCOUNT) {
      if (s.itemId !== l.itemId) return false;
      if (hasQty) return sameDec(s.qty, round3(dec(l.qty as number))) && sameDec(s.rate, l.rate === undefined || l.rate === null ? null : rate4(l.rate));
      return s.qty === null && l.value !== undefined && l.value !== null && s.taxableAmount.equals(round2(dec(l.value)));
    }
    if (s.orderItemId !== (l.orderItemId ?? null)) return false;
    if (dto.kind === CreditNoteKind.GOODS_RETURN) return hasQty && sameDec(s.qty, round3(dec(l.qty as number)));
    return s.qty === null && l.value !== undefined && l.value !== null && s.taxableAmount.equals(round2(dec(l.value)));
  });
}

/** The reason's own rule, before anything is read. */
export function assertReasonNote(dto: Pick<CreditNotePreviewDto, 'reason' | 'note'>) {
  if (dto.reason === CreditNoteReason.OTHER && !dto.note?.trim()) {
    throw new BadRequestException({ error: ERROR_CODES.NOTE_REQUIRED, message: 'Add a note explaining the reason.' });
  }
}

/**
 * The demo's buildNote on exact decimals: amounts, caps and whether the supervisor must approve. Writes nothing and reads nothing,
 * so /preview and the real thing run the same rules. The caller holds the order's advisory lock when it matters.
 */
export function buildNote(dto: CreditNotePreviewDto, facts: BuildFacts): BuiltNote {
  assertReasonNote(dto);
  const { order, earlier } = facts;
  let lines: BuiltLine[];
  let isInterState: boolean;
  let placeOfSupply: string | null;
  let discount = ZERO;

  if (dto.kind === CreditNoteKind.ON_ACCOUNT) {
    placeOfSupply = facts.customerStateCode ?? null;
    isInterState = (facts.customerStateCode ?? facts.companyStateCode) !== facts.companyStateCode;
    lines = dto.lines.map((l, index) => {
      if (!l.itemId) throw new BadRequestException({ error: ERROR_CODES.ITEM_REQUIRED, message: 'Choose an item on every line: Tally lists an item even on a value-only line.' });
      const item = facts.items.get(l.itemId);
      if (!item) throw new NotFoundException({ error: ERROR_CODES.ITEM_NOT_FOUND, message: `Item ${l.itemId} does not exist` });
      const base = {
        lineNo: index + 1,
        itemId: item.id,
        sku: item.sku,
        itemName: item.name,
        uom: item.primaryUom,
        hsnCode: item.hsnCode,
        orderItemId: null,
        gstRate: item.gstRate,
        godownId: null,
        batchId: null,
      };
      if (l.qty !== undefined && l.qty !== null) {
        if (l.qty <= 0) throw new BadRequestException({ error: ERROR_CODES.NO_QTY, message: `${item.name}: enter the quantity returned.` });
        if (l.rate === undefined || l.rate === null || l.rate <= 0) throw new BadRequestException({ error: ERROR_CODES.RATE_REQUIRED, message: `${item.name}: enter the rate for the goods returned.` });
        const qty = round3(dec(l.qty));
        const rate = rate4(l.rate);
        return { ...base, qty, rate, ...lineAmounts(qty, rate, item.gstRate, isInterState) };
      }
      if (l.value === undefined || l.value === null || l.value <= 0) throw new BadRequestException({ error: ERROR_CODES.VALUE_REQUIRED, message: `${item.name}: enter the value to credit, before GST.` });
      return { ...base, qty: null, rate: null, ...valueLine(dec(l.value), item.gstRate, isInterState) };
    });
  } else {
    if (!order) throw new BadRequestException({ error: ERROR_CODES.INVOICE_REQUIRED, message: 'Choose the invoice.' });
    placeOfSupply = order.placeOfSupply;
    isInterState = order.isInterState;
    const seen = new Set<string>();
    lines = dto.lines.map((l, index) => {
      const src = order.lines.find((x) => x.lineId === l.orderItemId);
      if (!src) throw new BadRequestException({ error: ERROR_CODES.LINE_REQUIRED, message: `Choose lines from ${order.invoiceNo}.` });
      if (seen.has(src.lineId)) throw new BadRequestException({ error: ERROR_CODES.LINE_TWICE, message: 'Each invoice line can appear once on a credit note.' });
      seen.add(src.lineId);
      const before = earlier.byLine.get(src.lineId) ?? NOTHING_TAKEN;
      const base = {
        lineNo: index + 1,
        itemId: src.itemId,
        sku: src.sku,
        itemName: src.itemName,
        uom: src.uom,
        hsnCode: src.hsnCode,
        orderItemId: src.lineId,
        gstRate: src.gstRate,
      };
      if (dto.kind === CreditNoteKind.GOODS_RETURN) {
        const left = round3(src.qty.minus(before.qty));
        if (l.qty === undefined || l.qty === null || l.qty <= 0) throw new BadRequestException({ error: ERROR_CODES.NO_QTY, message: `${src.itemName}: enter the quantity returned.` });
        const qty = round3(dec(l.qty));
        if (qty.gt(left.plus(QTY_EPS))) {
          throw new ConflictException({
            error: ERROR_CODES.OVER_RETURN,
            message: `${src.itemName}: ${qtyText(qty)} ${src.uom} is more than the ${qtyText(left)} ${src.uom} left on ${order.invoiceNo} (invoiced ${qtyText(src.qty)}, returned earlier ${qtyText(before.qty)}).`,
            details: { orderItemId: src.lineId, left: Number(left) },
          });
        }
        // Each part is rounded to the paisa, so the last part takes the rest: all the parts give the invoice line's taxable value
        const amounts = qty.equals(left)
          ? valueLine(D.max(0, src.taxableAmount.minus(before.returned)), src.gstRate, isInterState)
          : lineAmounts(qty, src.unitPrice, src.gstRate, isInterState);
        return { ...base, qty, rate: src.unitPrice, godownId: src.godownId, batchId: src.batchId, ...amounts };
      }
      const room = round2(src.taxableAmount.minus(before.value));
      if (l.value === undefined || l.value === null || l.value <= 0) throw new BadRequestException({ error: ERROR_CODES.VALUE_REQUIRED, message: `${src.itemName}: enter the value to credit, before GST.` });
      const value = dec(l.value);
      if (value.gt(room.plus(EPS))) {
        throw new ConflictException({
          error: ERROR_CODES.OVER_CREDIT,
          message: `${src.itemName}: ${formatInr(value)} is more than the ${formatInr(room)} of taxable value left on this line of ${order.invoiceNo}.`,
          details: { orderItemId: src.lineId, left: Number(room) },
        });
      }
      return { ...base, qty: null, rate: null, godownId: null, batchId: null, ...valueLine(value, src.gstRate, isInterState) };
    });
    // The invoice's discount came after tax; a return gives back only its share, so a full return nets to the invoice
    if (dto.kind === CreditNoteKind.GOODS_RETURN && order.discountAmount.gt(0) && order.subtotal.gt(0)) {
      const taxable = lines.reduce((acc, l) => acc.plus(l.taxableAmount), ZERO);
      discount = round2(order.discountAmount.times(taxable).div(order.subtotal));
    }
  }

  const totals = orderTotals(lines, 0, discount);
  if (totals.grandTotal.lte(0)) throw new BadRequestException({ error: ERROR_CODES.NOTHING_TO_CREDIT, message: 'The note must credit an amount above zero.' });
  if (order) {
    const room = round2(order.grandTotal.minus(earlier.total));
    if (totals.grandTotal.gt(room.plus(1))) {
      throw new ConflictException({
        error: ERROR_CODES.OVER_CREDIT,
        message: `${formatInr(totals.grandTotal)} is more than the ${formatInr(room)} left to credit on ${order.invoiceNo}.`,
        details: { left: Number(room) },
      });
    }
  }

  const refundCash = !!dto.refundCash;
  if (refundCash) {
    if (!order) throw new BadRequestException({ error: ERROR_CODES.REFUND_INVOICE, message: 'Cash goes back only against a cash sale: choose the invoice.' });
    if (order.creditAmount.gt(0)) throw new ConflictException({ error: ERROR_CODES.NOT_CASH_SALE, message: `${order.invoiceNo} was billed on account: its credit reduces the bill, it does not go back in cash.` });
    const can = refundableCash(order, facts.cashReceived, earlier.refunds);
    if (totals.grandTotal.gt(can.plus(EPS))) {
      throw new ConflictException({ error: ERROR_CODES.REFUND_ABOVE_CASH, message: `${formatInr(totals.grandTotal)} is more than the ${formatInr(can)} of cash received on ${order.invoiceNo}.` });
    }
  }

  const approvalReasons: string[] = [];
  if (totals.grandTotal.gt(facts.creditNoteLimit)) approvalReasons.push(`Above billing's ${formatInr(facts.creditNoteLimit)} limit`);
  if (refundCash) approvalReasons.push('Cash goes back to the customer');

  return {
    kind: dto.kind,
    customerId: facts.customerId,
    order,
    lines,
    totals,
    isInterState,
    placeOfSupply,
    refundCash,
    approvalReasons,
    hasGoods: lines.some((l) => l.qty !== null),
  };
}
