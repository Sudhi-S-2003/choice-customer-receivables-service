const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
// Two digits, then 13 letters or digits: the shape the demo and procurement accept. The check digit does the real work.
// This file is identical in customer-receivables, procurement, document-scan, compliance and order-sales (a Ship to's GSTIN,
// 0.2.0 D2-52), so that a GSTIN one of them accepts is never refused by another. Change all five together.
const GSTIN_FORMAT = /^\d{2}[0-9A-Z]{13}$/;

/** Mod-36 check digit over the first 14 characters (business-logic.md section 2). */
export function gstinCheckDigit(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}

export const hasGstinFormat = (gstin: string): boolean => GSTIN_FORMAT.test(gstin);

export const isValidGstin = (gstin: string): boolean =>
  GSTIN_FORMAT.test(gstin) && gstinCheckDigit(gstin.slice(0, 14)) === gstin[14];
