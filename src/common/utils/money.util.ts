import { Prisma } from '@prisma/client';

export const ZERO = new Prisma.Decimal(0);

export function dec(value: Prisma.Decimal | number | string | null | undefined): Prisma.Decimal {
  if (value === null || value === undefined) return ZERO;
  return new Prisma.Decimal(value);
}

export function toNumber(value: Prisma.Decimal | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return Number(new Prisma.Decimal(value).toFixed(2));
}

export function formatInr(value: Prisma.Decimal | number): string {
  return (
    '₹' +
    Number(value).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}

/**
 * Sums a denomination map ({ "500": 4, "200": 5 }) into a rupee total.
 */
export function sumDenominations(denominations: Record<string, number>): Prisma.Decimal {
  return Object.entries(denominations).reduce(
    (acc, [note, count]) => acc.plus(new Prisma.Decimal(note).times(count)),
    ZERO,
  );
}
