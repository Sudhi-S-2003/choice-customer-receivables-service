import { BadRequestException, ConflictException } from '@nestjs/common';
import { CreditNoteKind, CreditNoteReason, Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { businessDateOf, toDbDate } from '../../common/utils/date.util';
import { LineAmounts, lineAmounts, orderTotals, OrderTotals, round2 } from '../../common/utils/gst-calc.util';
import { dec, formatInr, ZERO } from '../../common/utils/money.util';
import { invoiceText, NUMBER_PENDING_TEXT } from '../../common/utils/voucher-number.util';
import { CreditableInvoice } from '../../infrastructure/readers/order-reader.service';
import { CreditNotePreviewDto } from './dto/credit-note.dto';

const D = Prisma.Decimal;
/** A value a hair above what is left still counts as what is left: floats arrive from a form. */
const EPS = new D('0.004');
const QTY_EPS = new D('0.0001');
const round3 = (n: Prisma.Decimal) => n.toDecimalPlaces(3, D.ROUND_HALF_UP);

export const CREDIT_NOTE_KIND_LABEL: Record<CreditNoteKind, string> = {
  GOODS_RETURN: 'Goods returned',
  PRICE_CORRECTION: 'Price correction',
  ON_ACCOUNT: 'Without reference',
};

/**
 * The two kinds of credit note (0.2.0 D2-52, the accountant's answer D4). WITH reference: linked to an invoice (goods returned or a
 * price correction), with GST, the e-Invoice credit note and its GSTR-1 row. WITHOUT reference (kind ON_ACCOUNT, the enum name kept):
 * reduces the customer's balance only; no GST, no IRN, not in GSTR-1, a financial note in Tally; a value and a reason, no lines.
 */
export const isWithReference = (kind: CreditNoteKind) => kind !== CreditNoteKind.ON_ACCOUNT;

/** What a note without reference says of itself, on the print and the screens. */
export const WITHOUT_REFERENCE_TEXT = 'Credit note (without reference): reduces the balance; no GST';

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
  /** The invoice's business date as a DATE column value (Rule 53(1A)): set whenever the note names an invoice, else null. */
  invoiceDate: Date | null;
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
  /** The customer's state: a note without reference keeps it for the record only, as it carries no GST. */
  customerStateCode?: string;
  customerId: string;
  order: CreditableInvoice | null;
  earlier: EarlierCredit;
  cashReceived: Prisma.Decimal;
}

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
  /** The value of a note without reference, which holds no lines. */
  subtotal: Prisma.Decimal;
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
  const asked = dto.lines ?? [];
  // Without reference: the value alone, and no lines on either side
  if (!isWithReference(dto.kind)) return saved.lines.length === 0 && asked.length === 0 && dto.amount !== undefined && dto.amount !== null && saved.subtotal.equals(round2(dec(dto.amount)));
  const lines = [...saved.lines].sort((a, b) => a.lineNo - b.lineNo);
  if (lines.length !== asked.length) return false;
  return asked.every((l, i) => {
    const s = lines[i];
    const hasQty = l.qty !== undefined && l.qty !== null;
    if (s.orderItemId !== (l.orderItemId ?? null)) return false;
    if (dto.kind === CreditNoteKind.GOODS_RETURN) return hasQty && sameDec(s.qty, round3(dec(l.qty as number)));
    return s.qty === null && l.value !== undefined && l.value !== null && s.taxableAmount.equals(round2(dec(l.value)));
  });
}

/**
 * The original invoice's business date, as a DATE column value (Rule 53(1A), 0.2.0 D2-48). A credit note names its invoice only
 * with that invoice's date, so an invoice with no date known is refused (409 ORIGINAL_INVOICE_DATE_MISSING): it is never raised,
 * issued or printed with the number alone.
 */
export function invoiceDateOf(order: Pick<CreditableInvoice, 'invoiceNo' | 'invoicedAt'>): Date {
  if (!order.invoicedAt) {
    throw new ConflictException({
      error: ERROR_CODES.ORIGINAL_INVOICE_DATE_MISSING,
      message: `${order.invoiceNo ?? `The invoice ${NUMBER_PENDING_TEXT}`} has no invoice date in the app, so a credit note cannot name it (Rule 53(1A) needs the invoice's date).`,
      details: { invoiceNo: order.invoiceNo },
    });
  }
  return toDbDate(businessDateOf(order.invoicedAt));
}

/** The reason's own rule, before anything is read. */
export function assertReasonNote(dto: Pick<CreditNotePreviewDto, 'reason' | 'note'>) {
  if (dto.reason === CreditNoteReason.OTHER && !dto.note?.trim()) {
    throw new BadRequestException({ error: ERROR_CODES.NOTE_REQUIRED, message: 'Add a note explaining the reason.' });
  }
}

/**
 * A note without reference (0.2.0 D2-52): the customer's balance goes down by the value typed, and nothing else. No lines, no goods
 * and no GST: taxable = the value, CGST, SGST and IGST 0, no round-off (the customer is credited exactly what billing typed). Goods
 * returned, or a line with an item and its GST, must name their invoice (409 GOODS_NEED_INVOICE). The customer's state is kept as
 * the record's place, never refused: a note with no tax has no place of supply to decide.
 */
function buildWithoutReference(dto: CreditNotePreviewDto, facts: BuildFacts): BuiltNote {
  if ((dto.lines ?? []).length > 0) {
    throw new ConflictException({
      error: ERROR_CODES.GOODS_NEED_INVOICE,
      message: 'A credit note without reference carries a value only, with no GST. Goods returned, or a credit on an item with its GST, must name the invoice: choose the invoice, or enter the amount alone.',
    });
  }
  if (dto.amount === undefined || dto.amount === null || dto.amount <= 0) {
    throw new BadRequestException({ error: ERROR_CODES.VALUE_REQUIRED, message: 'Enter the amount to take off the customer’s balance.' });
  }
  if (dto.refundCash) throw new BadRequestException({ error: ERROR_CODES.REFUND_INVOICE, message: 'Cash goes back only against a cash sale: choose the invoice.' });
  const value = round2(dec(dto.amount));
  const totals: OrderTotals = { subtotal: value, cgstAmount: ZERO, sgstAmount: ZERO, igstAmount: ZERO, extraCharges: ZERO, discountAmount: ZERO, roundOff: ZERO, grandTotal: value };
  const state = facts.customerStateCode?.trim() || null;
  const approvalReasons = totals.grandTotal.gt(facts.creditNoteLimit) ? [`Above billing's ${formatInr(facts.creditNoteLimit)} limit`] : [];
  return {
    kind: dto.kind,
    customerId: facts.customerId,
    order: null,
    lines: [],
    totals,
    invoiceDate: null,
    isInterState: !!state && state !== facts.companyStateCode,
    placeOfSupply: state,
    refundCash: false,
    approvalReasons,
    hasGoods: false,
  };
}

/**
 * The demo's buildNote on exact decimals: amounts, caps and whether the supervisor must approve. Writes nothing and reads nothing,
 * so /preview and the real thing run the same rules. The caller holds the order's advisory lock when it matters.
 */
export function buildNote(dto: CreditNotePreviewDto, facts: BuildFacts): BuiltNote {
  assertReasonNote(dto);
  if (!isWithReference(dto.kind)) return buildWithoutReference(dto, facts);
  const { order, earlier } = facts;
  let discount = ZERO;

  if (!order) throw new BadRequestException({ error: ERROR_CODES.INVOICE_REQUIRED, message: 'Choose the invoice.' });
  const asked = dto.lines ?? [];
  if (asked.length === 0) throw new BadRequestException({ error: ERROR_CODES.LINE_REQUIRED, message: `Choose lines from ${invoiceText(order.invoiceNo)}.` });
  const placeOfSupply = order.placeOfSupply;
  const isInterState = order.isInterState;
  const seen = new Set<string>();
  const lines: BuiltLine[] = asked.map((l, index) => {
    const src = order.lines.find((x) => x.lineId === l.orderItemId);
    if (!src) throw new BadRequestException({ error: ERROR_CODES.LINE_REQUIRED, message: `Choose lines from ${invoiceText(order.invoiceNo)}.` });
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
          message: `${src.itemName}: ${qtyText(qty)} ${src.uom} is more than the ${qtyText(left)} ${src.uom} left on ${invoiceText(order.invoiceNo)} (invoiced ${qtyText(src.qty)}, returned earlier ${qtyText(before.qty)}).`,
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
        message: `${src.itemName}: ${formatInr(value)} is more than the ${formatInr(room)} of taxable value left on this line of ${invoiceText(order.invoiceNo)}.`,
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

  const totals = orderTotals(lines, 0, discount);
  if (totals.grandTotal.lte(0)) throw new BadRequestException({ error: ERROR_CODES.NOTHING_TO_CREDIT, message: 'The note must credit an amount above zero.' });
  if (order) {
    const room = round2(order.grandTotal.minus(earlier.total));
    if (totals.grandTotal.gt(room.plus(1))) {
      throw new ConflictException({
        error: ERROR_CODES.OVER_CREDIT,
        message: `${formatInr(totals.grandTotal)} is more than the ${formatInr(room)} left to credit on ${invoiceText(order.invoiceNo)}.`,
        details: { left: Number(room) },
      });
    }
  }

  const refundCash = !!dto.refundCash;
  if (refundCash) {
    if (!order) throw new BadRequestException({ error: ERROR_CODES.REFUND_INVOICE, message: 'Cash goes back only against a cash sale: choose the invoice.' });
    if (order.creditAmount.gt(0)) throw new ConflictException({ error: ERROR_CODES.NOT_CASH_SALE, message: `${order.invoiceNo ?? `The invoice ${NUMBER_PENDING_TEXT}`} was billed on account: its credit reduces the bill, it does not go back in cash.` });
    const can = refundableCash(order, facts.cashReceived, earlier.refunds);
    if (totals.grandTotal.gt(can.plus(EPS))) {
      throw new ConflictException({ error: ERROR_CODES.REFUND_ABOVE_CASH, message: `${formatInr(totals.grandTotal)} is more than the ${formatInr(can)} of cash received on ${invoiceText(order.invoiceNo)}.` });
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
    invoiceDate: order ? invoiceDateOf(order) : null,
    isInterState,
    placeOfSupply,
    refundCash,
    approvalReasons,
    hasGoods: lines.some((l) => l.qty !== null),
  };
}
