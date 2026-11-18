/**
 * Counts in words for audit details, hints and refusals people read. Never "line(s)".
 *
 * countOf(1, 'line') is "1 line" and countOf(12500, 'line') is "12,500 lines" (digits grouped the Indian way).
 * Give the plural when it is not the noun plus "s": countOf(3, 'batch', 'batches').
 */
export function countOf(n: number | string | null | undefined, one: string, many = `${one}s`): string {
  const value = Number(n ?? 0);
  return `${value.toLocaleString('en-IN')} ${value === 1 ? one : many}`;
}

/** Just the word for n, for a verb or a noun after a list: plural(1, 'is', 'are') is "is", plural(4, 'is', 'are') is "are". */
export function plural(n: number | string | null | undefined, one: string, many = `${one}s`): string {
  return Number(n ?? 0) === 1 ? one : many;
}
