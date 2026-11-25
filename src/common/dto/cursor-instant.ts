import { parseInstant } from '../utils/date.util';

/** A cursor's instant (an RFC 3339 string with its offset, as the page wrote it), or null when it is not one. */
export function cursorInstant(value: unknown): Date | null {
  try {
    return parseInstant(value);
  } catch {
    return null;
  }
}
