/**
 * Bank names can hold account numbers ("HDFC 50100123456789"). Anything that leaves the screen for a log, an audit line or
 * an event goes through this: a run of four or more digits, spaces and dashes included, keeps at most its last four.
 */
const DIGIT_RUN = /\d(?:[\s-]*\d){3,}/g;

export function maskBankName(name: string | null | undefined): string {
  if (!name) return '';
  return name.replace(DIGIT_RUN, (run) => {
    const digits = run.replace(/\D/g, '');
    return digits.length > 4 ? `****${digits.slice(-4)}` : '****';
  });
}
