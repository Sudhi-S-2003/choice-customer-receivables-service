import { Prisma } from '@prisma/client';
import { ZERO } from './money.util';

/**
 * Line & Tax Engine (port of the blueprint's calc.ts) on exact decimals.
 * Intra-state: CGST = SGST = round2(taxable × rate / 200). Inter-state: IGST = round2(taxable × rate / 100).
 * Grand total is rounded to the nearest rupee (Tally "ROUNDED OFF"). The invoice discount comes after tax, as Tally
 * books it: GST stays on the full taxable value and the discount is its own negative line before the round-off.
 */

const D = Prisma.Decimal;

export const round2 = (n: Prisma.Decimal) => n.toDecimalPlaces(2, D.ROUND_HALF_UP);

export interface LineAmounts {
  taxableAmount: Prisma.Decimal;
  cgstAmount: Prisma.Decimal;
  sgstAmount: Prisma.Decimal;
  igstAmount: Prisma.Decimal;
  lineTotal: Prisma.Decimal;
}

export interface OrderTotals {
  subtotal: Prisma.Decimal;
  cgstAmount: Prisma.Decimal;
  sgstAmount: Prisma.Decimal;
  igstAmount: Prisma.Decimal;
  extraCharges: Prisma.Decimal;
  discountAmount: Prisma.Decimal;
  roundOff: Prisma.Decimal;
  grandTotal: Prisma.Decimal;
}

export function lineAmounts(
  quantity: Prisma.Decimal.Value,
  unitPrice: Prisma.Decimal.Value,
  gstRate: Prisma.Decimal.Value,
  interState: boolean,
): LineAmounts {
  const taxableAmount = round2(new D(quantity).times(unitPrice));
  if (interState) {
    const igstAmount = round2(taxableAmount.times(gstRate).div(100));
    return {
      taxableAmount,
      cgstAmount: ZERO,
      sgstAmount: ZERO,
      igstAmount,
      lineTotal: taxableAmount.plus(igstAmount),
    };
  }
  const half = round2(taxableAmount.times(gstRate).div(200));
  return {
    taxableAmount,
    cgstAmount: half,
    sgstAmount: half,
    igstAmount: ZERO,
    lineTotal: taxableAmount.plus(half).plus(half),
  };
}

export function orderTotals(
  lines: LineAmounts[],
  extraCharges: Prisma.Decimal.Value = 0,
  discountAmount: Prisma.Decimal.Value = 0,
): OrderTotals {
  const sum = (f: (l: LineAmounts) => Prisma.Decimal) => lines.reduce((acc, l) => acc.plus(f(l)), ZERO);
  const subtotal = sum((l) => l.taxableAmount);
  const cgstAmount = sum((l) => l.cgstAmount);
  const sgstAmount = sum((l) => l.sgstAmount);
  const igstAmount = sum((l) => l.igstAmount);
  const extra = round2(new D(extraCharges));
  const discount = round2(new D(discountAmount));
  const raw = subtotal.plus(cgstAmount).plus(sgstAmount).plus(igstAmount).plus(extra).minus(discount);
  const grandTotal = raw.toDecimalPlaces(0, D.ROUND_HALF_UP);
  return {
    subtotal,
    cgstAmount,
    sgstAmount,
    igstAmount,
    extraCharges: extra,
    discountAmount: discount,
    roundOff: grandTotal.minus(raw),
    grandTotal,
  };
}

/** What a discount is measured against: taxable value + GST + freight, before the discount. */
export function grossBeforeDiscount(
  t: Pick<OrderTotals, 'subtotal' | 'cgstAmount' | 'sgstAmount' | 'igstAmount' | 'extraCharges'>,
): Prisma.Decimal {
  return t.subtotal.plus(t.cgstAmount).plus(t.sgstAmount).plus(t.igstAmount).plus(t.extraCharges);
}
