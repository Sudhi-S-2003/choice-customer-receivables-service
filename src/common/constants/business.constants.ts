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

// Office cash and credit note rules: only the fallback when compliance's v_system_settings cannot be read
export const CASH_RULES = {
  // A petty voucher above this waits for the supervisor
  PETTY_CASH_LIMIT: Number(process.env.PETTY_CASH_LIMIT ?? 2000),
  // A credit note above this, or any refund, waits for the supervisor
  CREDIT_NOTE_LIMIT: Number(process.env.CREDIT_NOTE_LIMIT ?? 5000),
  OFFICE_CASH_LEDGER: process.env.OFFICE_CASH_LEDGER ?? 'CASH IN HAND - OFFICE',
  MD_CASH_LEDGER: process.env.MD_CASH_LEDGER ?? 'CASH TAKEN BY MD',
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
  // The customer master (customers.service.ts, customer-import.service.ts)
  CUSTOMER_CREATED: 'CUSTOMER_CREATED',
  CUSTOMER_EDITED: 'CUSTOMER_EDITED',
  CUSTOMERS_IMPORTED: 'CUSTOMERS_IMPORTED',
  COLLECTION: 'COLLECTION',
  COUNTER_OPENED: 'COUNTER_OPENED',
  COUNTER_CLOSED: 'COUNTER_CLOSED',
  CASH_VARIANCE: 'CASH_VARIANCE',
  CASH_HANDOVER: 'CASH_HANDOVER',
  COLLECTOR_CASH_RECEIVED: 'COLLECTOR_CASH_RECEIVED',
  CASH_TO_MD: 'CASH_TO_MD',
  CONTRA: 'CONTRA',
  PETTY_RAISED: 'PETTY_RAISED',
  PETTY_PAID: 'PETTY_PAID',
  PETTY_REJECTED: 'PETTY_REJECTED',
  OFFICE_CASH_REVERSED: 'OFFICE_CASH_REVERSED',
  BANK_LIST_CHANGED: 'BANK_LIST_CHANGED',
  EXPENSE_HEAD_CHANGED: 'EXPENSE_HEAD_CHANGED',
  CREDIT_NOTE_RAISED: 'CREDIT_NOTE_RAISED',
  CREDIT_NOTE_ISSUED: 'CREDIT_NOTE_ISSUED',
  CREDIT_NOTE_APPROVED: 'CREDIT_NOTE_APPROVED',
  CREDIT_NOTE_REJECTED: 'CREDIT_NOTE_REJECTED',
  CREDIT_NOTE_SET_OFF: 'CREDIT_NOTE_SET_OFF',
  CREDIT_NOTE_REVERSED: 'CREDIT_NOTE_REVERSED',
  // tally-sync-service reported that the ledger group move reached Tally
  TALLY_GROUP_SYNCED: 'CUSTOMER_TALLY_GROUP_SYNCED',
  // A FROM_TALLY office cash line another owner's bring-in asked for (a cash supplier payment entered in Tally). The documents
  // this service brings in are audited under their own action (COLLECTION, CREDIT_NOTE_ISSUED, CASH_TO_MD, CONTRA, PETTY_PAID)
  // with refs.fromTally = true
  OFFICE_CASH_FROM_TALLY: 'OFFICE_CASH_FROM_TALLY',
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
  // Brought in from Tally: the cash went straight to office cash (FROM_TALLY), never through a drawer, driver or collector
  OFFICE: 'OFFICE',
} as const;

export const HANDOVER_SOURCE = {
  DRIVER_TRIP: 'DRIVER_TRIP',
  FIELD_COLLECTOR: 'FIELD_COLLECTOR',
} as const;

export const KAFKA_TOPICS = {
  RECEIVABLE_EVENTS: 'financial-receivable-events',
  LOGISTICS_TRIP_EVENTS: 'logistics-trip-events',
  ORDER_LIFECYCLE: 'order-lifecycle-events',
  INVENTORY_STOCK_EVENTS: 'inventory-stock-events',
} as const;

export const KAFKA_EVENTS = {
  RECEIPT_MINTED: 'choice.customer.receipt_minted',
  COUNTER_CLOSED: 'choice.customer.counter_closed',
  OFFICE_CASH_POSTED: 'choice.customer.office_cash_posted',
  CREDIT_LIMIT_BREACHED: 'choice.customer.credit_limit_breached',
  TRIP_RELEASED: 'choice.logistics.trip_released',
  DELIVERED: 'choice.logistics.delivered',
  ORDER_CHARGED_TO_ACCOUNT: 'choice.order.charged_to_account',
  PETTY_RAISED: 'choice.customer.petty_raised',
  CREDIT_NOTE_RAISED: 'choice.customer.credit_note_raised',
  CREDIT_NOTE_ISSUED: 'choice.customer.credit_note_issued',
  CREDIT_NOTE_REVERSED: 'choice.customer.credit_note_reversed',
  RETURN_INSPECTED: 'choice.inventory.return_inspected',
  RETURN_FLAG_ACKNOWLEDGED: 'choice.inventory.return_flag_acknowledged',
} as const;

export const DOCUMENT_SERIES = {
  RECEIPT: 'RCT',
  CASH_TO_MD: 'CMD',
  CONTRA: 'CTR',
  PETTY_CASH: 'PCV',
  CREDIT_NOTE: 'CN',
} as const;

// Every series this service mints per company and year: published on v_document_sequences, moved by compliance's numbering event
export const NUMBERED_SERIES: string[] = Object.values(DOCUMENT_SERIES);

// The credit note series' prefix per company. Its number is not zero-filled: CTL/CN-281/26-27
export const CREDIT_NOTE_PREFIXES: Record<string, string> = { CTL: 'CTL/CN', FS: 'FS/CN' };
// Rule 46(b): a tax document's number may not pass 16 characters
export const DOC_NO_MAX_LENGTH = 16;

// Fallback only, when compliance's v_system_settings cannot be read
export const SELLER_STATE_CODE = process.env.SELLER_STATE_CODE ?? '32';

export const ERROR_CODES = {
  CUSTOMER_NOT_FOUND: 'CUSTOMER_NOT_FOUND',
  CUSTOMER_CODE_EXISTS: 'CUSTOMER_CODE_EXISTS',
  GSTIN_STATE_MISMATCH: 'GSTIN_STATE_MISMATCH',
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
  ROWS_REFUSED: 'ROWS_REFUSED',
  RANGE_TOO_LARGE: 'RANGE_TOO_LARGE',
  NO_CHANGES: 'NO_CHANGES',
  INVALID_ROWS: 'INVALID_ROWS',
  OPENING_BLOCKED: 'OPENING_BLOCKED',
  CONFIRM_REPLACE: 'CONFIRM_REPLACE',
  OFFICE_CASH_SHORT: 'OFFICE_CASH_SHORT',
  BANK_REQUIRED: 'BANK_REQUIRED',
  BANK_NOT_FOUND: 'BANK_NOT_FOUND',
  BANK_INACTIVE: 'BANK_INACTIVE',
  SAME_BANK: 'SAME_BANK',
  HEAD_NOT_FOUND: 'HEAD_NOT_FOUND',
  HEAD_INACTIVE: 'HEAD_INACTIVE',
  DUPLICATE_NAME: 'DUPLICATE_NAME',
  DUPLICATE_TALLY_NAME: 'DUPLICATE_TALLY_NAME',
  PETTY_VOUCHER_NOT_FOUND: 'PETTY_VOUCHER_NOT_FOUND',
  VOUCHER_NOT_FOUND: 'VOUCHER_NOT_FOUND',
  INVALID_STATE: 'INVALID_STATE',
  ALREADY_REVERSED: 'ALREADY_REVERSED',
  SELF_APPROVAL: 'SELF_APPROVAL',
  REQUEST_KEY_REUSED: 'REQUEST_KEY_REUSED',
  CREDIT_NOTE_NOT_FOUND: 'CREDIT_NOTE_NOT_FOUND',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  CUSTOMER_REQUIRED: 'CUSTOMER_REQUIRED',
  INVOICE_REQUIRED: 'INVOICE_REQUIRED',
  ITEM_REQUIRED: 'ITEM_REQUIRED',
  LINE_REQUIRED: 'LINE_REQUIRED',
  LINE_TWICE: 'LINE_TWICE',
  NO_QTY: 'NO_QTY',
  RATE_REQUIRED: 'RATE_REQUIRED',
  VALUE_REQUIRED: 'VALUE_REQUIRED',
  NOTHING_TO_CREDIT: 'NOTHING_TO_CREDIT',
  NOT_INVOICED: 'NOT_INVOICED',
  NOT_DELIVERED: 'NOT_DELIVERED',
  OVER_RETURN: 'OVER_RETURN',
  OVER_CREDIT: 'OVER_CREDIT',
  REFUND_INVOICE: 'REFUND_INVOICE',
  NOT_CASH_SALE: 'NOT_CASH_SALE',
  REFUND_ABOVE_CASH: 'REFUND_ABOVE_CASH',
  NO_CREDIT: 'NO_CREDIT',
  OVER_SET_OFF: 'OVER_SET_OFF',
  NO_OPEN_BILLS: 'NO_OPEN_BILLS',
  BALANCE_NOT_RESTORABLE: 'BALANCE_NOT_RESTORABLE',
  DOC_NO_TOO_LONG: 'DOC_NO_TOO_LONG',
  SERVICE_TOKEN_REQUIRED: 'SERVICE_TOKEN_REQUIRED',
  INVALID_DATE: 'INVALID_DATE',
  // Stage 3: an entry made only in Tally that the app's rules refuse. details.reason holds the rule's own code
  BRING_IN_REFUSED: 'BRING_IN_REFUSED',
  // details.reason values of a refusal that no other route raises
  CREDIT_NOTE_NUMBER_USED: 'CREDIT_NOTE_NUMBER_USED',
  TALLY_TOTAL_DIFFERS: 'TALLY_TOTAL_DIFFERS',
} as const;

// Stage 3 (tally-bring-in-contract.md): the words a brought-in document carries, as the demo's bringIn.ts
export const TALLY_BRING_IN = {
  NOTE: 'Brought in from Tally',
  PAID_TO: 'Entered in Tally',
  CREDIT_NOTE_NOTE: 'Entered directly in Tally',
} as const;

// The actor role written on an audit entry made by another service's token (svc:<service>), which has no role
export const SERVICE_ACTOR_ROLE = 'SERVICE';
