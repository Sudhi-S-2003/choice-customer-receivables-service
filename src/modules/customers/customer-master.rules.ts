// The customer master's rules that need no database: the editable fields, what changed between two versions of a
// customer, the GSTIN against the state code, and reading one row of a customer CSV. customers.service.ts and
// customer-import.service.ts apply them inside their transactions.
import { Customer, CustomerType, PriceLevel } from '@prisma/client';
import { isValidGstin } from '../../common/utils/gstin.util';

/** The fields a person edits. Channel, owner, outstanding, series and Tally group move only through their own rules. */
export interface CustomerFields {
  name: string;
  tallyName: string | null;
  customerType: CustomerType;
  gstin: string | null;
  address: string;
  area: string;
  pincode: string;
  stateCode: string;
  distanceKm: number;
  phone: string;
  email: string | null;
  creditLimit: number;
  creditDays: number;
  defaultPriceLevel: PriceLevel;
}

export const FIELD_LABEL: Record<keyof CustomerFields, string> = {
  name: 'Name',
  tallyName: 'Tally name',
  customerType: 'Type',
  gstin: 'GSTIN',
  address: 'Address',
  area: 'Area',
  pincode: 'PIN code',
  stateCode: 'State code',
  distanceKm: 'Distance (km)',
  phone: 'Phone',
  email: 'E-mail',
  creditLimit: 'Credit limit',
  creditDays: 'Credit days',
  defaultPriceLevel: 'Price level',
};
const FIELDS = Object.keys(FIELD_LABEL) as (keyof CustomerFields)[];

export const CODE_PATTERN = /^[A-Za-z0-9/_.-]{1,30}$/;
export const TEXT_PATTERN = /^[^\x00-\x1F\x7F]*$/;
export const PINCODE_PATTERN = /^[1-9][0-9]{5}$/;
export const STATE_CODE_PATTERN = /^[0-9]{2}$/;
export const PHONE_PATTERN = /^\+?[0-9][0-9 -]{5,18}[0-9]$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_CREDIT_LIMIT = 9_999_999_999;
export const MAX_DISTANCE_KM = 999_999;

/** A GSTIN's first two digits are the state that issued it: they must be the customer's state code. */
export const gstinMatchesState = (gstin: string | null, stateCode: string) => !gstin || gstin.slice(0, 2) === stateCode;

export function fieldsOf(c: Customer): CustomerFields {
  return {
    name: c.name,
    tallyName: c.tallyName,
    customerType: c.customerType,
    gstin: c.gstin,
    address: c.address,
    area: c.area,
    pincode: c.pincode,
    stateCode: c.stateCode,
    distanceKm: Number(c.distanceKm),
    phone: c.phone,
    email: c.email,
    creditLimit: Number(c.creditLimit),
    creditDays: c.creditDays,
    defaultPriceLevel: c.defaultPriceLevel,
  };
}

export interface FieldChange {
  field: keyof CustomerFields;
  label: string;
  from: string | number | null;
  to: string | number | null;
}

export function changesOf(before: CustomerFields, after: CustomerFields): FieldChange[] {
  return FIELDS.filter((f) => before[f] !== after[f]).map((f) => ({ field: f, label: FIELD_LABEL[f], from: before[f], to: after[f] }));
}

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
function shown(field: keyof CustomerFields, value: string | number | null): string {
  if (value === null || value === '') return '—';
  if (field === 'creditLimit') return inr(Number(value));
  return String(value);
}
export const describeChanges = (changes: FieldChange[]) => changes.map((c) => `${c.label} ${shown(c.field, c.from)} → ${shown(c.field, c.to)}`).join('; ');

// ---------------------------------------------------------------- the CSV

export const CUSTOMER_CSV_COLUMNS = [
  'code',
  'name',
  'tally_name',
  'customer_type',
  'gstin',
  'address',
  'area',
  'pincode',
  'state_code',
  'distance_km',
  'phone',
  'email',
  'credit_limit',
  'credit_days',
  'price_level',
] as const;
export type CustomerCsvColumn = (typeof CUSTOMER_CSV_COLUMNS)[number];

export const csvRowOf = (code: string, f: CustomerFields) => [
  code,
  f.name,
  f.tallyName,
  f.customerType,
  f.gstin,
  f.address,
  f.area,
  f.pincode,
  f.stateCode,
  f.distanceKm.toFixed(2),
  f.phone,
  f.email,
  f.creditLimit.toFixed(2),
  String(f.creditDays),
  f.defaultPriceLevel,
];

export type RowRead = { ok: true; fields: CustomerFields } | { ok: false; error: string };

const number = (raw: string) => (/^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN);
const decimals = (raw: string) => (raw.includes('.') ? raw.split('.')[1].length : 0);

/**
 * Reads one row. `existing` is the customer the row's code names, or null for a new one. For an existing customer a blank
 * cell keeps the value; tally name, GSTIN and e-mail are cleared on the customer's page, not by a file. A new customer
 * needs every column but tally_name, gstin, email, distance_km (0) and price_level (INSTITUTIONAL).
 */
export function readCustomerRow(cell: (column: CustomerCsvColumn) => string, existing: CustomerFields | null): RowRead {
  const fail = (error: string): RowRead => ({ ok: false, error });
  const text = (column: CustomerCsvColumn, max: number) => {
    const v = cell(column).replace(/\s+/g, ' ').trim();
    if (!v) return undefined;
    return v.length <= max && TEXT_PATTERN.test(v) ? v : null;
  };

  const name = text('name', 120);
  if (name === null || (name !== undefined && name.length < 2)) return fail('name: 2 to 120 letters');
  const tallyName = text('tally_name', 120);
  if (tallyName === null) return fail('tally_name: at most 120 letters');
  const address = text('address', 300);
  if (address === null) return fail('address: at most 300 letters');
  const area = text('area', 80);
  if (area === null) return fail('area: at most 80 letters');

  let customerType: CustomerType | undefined;
  if (cell('customer_type')) {
    const t = cell('customer_type').toUpperCase().replace(/[\s-]+/g, '');
    if (!(Object.values(CustomerType) as string[]).includes(t)) return fail(`customer_type: "${cell('customer_type')}" is not ${Object.values(CustomerType).join(', ')}`);
    customerType = t as CustomerType;
  }
  const gstin = cell('gstin') ? cell('gstin').toUpperCase().replace(/\s/g, '') : undefined;
  if (gstin !== undefined && !isValidGstin(gstin)) return fail(`gstin: "${cell('gstin')}" is not a valid GSTIN (15 characters with the right check digit)`);
  const pincode = cell('pincode') || undefined;
  if (pincode !== undefined && !PINCODE_PATTERN.test(pincode)) return fail(`pincode: "${pincode}" is not a 6-digit PIN code`);
  const stateCode = cell('state_code') ? cell('state_code').padStart(2, '0') : undefined;
  if (stateCode !== undefined && !STATE_CODE_PATTERN.test(stateCode)) return fail(`state_code: "${cell('state_code')}" is not a 2-digit GST state code`);
  let distanceKm: number | undefined;
  if (cell('distance_km')) {
    distanceKm = number(cell('distance_km'));
    if (!(distanceKm >= 0) || distanceKm > MAX_DISTANCE_KM || decimals(cell('distance_km')) > 2) return fail('distance_km: 0 or more, at most 2 decimals');
  }
  const phone = cell('phone') || undefined;
  if (phone !== undefined && !PHONE_PATTERN.test(phone)) return fail(`phone: "${phone}" (digits, spaces or dashes, 7 to 20)`);
  const email = cell('email') ? cell('email').trim().toLowerCase() : undefined;
  if (email !== undefined && (!EMAIL_PATTERN.test(email) || email.length > 120)) return fail(`email: "${cell('email')}" is not an e-mail address`);
  let creditLimit: number | undefined;
  if (cell('credit_limit')) {
    const raw = cell('credit_limit').replace(/[₹,\s]/g, '');
    creditLimit = number(raw);
    if (!(creditLimit >= 0) || creditLimit > MAX_CREDIT_LIMIT || decimals(raw) > 2) return fail('credit_limit: an amount of 0 or more, at most 2 decimals');
  }
  let creditDays: number | undefined;
  if (cell('credit_days')) {
    creditDays = number(cell('credit_days'));
    if (!Number.isInteger(creditDays) || creditDays < 0 || creditDays > 365) return fail('credit_days: a whole number from 0 to 365');
  }
  let defaultPriceLevel: PriceLevel | undefined;
  if (cell('price_level')) {
    // "Cash & Carry", "cash and carry" and "CASH_AND_CARRY" are one level
    const level = cell('price_level').toUpperCase().replace(/&/g, ' AND ').replace(/[\s_-]+/g, '');
    const known = (Object.values(PriceLevel) as string[]).find((p) => p.replace(/_/g, '') === level);
    if (!known) return fail(`price_level: "${cell('price_level')}" is not ${Object.values(PriceLevel).join(', ')}`);
    defaultPriceLevel = known as PriceLevel;
  }

  if (!existing) {
    const missing = (['name', 'customer_type', 'address', 'area', 'pincode', 'state_code', 'phone', 'credit_limit', 'credit_days'] as const).filter((c) => !cell(c));
    if (missing.length) return fail(`A new customer needs ${missing.join(', ')}`);
  }
  const keep = <K extends keyof CustomerFields>(k: K, v: CustomerFields[K] | undefined): CustomerFields[K] | undefined => (v !== undefined ? v : existing?.[k]);
  const fields: CustomerFields = {
    name: keep('name', name)!,
    tallyName: keep('tallyName', tallyName) ?? null,
    customerType: keep('customerType', customerType)!,
    gstin: keep('gstin', gstin) ?? null,
    address: keep('address', address)!,
    area: keep('area', area)!,
    pincode: keep('pincode', pincode)!,
    stateCode: keep('stateCode', stateCode)!,
    distanceKm: keep('distanceKm', distanceKm) ?? 0,
    phone: keep('phone', phone)!,
    email: keep('email', email) ?? null,
    creditLimit: keep('creditLimit', creditLimit)!,
    creditDays: keep('creditDays', creditDays)!,
    defaultPriceLevel: keep('defaultPriceLevel', defaultPriceLevel) ?? PriceLevel.INSTITUTIONAL,
  };
  if (!gstinMatchesState(fields.gstin, fields.stateCode)) return fail(`gstin ${fields.gstin} is from state ${fields.gstin!.slice(0, 2)}, not state_code ${fields.stateCode}`);
  return { ok: true, fields };
}
