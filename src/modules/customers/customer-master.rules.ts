// The customer master's rules that need no database: the editable fields, what changed between two versions of a
// customer, the GSTIN against the state code, and reading one row of a customer CSV. customers.service.ts and
// customer-import.service.ts apply them inside their transactions.
import { Customer, CustomerType } from '@prisma/client';
import { isValidGstin } from '../../common/utils/gstin.util';
import { CASH_CUSTOMER_TERMS, UNASSIGNED_GROUP } from '../../common/constants/business.constants';
import { tallyGroupKeyOf } from '../../common/utils/name-key.util';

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
  // The customer's own level, by id and code together; both null: the channel's (P6e)
  priceLevelId: string | null;
  priceLevelCode: string | null;
}

/** A level as the CSV's price_level names it. */
export interface LevelName {
  levelId: string;
  code: string;
  name: string;
  active: boolean;
}

type ShownField = Exclude<keyof CustomerFields, 'priceLevelId'>;
export const FIELD_LABEL: Record<ShownField, string> = {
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
  priceLevelCode: 'Price level',
};
const FIELDS = Object.keys(FIELD_LABEL) as ShownField[];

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
    priceLevelId: c.priceLevelId,
    priceLevelCode: c.priceLevelCode,
  };
}

/** One changed field. creditCycle is not a CustomerFields column (it is JSON, kept by credit-terms.rules.ts): from and to are
 * the cycle in words. */
export interface FieldChange {
  field: ShownField | 'creditCycle';
  label: string;
  from: string | number | null;
  to: string | number | null;
}

/** The credit terms fields: a change of any of them needs customer:credit_terms_manage (D-C2) and has its own audit line. */
export const CREDIT_TERMS_FIELDS: readonly FieldChange['field'][] = ['creditLimit', 'creditDays', 'creditCycle'];

export function changesOf(before: CustomerFields, after: CustomerFields): FieldChange[] {
  return FIELDS.filter((f) => before[f] !== after[f]).map((f) => ({ field: f, label: FIELD_LABEL[f], from: before[f], to: after[f] }));
}

/** The columns that changed, to write those alone: another edit's are left as it wrote them. A level is its id and its code together. */
export function changedColumns(before: CustomerFields, after: CustomerFields): Partial<CustomerFields> {
  const changed = (Object.keys(after) as (keyof CustomerFields)[]).filter((f) => before[f] !== after[f]);
  const level = changed.some((f) => f === 'priceLevelId' || f === 'priceLevelCode') ? (['priceLevelId', 'priceLevelCode'] as const) : [];
  return Object.fromEntries([...new Set([...changed, ...level])].map((f) => [f, after[f]]));
}

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
function shown(field: FieldChange['field'], value: string | number | null): string {
  if (value === null || value === '') return '—';
  if (field === 'creditLimit') return inr(Number(value));
  return String(value);
}
export const describeChanges = (changes: FieldChange[]) => changes.map((c) => `${c.label} ${shown(c.field, c.from)} → ${shown(c.field, c.to)}`).join('; ');
/** The new values only, for a customer being added: "Credit limit ₹50,000.00; Credit days 15". */
export const describeValues = (changes: FieldChange[]) => changes.map((c) => `${c.label} ${shown(c.field, c.to)}`).join('; ');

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
  // The Tally group that already holds the ledger: it gives a customer with no owner that group's owner, and never moves one (groupStep)
  'tally_group',
  // yes or no (P6 M3): no deactivates the customer with the reason "CSV", yes reactivates it, blank keeps it
  'active',
  // Shown, not set here (PUT /customers/:id/sister-company): a cell that differs from the mark is refused
  'sister_company',
] as const;
export type CustomerCsvColumn = (typeof CUSTOMER_CSV_COLUMNS)[number];

/** What a customer's row carries beside its fields: the group Tally holds it in, its state and its sister mark. */
export interface CustomerCsvState {
  tallyGroup?: string | null;
  active: boolean;
  sisterCompany: string | null;
}

export const csvRowOf = (code: string, f: CustomerFields, state: CustomerCsvState = { active: true, sisterCompany: null }) => [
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
  f.priceLevelCode,
  state.sisterCompany ? '' : (state.tallyGroup ?? ''),
  state.active ? 'yes' : 'no',
  state.sisterCompany ?? '',
];

/** The active cell: true or false, null when it is blank (keep), undefined when it is neither yes nor no. */
export function readActiveCell(raw: string): boolean | null | undefined {
  const v = raw.trim().toLowerCase();
  if (v === '') return null;
  if (v === 'yes' || v === 'y' || v === 'true') return true;
  if (v === 'no' || v === 'n' || v === 'false') return false;
  return undefined;
}

/** Where a customer stands: the group Tally holds it in (null: Sundry Debtors), a move waiting for Tally, and its owner's group. */
export interface GroupPlace {
  tallyGroup: string | null;
  tallyGroupPending: string | null;
  owner: { name: string; tallyGroup: string } | null;
}

/**
 * What a row's tally_group does to a customer (null: a new one). The cell says where Tally holds the ledger already, so nothing is
 * sent to Tally: 'TAKE' gives the customer that group and its owner, 'KEEP' changes nothing (a blank cell, or as exported). A cell
 * that disagrees with the owner the customer has is refused: a move is made with Assign owner, which tells Tally.
 */
export function groupStep(cell: string, at: GroupPlace | null): 'KEEP' | 'TAKE' | { error: string } {
  const unassigned = tallyGroupKeyOf(UNASSIGNED_GROUP);
  const said = tallyGroupKeyOf(cell);
  if (!said) return 'KEEP';
  if (!at) return said === unassigned ? 'KEEP' : 'TAKE';
  const now = tallyGroupKeyOf(at.tallyGroup ?? UNASSIGNED_GROUP);
  if (said === now && (at.owner || at.tallyGroupPending || said === unassigned)) return 'KEEP';
  if (at.tallyGroupPending) return { error: `tally_group: the move to ${at.tallyGroupPending} is still waiting for Tally. Leave the cell as exported, or blank` };
  if (at.owner ? said === tallyGroupKeyOf(at.owner.tallyGroup) : said === now || now === unassigned) return 'TAKE';
  return { error: `tally_group: the customer is under ${at.owner ? `${at.owner.name} (${at.owner.tallyGroup})` : at.tallyGroup} here. The file never moves a customer: use Assign owner, which moves it in Tally too` };
}

export type RowRead = { ok: true; fields: CustomerFields } | { ok: false; error: string };

const number = (raw: string) => (/^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN);
const decimals = (raw: string) => (raw.includes('.') ? raw.split('.')[1].length : 0);

/**
 * Reads one row. `existing` is the customer the row's code names, or null for a new one. For an existing customer a blank
 * cell keeps the value; tally name, GSTIN and e-mail are cleared on the customer's page, not by a file. A new customer
 * needs every column but tally_name, gstin, email, distance_km (0), price_level (its channel's) and credit_limit and
 * credit_days (a cash customer: limit 0, 0 days). A price level is taken off on the customer's page. `levels`: the book's.
 */
export function readCustomerRow(cell: (column: CustomerCsvColumn) => string, existing: CustomerFields | null, levels: readonly LevelName[]): RowRead {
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
  let level: LevelName | undefined;
  if (cell('price_level')) {
    // By code or by name: "Cash & Carry", "cash and carry" and "CASH_AND_CARRY" are one level
    const key = (text: string) => text.toUpperCase().replace(/&/g, ' AND ').replace(/[\s_-]+/g, '');
    level = levels.find((l) => key(l.code) === key(cell('price_level'))) ?? levels.find((l) => key(l.name) === key(cell('price_level')));
    if (!level) return fail(`price_level: "${cell('price_level')}" is not ${levels.filter((l) => l.active).map((l) => l.code).join(', ')}`);
    if (!level.active && level.code !== existing?.priceLevelCode) return fail(`price_level: ${level.name} is inactive`);
  }

  if (!existing) {
    // credit_limit and credit_days left blank: a cash customer (CASH_CUSTOMER_TERMS); credit needs customer:credit_terms_manage
    const missing = (['name', 'customer_type', 'address', 'area', 'pincode', 'state_code', 'phone'] as const).filter((c) => !cell(c));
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
    creditLimit: keep('creditLimit', creditLimit) ?? CASH_CUSTOMER_TERMS.creditLimit,
    creditDays: keep('creditDays', creditDays) ?? CASH_CUSTOMER_TERMS.creditDays,
    priceLevelId: keep('priceLevelId', level?.levelId) ?? null,
    priceLevelCode: keep('priceLevelCode', level?.code) ?? null,
  };
  if (!gstinMatchesState(fields.gstin, fields.stateCode)) return fail(`gstin ${fields.gstin} is from state ${fields.gstin!.slice(0, 2)}, not state_code ${fields.stateCode}`);
  return { ok: true, fields };
}
