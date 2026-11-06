import { CustomerChannel, PriceLevel } from '@prisma/client';

/**
 * Choice ERP Customer & Receivables business constants.
 * The thresholds below are only the fallback when compliance's v_system_settings cannot be read (see .env.example):
 * the supervisor's values on PUT /compliance/settings are the ones in force.
 */

export const CREDIT_RULES = {
  // Utilisation % at which a customer moves to WARN
  WARN_PCT: Number(process.env.CREDIT_WARN_PCT ?? 80),
  // Days past due after which overdue debt moves a customer to BLOCK
  OVERDUE_GRACE_DAYS: Number(process.env.OVERDUE_GRACE_DAYS ?? 30),
} as const;

export const COUNTER_RULES = {
  // Opening change float kept strictly outside the books
  CHANGE_FLOAT: Number(process.env.COUNTER_CHANGE_FLOAT ?? 4000),
  DEFAULT_COUNTER_ID: 'COUNTER-01',
  // Indian currency notes & coins accepted at the counter
  VALID_DENOMINATIONS: ['500', '200', '100', '50', '20', '10', '5', '2', '1'] as string[],
} as const;

// Business day boundaries (Asia/Kolkata = UTC+05:30)
export const BUSINESS_TZ_OFFSET_MINUTES = Number(
  process.env.BUSINESS_TIMEZONE_OFFSET_MINUTES ?? 330,
);

// Sister legal entities on the platform (AGENT.md §3.6)
export const COMPANIES = ['CTL', 'FS'];
export const DEFAULT_COMPANY = 'CTL';

// Invoice series each channel bills on, per company
export const SERIES_PREFIXES: Record<string, Record<CustomerChannel, string>> = {
  CTL: { INSTITUTIONAL: 'CW', RETAIL: 'CR', LULU: 'CLU' },
  FS: { INSTITUTIONAL: 'FW', RETAIL: 'FR', LULU: 'FLU' },
};

export function seriesPrefixFor(companyId: string, channel: CustomerChannel): string {
  return SERIES_PREFIXES[companyId][channel];
}

// Tally group of a customer with no collection owner, and the filter value for those customers
export const UNASSIGNED_GROUP = 'Sundry Debtors';
export const UNASSIGNED_OWNER = 'UNASSIGNED';

export const CHANNEL_LABEL: Record<CustomerChannel, string> = { INSTITUTIONAL: 'Institutional', RETAIL: 'Retail', LULU: 'Lulu' };

export const LEVEL_LABEL: Record<PriceLevel, string> = { INSTITUTIONAL: 'Institutional', CASH_AND_CARRY: 'Cash & Carry', RETAIL: 'Retail', LULU: 'Lulu (S)', MRP: 'MRP' };

export const CUSTOMER_AUDIT_ACTIONS = {
  CHANNEL_CHANGED: 'CUSTOMER_CHANNEL_CHANGED',
  OWNER_CHANGED: 'CUSTOMER_OWNER_CHANGED',
  OWNER_STAFF_LINKED: 'OWNER_STAFF_LINKED',
  CUSTOMER_PRICE_SET: 'CUSTOMER_PRICE_SET',
  CUSTOMER_PRICE_REMOVED: 'CUSTOMER_PRICE_REMOVED',
  OPENING_IMPORTED: 'OPENING_IMPORTED',
  GO_LIVE_MARKED: 'GO_LIVE_MARKED',
  CUSTOMER_EMAIL_CHANGED: 'CUSTOMER_EMAIL_CHANGED',
  CREDIT_TERMS_CHANGED: 'CUSTOMER_CREDIT_TERMS_CHANGED',
  COLLECTION: 'COLLECTION',
  COUNTER_OPENED: 'COUNTER_OPENED',
  COUNTER_CLOSED: 'COUNTER_CLOSED',
  CASH_VARIANCE: 'CASH_VARIANCE',
  CASH_HANDOVER: 'CASH_HANDOVER',
  COLLECTOR_CASH_RECEIVED: 'COLLECTOR_CASH_RECEIVED',
} as const;

// Plain strings on purpose: defaultPriceLevel is a String column. MRP is the item's MRP; the others are price lists.
export const MRP_PRICE_LEVEL = 'MRP';
export const PRICE_LEVELS = Object.values(PriceLevel);

// The most CustomerPrice.unitPrice (Decimal(12, 2)) can hold
export const MAX_UNIT_PRICE = 9999999999.99;

export const RECEIPT_CONTEXT = {
  COUNTER: 'COUNTER',
  DELIVERY: 'DELIVERY',
  COLLECTION: 'COLLECTION',
} as const;

export const CASH_CUSTODY = {
  // Cash went straight into the billing counter drawer
  DESK: 'DESK',
  // Cash is physically held by a driver or field collector
  HELD: 'HELD',
  // Held cash has been handed over to the counter
  HANDED_OVER: 'HANDED_OVER',
} as const;

export const HANDOVER_SOURCE = {
  DRIVER_TRIP: 'DRIVER_TRIP',
  FIELD_COLLECTOR: 'FIELD_COLLECTOR',
} as const;

export const KAFKA_TOPICS = {
  RECEIVABLE_EVENTS: 'financial-receivable-events',
  LOGISTICS_TRIP_EVENTS: 'logistics-trip-events',
  ORDER_LIFECYCLE: 'order-lifecycle-events',
} as const;

export const KAFKA_EVENTS = {
  RECEIPT_MINTED: 'choice.customer.receipt_minted',
  COUNTER_CLOSED: 'choice.customer.counter_closed',
  CREDIT_LIMIT_BREACHED: 'choice.customer.credit_limit_breached',
  TRIP_RELEASED: 'choice.logistics.trip_released',
  DELIVERED: 'choice.logistics.delivered',
  ORDER_CHARGED_TO_ACCOUNT: 'choice.order.charged_to_account',
} as const;

export const DOCUMENT_SERIES = {
  RECEIPT: 'RCT',
} as const;

export const ERROR_CODES = {
  CUSTOMER_NOT_FOUND: 'CUSTOMER_NOT_FOUND',
  CUSTOMER_CODE_EXISTS: 'CUSTOMER_CODE_EXISTS',
  CUSTOMER_PRICE_NOT_FOUND: 'CUSTOMER_PRICE_NOT_FOUND',
  DOWNSTREAM_UNAVAILABLE: 'DOWNSTREAM_UNAVAILABLE',
  INVALID_ID: 'INVALID_ID',
  ITEM_NOT_FOUND: 'ITEM_NOT_FOUND',
  BILL_NOT_FOUND: 'BILL_NOT_FOUND',
  BILL_ALREADY_SETTLED: 'BILL_ALREADY_SETTLED',
  COLLECTION_AMOUNT_MISMATCH: 'COLLECTION_AMOUNT_MISMATCH',
  NO_AMOUNT: 'NO_AMOUNT',
  NO_BILLS: 'NO_BILLS',
  BILL_NOT_OPEN: 'BILL_NOT_OPEN',
  OVERPAYMENT: 'OVERPAYMENT',
  CASH_SHORT: 'CASH_SHORT',
  REFERENCE_REQUIRED: 'REFERENCE_REQUIRED',
  FUTURE_DATE: 'FUTURE_DATE',
  NOTE_REQUIRED: 'NOTE_REQUIRED',
  TRIP_NOT_FOUND: 'TRIP_NOT_FOUND',
  TRIP_OPEN: 'TRIP_OPEN',
  ALREADY_HANDED_OVER: 'ALREADY_HANDED_OVER',
  NO_CASH: 'NO_CASH',
  NO_COLLECTOR: 'NO_COLLECTOR',
  NOT_THE_COLLECTOR: 'NOT_THE_COLLECTOR',
  BILLING_ONLY: 'BILLING_ONLY',
  COLLECTION_CONFLICT: 'COLLECTION_CONFLICT',
  COUNTER_ALREADY_OPEN: 'COUNTER_ALREADY_OPEN',
  COUNTER_NOT_OPEN: 'COUNTER_NOT_OPEN',
  COUNTER_ALREADY_CLOSED: 'COUNTER_ALREADY_CLOSED',
  COUNTER_FLOAT_MISMATCH: 'COUNTER_FLOAT_MISMATCH',
  INVALID_DENOMINATIONS: 'INVALID_DENOMINATIONS',
  INVALID_HANDOVER_RECEIPTS: 'INVALID_HANDOVER_RECEIPTS',
  INVALID_COMPANY: 'INVALID_COMPANY',
  OWNER_NOT_FOUND: 'OWNER_NOT_FOUND',
  COUNTER_RECEIPT_MISMATCH: 'COUNTER_RECEIPT_MISMATCH',
  RECEIPT_NOT_FOUND: 'RECEIPT_NOT_FOUND',
  SISTER_CHANNEL: 'SISTER_CHANNEL',
  SISTER_OWNER: 'SISTER_OWNER',
  STAFF_LINKED: 'STAFF_LINKED',
  STAFF_NOT_FOUND: 'STAFF_NOT_FOUND',
  EMPTY_FILE: 'EMPTY_FILE',
  BAD_HEADER: 'BAD_HEADER',
  TOO_MANY_ROWS: 'TOO_MANY_ROWS',
  INVALID_ROWS: 'INVALID_ROWS',
  OPENING_BLOCKED: 'OPENING_BLOCKED',
  CONFIRM_REPLACE: 'CONFIRM_REPLACE',
} as const;
