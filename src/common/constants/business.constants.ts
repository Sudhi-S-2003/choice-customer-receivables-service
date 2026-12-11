import { CustomerChannel } from '@prisma/client';

/**
 * Choice ERP Customer & Receivables business constants.
 * The thresholds below are only the fallback when compliance's v_system_settings cannot be read (see .env.example):
 * the supervisor's values on PUT /compliance/settings are the ones in force.
 */

/**
 * A cash customer's terms: what a new customer gets from someone without customer:credit_terms_manage (D-C2), and what
 * POST /customers and a new import row take when the credit fields are left out. 0 days is the web client's default for a
 * new customer (CustomerMaster.tsx) and the seed's cash accounts' (walk-in); the column itself has no default.
 */
export const CASH_CUSTOMER_TERMS = { creditLimit: 0, creditDays: 0, creditCycle: null } as const;

export const COUNTER_RULES = {
  DEFAULT_COUNTER_ID: 'COUNTER-01',
  // Indian currency notes & coins accepted at the counter
  VALID_DENOMINATIONS: ['500', '200', '100', '50', '20', '10', '5', '2', '1'] as string[],
} as const;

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


export const CUSTOMER_AUDIT_ACTIONS = {
  CHANNEL_CHANGED: 'CUSTOMER_CHANNEL_CHANGED',
  OWNER_CHANGED: 'CUSTOMER_OWNER_CHANGED',
  OWNER_STAFF_LINKED: 'OWNER_STAFF_LINKED',
  // The collection owner master (P6 M1): create, every field change (a rename, a Tally group, a title), deactivate, reactivate
  OWNER_CREATED: 'OWNER_CREATED',
  OWNER_UPDATED: 'OWNER_UPDATED',
  OWNER_DEACTIVATED: 'OWNER_DEACTIVATED',
  OWNER_REACTIVATED: 'OWNER_REACTIVATED',
  // The sister company mark: PUT /customers/:id/sister-company, with its reason (P6 M3)
  SISTER_COMPANY_CHANGED: 'CUSTOMER_SISTER_COMPANY_CHANGED',
  CUSTOMER_PRICE_SET: 'CUSTOMER_PRICE_SET',
  CUSTOMER_PRICE_REMOVED: 'CUSTOMER_PRICE_REMOVED',
  // P6e: a file of one customer's prices; a customer's wider rules; what the price jobs worked out, one line a rule or base change
  CUSTOMER_PRICES_IMPORTED: 'CUSTOMER_PRICES_IMPORTED',
  PRICE_RULE_ADDED: 'CUSTOMER_PRICE_RULE_ADDED',
  PRICE_RULE_CHANGED: 'CUSTOMER_PRICE_RULE_CHANGED',
  PRICE_RULE_DEACTIVATED: 'CUSTOMER_PRICE_RULE_DEACTIVATED',
  PRICE_RULE_REACTIVATED: 'CUSTOMER_PRICE_RULE_REACTIVATED',
  PRICES_RECALCULATED: 'CUSTOMER_PRICES_RECALCULATED',
  OPENING_IMPORTED: 'OPENING_IMPORTED',
  GO_LIVE_MARKED: 'GO_LIVE_MARKED',
  CUSTOMER_EMAIL_CHANGED: 'CUSTOMER_EMAIL_CHANGED',
  // Credit days, cycle or limit: PUT /customers/:id/credit-terms (with its reason), or an edit or import by a holder of
  // customer:credit_terms_manage
  CREDIT_TERMS_CHANGED: 'CUSTOMER_CREDIT_TERMS_CHANGED',
  // customer:pricing_manage
  PRICE_LEVEL_CHANGED: 'CUSTOMER_PRICE_LEVEL_CHANGED',
  // The minimum shelf life a batch must have left for this customer: PUT /customers/:id/shelf-life, with its reason (A7)
  SHELF_LIFE_CHANGED: 'CUSTOMER_SHELF_LIFE_CHANGED',
  // M3: POST /customers/:id/deactivate and /reactivate, each with its reason
  CUSTOMER_DEACTIVATED: 'CUSTOMER_DEACTIVATED',
  CUSTOMER_REACTIVATED: 'CUSTOMER_REACTIVATED',
  // Customer groups (0.2.0 step 5-11): customer-groups.service.ts, each in its change's transaction
  CUSTOMER_GROUP_CREATED: 'CUSTOMER_GROUP_CREATED',
  CUSTOMER_GROUP_UPDATED: 'CUSTOMER_GROUP_UPDATED',
  CUSTOMER_GROUP_DEACTIVATED: 'CUSTOMER_GROUP_DEACTIVATED',
  CUSTOMER_GROUP_REACTIVATED: 'CUSTOMER_GROUP_REACTIVATED',
  CUSTOMER_GROUP_MEMBERS_ADDED: 'CUSTOMER_GROUP_MEMBERS_ADDED',
  CUSTOMER_GROUP_MEMBERS_REMOVED: 'CUSTOMER_GROUP_MEMBERS_REMOVED',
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
  // 0.2.0 piece 13a (D2-49 amended): a cancel or alter of a document that may be in Tally is requested, then Tally confirms or refuses
  // it (tally-sync-events), or a person withdraws the request. A receipt's undo is RECEIPT_REVERSED when applied
  RECEIPT_REVERSED: 'RECEIPT_REVERSED',
  RECEIPT_CANCEL_REQUESTED: 'RECEIPT_CANCEL_REQUESTED',
  RECEIPT_CANCEL_CONFIRMED: 'RECEIPT_CANCEL_CONFIRMED',
  RECEIPT_TALLY_REFUSED: 'RECEIPT_TALLY_REFUSED',
  RECEIPT_TALLY_REQUEST_WITHDRAWN: 'RECEIPT_TALLY_REQUEST_WITHDRAWN',
  OFFICE_CASH_CANCEL_REQUESTED: 'OFFICE_CASH_CANCEL_REQUESTED',
  OFFICE_CASH_CANCEL_CONFIRMED: 'OFFICE_CASH_CANCEL_CONFIRMED',
  OFFICE_CASH_TALLY_REFUSED: 'OFFICE_CASH_TALLY_REFUSED',
  OFFICE_CASH_TALLY_REQUEST_WITHDRAWN: 'OFFICE_CASH_TALLY_REQUEST_WITHDRAWN',
  CREDIT_NOTE_CANCEL_REQUESTED: 'CREDIT_NOTE_CANCEL_REQUESTED',
  CREDIT_NOTE_ALTER_REQUESTED: 'CREDIT_NOTE_ALTER_REQUESTED',
  CREDIT_NOTE_CANCEL_CONFIRMED: 'CREDIT_NOTE_CANCEL_CONFIRMED',
  CREDIT_NOTE_ALTER_CONFIRMED: 'CREDIT_NOTE_ALTER_CONFIRMED',
  CREDIT_NOTE_TALLY_REFUSED: 'CREDIT_NOTE_TALLY_REFUSED',
  CREDIT_NOTE_TALLY_REQUEST_WITHDRAWN: 'CREDIT_NOTE_TALLY_REQUEST_WITHDRAWN',
  // tally-sync-service reported that the ledger group move reached Tally
  TALLY_GROUP_SYNCED: 'CUSTOMER_TALLY_GROUP_SYNCED',
  // A FROM_TALLY office cash line another owner's bring-in asked for (a cash supplier payment entered in Tally). The documents
  // this service brings in are audited under their own action (COLLECTION, CREDIT_NOTE_ISSUED, CASH_TO_MD, CONTRA, PETTY_PAID)
  // with refs.fromTally = true
  OFFICE_CASH_FROM_TALLY: 'OFFICE_CASH_FROM_TALLY',
  // 0.2.0 step 4-3: Tally's number taken from voucher.numbered (a receipt, a credit note, an office cash voucher, a note's cash refund),
  // or another number than the one the document carries (ours kept), written once by tally-numbers.service.ts
  TALLY_NUMBER_APPLIED: 'TALLY_NUMBER_APPLIED',
  TALLY_NUMBER_MISMATCH: 'TALLY_NUMBER_MISMATCH',
} as const;

// P6e: a customer's active wider rules, and the own prices one file may hold
export const MAX_ACTIVE_RULES = 200;
export const MAX_PRICE_FILE_ROWS = 5_000;

/** This service's background jobs (background-jobs.md): job_runs.job. */
export const JOBS = {
  PRICE_REFRESH: 'customer-price-refresh',
  PRICE_DAILY: 'customer-price-daily',
  // Not a job: the gate of the alert that says the price refreshes wait too long, one run an hour at most
  PRICE_LATE: 'customer-price-late',
  // 0.2.0 step 5-3: the copies of a sale's invoice number still empty whose sale is numbered (tally-outcomes/tally-number-catch-up.ts), each hour
  TALLY_NUMBER_CATCH_UP: 'tally-number-catch-up',
} as const;

// The most an order line's rate may be: a customer's price above it could not be billed
export const MAX_UNIT_PRICE = 99_999_999.99;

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
  // 0.2.0 piece 13a: the receipt was reversed while its cash was in an open day's drawer, with the collector, or in office cash from
  // Tally (that line drawn back): counted nowhere any more. A reversed receipt whose cash had already gone to office cash with a closed
  // day keeps DESK or HANDED_OVER (that day is history) and draws the cash back from office cash instead
  REVERSED: 'REVERSED',
} as const;

export const RECEIPT_STATUS = {
  ACTIVE: 'ACTIVE',
  REVERSED: 'REVERSED',
} as const;

/**
 * 0.2.0 piece 13a (D2-49 amended): a document's open request while it waits for Tally (tallyRequest), and the outcome events of
 * tally-sync-service (tally-sync-events, choice-doc tally-sync-contracts.md). The job kinds this service owns are the values of
 * TALLY_KINDS: v_tally_document_states' ref is `<kind>:<docId>`.
 */
export const TALLY_REQUEST = {
  CANCEL: 'CANCEL',
  ALTER: 'ALTER',
} as const;
export type TallyRequestKind = (typeof TALLY_REQUEST)[keyof typeof TALLY_REQUEST];

export const TALLY_KINDS = {
  RECEIPT: 'RECEIPT',
  CASH_TO_MD: 'CASH_TO_MD',
  CONTRA: 'CONTRA',
  PETTY_CASH: 'PETTY_CASH',
  CREDIT_NOTE: 'CREDIT_NOTE',
  CN_REFUND: 'CN_REFUND',
} as const;

// 0.2.0 step 4-3: voucher.numbered of a sale (docId the order) is read too, for the copies kept here of its invoice number (the bill's
// ref and the refs and invoice numbers naming it); never a job kind of this service
export const TALLY_SALES_KIND = 'SALES';

export const TALLY_OUTCOME_EVENTS = {
  VOUCHER_CANCELLED: 'choice.tally.voucher_cancelled',
  VOUCHER_ALTERED: 'choice.tally.voucher_altered',
  VOUCHER_REFUSED: 'choice.tally.voucher_refused',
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
  // 0.2.0 piece 13a: tally-sync-service's outcomes of a Cancel or Alter job (TALLY_OUTCOME_EVENTS)
  TALLY_SYNC_EVENTS: 'tally-sync-events',
} as const;

export const KAFKA_EVENTS = {
  RECEIPT_MINTED: 'choice.customer.receipt_minted',
  COUNTER_CLOSED: 'choice.customer.counter_closed',
  OFFICE_CASH_POSTED: 'choice.customer.office_cash_posted',
  CREDIT_LIMIT_BREACHED: 'choice.customer.credit_limit_breached',
  CUSTOMER_PRICE_CHANGED: 'choice.customer.customer_price_changed',
  // P6e: one note of a base price that moved customers' prices by rateAlertPct or more
  CUSTOMER_PRICES_MOVED: 'choice.customer.customer_prices_moved',
  // Inventory's, for the price jobs; and order-sales': an order found a saved price behind its base price
  LIST_PRICE_CHANGED: 'choice.inventory.list_price_changed',
  ITEMS_CHANGED: 'choice.inventory.items_changed',
  PRICE_LEVEL_CHANGED: 'choice.inventory.price_level_changed',
  CUSTOMER_PRICE_STALE: 'choice.order.customer_price_stale',
  TRIP_RELEASED: 'choice.logistics.trip_released',
  DELIVERED: 'choice.logistics.delivered',
  ORDER_CHARGED_TO_ACCOUNT: 'choice.order.charged_to_account',
  PETTY_RAISED: 'choice.customer.petty_raised',
  CREDIT_NOTE_RAISED: 'choice.customer.credit_note_raised',
  CREDIT_NOTE_ISSUED: 'choice.customer.credit_note_issued',
  CREDIT_NOTE_REVERSED: 'choice.customer.credit_note_reversed',
  RETURN_INSPECTED: 'choice.inventory.return_inspected',
  RETURN_FLAG_ACKNOWLEDGED: 'choice.inventory.return_flag_acknowledged',
  // 0.2.0 step 4-3: tally-sync-service's voucher.numbered (contract 7.3, tally-sync-events): Tally's number of a document it posted
  TALLY_VOUCHER_NUMBERED: 'choice.tally.voucher_numbered',
  // Where Tally has the voucher now: IN_TALLY, CANCELLED (cancelled there by a person) or REMOVED (deleted there)
  TALLY_VOUCHER_STANDING: 'choice.tally.voucher_standing',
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

export const ERROR_CODES = {
  CUSTOMER_NOT_FOUND: 'CUSTOMER_NOT_FOUND',
  CUSTOMER_CODE_EXISTS: 'CUSTOMER_CODE_EXISTS',
  GSTIN_STATE_MISMATCH: 'GSTIN_STATE_MISMATCH',
  // P6e: rows of a save that changed since they were read; levels; a customer's rules
  PRICES_CHANGED: 'PRICES_CHANGED',
  // A price dated ahead while the customer has one of its own in force: it would take its place today
  FUTURE_PRICE: 'FUTURE_PRICE',
  // A customer's price level from someone without customer:pricing_manage
  PRICE_LEVEL_NOT_ALLOWED: 'PRICE_LEVEL_NOT_ALLOWED',
  PRICE_LEVEL_NOT_FOUND: 'PRICE_LEVEL_NOT_FOUND',
  LEVEL_INACTIVE: 'LEVEL_INACTIVE',
  BASE_HAS_NO_PRICE: 'BASE_HAS_NO_PRICE',
  RULE_NOT_FOUND: 'RULE_NOT_FOUND',
  RULE_OVERLAP: 'RULE_OVERLAP',
  RULES_FULL: 'RULES_FULL',
  SCOPE_NOT_FOUND: 'SCOPE_NOT_FOUND',
  INVALID_PRICE: 'INVALID_PRICE',
  INVALID_DATE_RANGE: 'INVALID_DATE_RANGE',
  REFRESH_NOT_FOUND: 'REFRESH_NOT_FOUND',
  JOB_RUN_NOT_FOUND: 'JOB_RUN_NOT_FOUND',
  NOT_PARKED: 'NOT_PARKED',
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
  // P6 M1: another owner of the book has this name (spaces and case aside); another has this Tally group; Tally's own group
  NAME_TAKEN: 'NAME_TAKEN',
  TALLY_GROUP_TAKEN: 'TALLY_GROUP_TAKEN',
  TALLY_GROUP_RESERVED: 'TALLY_GROUP_RESERVED',
  // ... active customers belong to it; and it is inactive, so it takes no customer, staff link or reactivated customer
  OWNER_IN_USE: 'OWNER_IN_USE',
  OWNER_INACTIVE: 'OWNER_INACTIVE',
  // P6 M3: a deactivated customer takes no new price, and no sister mark; order-sales refuses it more
  CUSTOMER_INACTIVE: 'CUSTOMER_INACTIVE',
  // Customer groups (0.2.0 step 5-11): none of this book by that id; another of the book has the name; the group changed since it was
  // read; a name with no letter or number; a members list read past page 1 by number
  CUSTOMER_GROUP_NOT_FOUND: 'CUSTOMER_GROUP_NOT_FOUND',
  CUSTOMER_GROUP_TAKEN: 'CUSTOMER_GROUP_TAKEN',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  NAME_REQUIRED: 'NAME_REQUIRED',
  NOTHING_TO_CHANGE: 'NOTHING_TO_CHANGE',
  USE_CURSOR: 'USE_CURSOR',
  // An add from the customer list's filters with no filter: it would add the whole book
  NO_FILTER: 'NO_FILTER',
  // The sister mark: one customer per sister company in a book, and never the book's own company
  SISTER_CUSTOMER_TAKEN: 'SISTER_CUSTOMER_TAKEN',
  SISTER_SELF: 'SISTER_SELF',
  COUNTER_RECEIPT_MISMATCH: 'COUNTER_RECEIPT_MISMATCH',
  RECEIPT_NOT_FOUND: 'RECEIPT_NOT_FOUND',
  SISTER_CHANNEL: 'SISTER_CHANNEL',
  SISTER_OWNER: 'SISTER_OWNER',
  // The sister company's own ledger keeps its credit terms (S2)
  SISTER_TERMS: 'SISTER_TERMS',
  // ... and takes no minimum shelf life (A7)
  SISTER_SHELF_LIFE: 'SISTER_SHELF_LIFE',
  // A change of credit days, cycle or limit from someone without customer:credit_terms_manage (D-C2)
  CREDIT_TERMS_NOT_ALLOWED: 'CREDIT_TERMS_NOT_ALLOWED',
  STAFF_LINKED: 'STAFF_LINKED',
  STAFF_NOT_FOUND: 'STAFF_NOT_FOUND',
  EMPTY_FILE: 'EMPTY_FILE',
  BAD_HEADER: 'BAD_HEADER',
  TOO_MANY_ROWS: 'TOO_MANY_ROWS',
  ROWS_REFUSED: 'ROWS_REFUSED',
  RANGE_TOO_LARGE: 'RANGE_TOO_LARGE',
  // A list narrowed by a filter in an order that filter has no index for (common/dto/list-plan.ts)
  SORT_NOT_SUPPORTED: 'SORT_NOT_SUPPORTED',
  // A search that matches too many customers to read one at a time, and nothing else narrows the list (GET /receivables/receipts)
  SEARCH_TOO_BROAD: 'SEARCH_TOO_BROAD',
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
  // 0.2.0 D2-48: a note against an invoice whose date is not known (Rule 53(1A)); a customer with no state, so no place of supply
  ORIGINAL_INVOICE_DATE_MISSING: 'ORIGINAL_INVOICE_DATE_MISSING',
  CUSTOMER_STATE_MISSING: 'CUSTOMER_STATE_MISSING',
  // 0.2.0 D2-52: a note without reference is a value only; goods returned, or anything with GST, must name its invoice
  GOODS_NEED_INVOICE: 'GOODS_NEED_INVOICE',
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
  // 0.2.0 piece 13a (D2-49 amended, F-c, F-d): a document whose Cancel was confirmed or sent is never reopened; one request at a time;
  // a request already handed to Tally cannot be withdrawn; nothing to withdraw; the Tally state could not be read (a withdraw never
  // guesses); something is set against the document; the credit note's IRN is still live; a receipt that settles an invoice directly
  // (counter or delivery), or whose cash is still counted in an open billing day's handover, cannot be undone here
  CANCEL_FINAL: 'CANCEL_FINAL',
  TALLY_REQUEST_OPEN: 'TALLY_REQUEST_OPEN',
  TALLY_REQUEST_SENT: 'TALLY_REQUEST_SENT',
  NO_TALLY_REQUEST: 'NO_TALLY_REQUEST',
  TALLY_STATE_UNAVAILABLE: 'TALLY_STATE_UNAVAILABLE',
  SET_AGAINST: 'SET_AGAINST',
  IRN_ACTIVE: 'IRN_ACTIVE',
  RECEIPT_NOT_REVERSIBLE: 'RECEIPT_NOT_REVERSIBLE',
  RECEIPT_CASH_IN_DRAWER: 'RECEIPT_CASH_IN_DRAWER',
  // 0.2.0 step 4-3: voucher.numbered names a document not here (yet: 503, waited out then parked); Tally's number is one another
  // document of the book carries (409, parked for a person); a print of a document still waiting for its number from Tally (409)
  NUMBERED_DOCUMENT_NOT_FOUND: 'NUMBERED_DOCUMENT_NOT_FOUND',
  TALLY_NUMBER_CLASH: 'TALLY_NUMBER_CLASH',
  NUMBER_PENDING: 'NUMBER_PENDING',
} as const;

// Stage 3 (tally-bring-in-contract.md): the words a brought-in document carries, as the demo's bringIn.ts
export const TALLY_BRING_IN = {
  NOTE: 'Brought in from Tally',
  PAID_TO: 'Entered in Tally',
  CREDIT_NOTE_NOTE: 'Entered directly in Tally',
} as const;

// The actor role written on an audit entry made by another service's token (svc:<service>), which has no role
export const SERVICE_ACTOR_ROLE = 'SERVICE';
