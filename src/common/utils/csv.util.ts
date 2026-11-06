// RFC 4180, with the byte-order mark Excel needs to read UTF-8 (₹, Malayalam and Tamil names)
const BOM = '﻿';

// Text starting with one of these would run as a formula in Excel; a leading apostrophe keeps it as text
// Leading spaces too: some spreadsheets strip them before deciding
const FORMULA_START = /^\s*[=+\-@]|^[\t\r]/;
// Money and quantities arrive as text from Decimal.toFixed. A negative amount is a number, not a formula
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

export type CsvCell = string | number;

function csvCell(value: CsvCell): string {
  if (typeof value === 'number') return value.toFixed(2);
  const text = FORMULA_START.test(value) && !PLAIN_NUMBER.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** A whole sheet: BOM first, CRLF line ends, numbers as money with 2 decimals. */
export function toCsv(header: string[], rows: CsvCell[][]): string {
  return BOM + [header, ...rows].map((cells) => cells.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/**
 * Reads a CSV upload: RFC 4180 quoting, CRLF or LF, a leading BOM, and the apostrophe spreadsheet exports put before
 * formula-like text. Blank lines are dropped.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.startsWith(BOM) ? text.slice(BOM.length) : text;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.map((r) => r.map((c) => c.trim().replace(/^'(?=\s*[=+\-@])/, ''))).filter((r) => r.some((c) => c !== ''));
}
