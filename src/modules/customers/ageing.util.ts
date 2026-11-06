/** Collection ageing (7, 15, 30+ days), by days past the due date: blueprint Module K. */
export type AgeBucket = 'CURRENT' | 'D0_7' | 'D8_15' | 'D16_30' | 'D30_PLUS';

export const AGE_BUCKETS: { key: AgeBucket; label: string }[] = [
  { key: 'CURRENT', label: 'Not yet due' },
  { key: 'D0_7', label: '0–7 days' },
  { key: 'D8_15', label: '8–15 days' },
  { key: 'D16_30', label: '16–30 days' },
  { key: 'D30_PLUS', label: '30+ days' },
];

export function ageBucket(overdueDays: number): AgeBucket {
  if (overdueDays <= 0) return 'CURRENT';
  if (overdueDays <= 7) return 'D0_7';
  if (overdueDays <= 15) return 'D8_15';
  if (overdueDays <= 30) return 'D16_30';
  return 'D30_PLUS';
}

const round2 = (n: number) => Math.round(Number((n * 100).toPrecision(12))) / 100;

export function ageingBuckets(bills: Array<{ overdueDays: number; pending: number }>) {
  return AGE_BUCKETS.map(({ key, label }) => {
    const inBucket = bills.filter((b) => ageBucket(b.overdueDays) === key);
    return { key, label, amount: round2(inBucket.reduce((s, b) => s + b.pending, 0)), bills: inBucket.length };
  });
}
