/**
 * The register of this service's reads of many rows (the paging audit, 24 Nov 2026): every findMany, groupBy and raw statement in src,
 * and every read of another service's views, that names no limit of its own, with what bounds it. A new one that is not here fails, and
 * so does an entry whose statement is gone. Which index each list reads is checked in test/index-plans-db.ts.
 *
 *   npx ts-node test/query-register.ts
 */
import * as assert from 'assert';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { audit } from './query-scan';

const PAGE = 'the list helper: the keys of one page, take is in args (bounded-list.ts)';
const ONE_ROW = 'one row, by its key';
const LOCK = 'an advisory lock: no rows';
const IDS = 'the rows of one page, by id';
const STATEMENTS = 'the statements of the reads of this reader';

const RUNNER = 'the house job runner: one run, its cursor or its chunk, by key; its status reads at most the runs asked for';

const SNAPSHOT = 'the settings snapshot (0.2.0 D2-47): one company\'s row, the minute\'s run row or one alert, by its key; the run rows older than a day';

const REGISTER: Record<string, string> = {
  // Company settings as last known good (0.2.0 D2-47, common/settings/settings-snapshot.ts)
  'common/settings/settings-snapshot.ts#storeSettings raw': SNAPSHOT,
  'common/settings/settings-snapshot.ts#storeSettings raw (2)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#storeSettings raw (3)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#storeSettings raw (4)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#storeSettings raw (5)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#tick raw': SNAPSHOT,
  'common/settings/settings-snapshot.ts#tick raw (2)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#tick raw (3)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#setAlert raw': SNAPSHOT,
  'common/settings/settings-snapshot.ts#setAlert raw (2)': SNAPSHOT,
  'infrastructure/settings/settings-snapshot.service.ts#constructor reader': 'v_system_settings: one row per company (two), LIMIT 100',
  // 0.2.0 step 5-19a: the reader's database watched for the C5 cache line (a pass-through of the snapshot's own statements
  // above, each by its key) and GET /metrics (src/modules/health/metric-gauges.ts: the timeout, then one capped count)
  'infrastructure/settings/settings-snapshot.service.ts#$queryRaw raw': "the settings snapshot reader's own statements, passed through: one company by its key",
  'infrastructure/settings/settings-snapshot.service.ts#watchedDb raw': "the settings snapshot reader's own writes, passed through: one company by its key",
  'modules/health/metrics.controller.ts#collect raw': 'SET LOCAL statement_timeout: no rows',
  'modules/health/metrics.controller.ts#collect raw (2)': 'one row: a count capped at COUNT_CAP (100,000) along its index, test:index-plans-db',
  // The customer statement PDF (0.2.0 D2-48): one customer's balance before and to the period's end, a SUM (one row); its moves have LIMIT
  'modules/documents/receivables-documents.service.ts#statementPdf raw': "one customer's ledger balance: a SUM, one row",
  'modules/documents/receivables-documents.service.ts#statementPdf raw (3)': "one customer's ledger balance: a SUM, one row",
  // A receipt's frozen balances (0.2.0 B14): the bills it allocates to, by id, take is their count
  'modules/receivables/receipt-ledger.service.ts#mint customerBill.findMany': IDS,
  // Parked Kafka events (0.2.0 F8, N1): one row by its key, written or closed
  // The counter day (0.2.0 F11): cash holds it shared, the close alone
  'modules/counter/counter-day.ts#holdOpenCounterDay raw': LOCK,
  'modules/counter/counter-day.ts#lockCounterDayForClose raw': LOCK,
  'modules/counter/counter-day.ts#holdCounterDayOf raw': LOCK,
  'infrastructure/messaging/parked-events.ts#park raw': ONE_ROW,
  'infrastructure/messaging/parked-events.service.ts#replay raw': ONE_ROW,
  'infrastructure/messaging/parked-events.service.ts#resolve raw': ONE_ROW,
  'common/jobs/job-runner.ts#open raw': RUNNER,
  'common/jobs/job-runner.ts#open raw (2)': RUNNER,
  'common/jobs/job-runner.ts#open raw (3)': RUNNER,
  'common/jobs/job-runner.ts#runs raw': RUNNER,
  'common/jobs/job-runner.ts#close raw': RUNNER,
  'common/jobs/job-runner.ts#close raw (2)': RUNNER,
  'common/jobs/job-runner.ts#transaction raw': RUNNER,
  'common/jobs/job-runner.ts#transaction raw (2)': RUNNER,
  'common/jobs/job-runner.ts#cursorStep raw (2)': RUNNER,
  'common/jobs/job-runner.ts#makeChunk raw': RUNNER,
  'common/jobs/job-runner.ts#makeChunk raw (2)': RUNNER,
  'common/jobs/job-runner.ts#makeChunk raw (3)': RUNNER,
  'common/jobs/job-runner.ts#makeChunk raw (4)': RUNNER,
  'common/jobs/job-runner.ts#workChunk raw (2)': RUNNER,
  'common/jobs/job-runner.ts#recordFailure raw': RUNNER,
  'common/jobs/job-runner.ts#recordFailure raw (2)': RUNNER,
  'common/jobs/job-runner.ts#alertParked raw': RUNNER,
  'common/jobs/job-runner.ts#alertParked raw (3)': RUNNER,
  'common/jobs/job-runner.ts#status raw (2)': RUNNER,
  'common/jobs/job-runner.ts#status raw (3)': RUNNER,
  'common/jobs/job-runner.ts#status raw (4)': RUNNER,
  'common/jobs/job-runner.ts#resumeCursor raw': RUNNER,
  'common/jobs/job-runner.ts#resumeChunk raw': RUNNER,
  'common/utils/document-sequence.util.ts#nextYearlyNo raw': ONE_ROW,
  'common/utils/document-sequence.util.ts#nextCreditNoteNo raw': ONE_ROW,
  'common/utils/document-sequence.util.ts#keepYearlyNo raw': ONE_ROW,
  'infrastructure/readers/compliance-settings-reader.service.ts#readCreditNoteDocuments reader': 'the credit notes of one page, by id: at most 100; or one note (creditNoteDocument, the IRN gate of a reverse)',
  'infrastructure/readers/tally-state-reader.service.ts#read reader': "one document's row of tally-sync's v_tally_document_states, by company and ref (the shared reader)",
  'infrastructure/readers/tally-number-reader.service.ts#numbersOf reader': "Tally's numbers of at most 100 documents of one book and kind, by ref = ANY on tally-sync's v_tally_document_states (0.2.0 step 5-3, the shared reader; numberOf is the same statement with one ref)",
  'infrastructure/readers/inventory-reader.service.ts#findCatalogItems reader': 'the items of one page of prices, or one item, by id',
  'infrastructure/readers/inventory-reader.service.ts#creditItemFacts reader': 'the items of one credit note, by id: at most 200 lines',
  'infrastructure/readers/inventory-reader.service.ts#itemCount reader': 'one number: the items of the master, once a refresh',
  'infrastructure/readers/inventory-reader.service.ts#taxa reader': "the brands and categories of one customer's rules, by id: at most 200",
  'infrastructure/readers/inventory-reader.service.ts#aliasesOf reader': 'what was merged into the brand and category of one item, or of one order, by index',
  'infrastructure/readers/inventory-reader.service.ts#itemPrices reader': 'the items of one page, one chunk or one file, by id, times the price levels of a book (at most 45)',
  'infrastructure/readers/inventory-reader.service.ts#query reader': STATEMENTS,
  'infrastructure/readers/logistics-reader.service.ts#tripsOf reader': 'the trips of one counter screen, by id: open work, at most 1,000',
  'infrastructure/readers/logistics-reader.service.ts#query reader': STATEMENTS,
  'infrastructure/readers/order-reader.service.ts#ordersOf reader': "the orders of one page of receipts, or of one counter day's, by id: at most 1,000",
  'infrastructure/readers/order-reader.service.ts#ledgerInvoicesLater reader': "one number: one customer's invoices after a ledger position (a balance)",
  'infrastructure/readers/order-reader.service.ts#invoiceNosOf reader': 'the orders of one page of a ledger, by id',
  'infrastructure/readers/order-reader.service.ts#creditableInvoice reader': "one invoice's lines",
  'infrastructure/readers/order-reader.service.ts#creditableInvoices reader (4)': 'the lines of one page of invoices',
  'infrastructure/readers/order-reader.service.ts#query reader': STATEMENTS,
  'infrastructure/readers/procurement-reader.service.ts#counterPayments reader': "one business day's cash payments to suppliers",
  'infrastructure/readers/staff-reader.service.ts#namesOf reader': 'the people of one page, by id',
  'modules/counter/counter.service.ts#receiveFromFieldCollector receipt.findMany': 'the receipts of one handover, at most 1,000 a statement (inChunks)',
  'modules/counter/counter.service.ts#takingsOf raw': 'one row per trip of one counter screen (open work), at most 1,000 trips a statement',
  'modules/counter/counter.service.ts#takingsOf raw (2)': 'the cheques of the trips of one counter screen (open work)',
  'modules/credit-notes/credit-notes.service.ts#notesPage creditNote.findMany': PAGE,
  'modules/credit-notes/credit-notes.service.ts#notesByIds creditNote.findMany': IDS,
  'modules/credit-notes/credit-notes.service.ts#invoiceRows customerBill.groupBy': 'the bills of the invoices of one page (at most 100) or of one invoice, by order id',
  'modules/credit-notes/credit-notes.service.ts#setOff raw': ONE_ROW,
  'modules/credit-notes/credit-notes.service.ts#followSeries raw': ONE_ROW,
  'modules/credit-notes/credit-notes.service.ts#reduceBills raw (2)': 'the bills a note takes from, by id, locked: at most 1,000 (MAX_ROWS)',
  'modules/credit-notes/credit-notes.service.ts#restoreBills raw': 'the bills a note took from, by id, locked: at most 1,000 (MAX_ROWS)',
  // Tally's outcomes (0.2.0 piece 13a): the note locked, and the bills its confirmed set-off takes from, locked
  'modules/credit-notes/credit-notes.service.ts#applyTallyOutcome raw': ONE_ROW,
  'modules/credit-notes/credit-notes.service.ts#applyTallyOutcome raw (2)': 'the bills a held set-off takes from, by id, locked: at most 1,000 (MAX_ROWS)',
  // A receipt's reversal (0.2.0 piece 13a): its bills, by id, locked, and each given back its allocation
  'modules/receivables/receipt-reversal.service.ts#restoreBills raw': 'the bills one receipt allocated to, by id, locked: at most 1,000 (MAX_ALLOCATIONS)',
  'modules/receivables/receipt-reversal.service.ts#restoreBills raw (2)': ONE_ROW,
  'modules/credit-notes/credit-notes.service.ts#lockOrder raw': LOCK,
  'modules/credit-notes/credit-notes.service.ts#namesOfNotes raw': 'one probe per customer of one page',
  'modules/credit-notes/credit-notes.service.ts#countsOf raw': 'one row per note of one page (0.2.0 A8): three counts on the indexes by note',
  'modules/customers/credit-standing.service.ts#openTotals raw': 'one row per customer of one page (0.2.0 A1): the figures of its open bills, summed on the partial index',
  'modules/customers/customer-import.service.ts#importCsv raw': LOCK,
  'modules/customers/customer-import.service.ts#refreshStatistics raw': 'a setting: no rows',
  'modules/customers/customer-import.service.ts#refreshStatistics raw (2)': 'a setting: no rows',
  'modules/customers/customer-import.service.ts#refreshStatistics raw (3)': "ANALYZE: PostgreSQL's own sample",
  'modules/customers/customer-import.service.ts#refreshStatistics raw (4)': 'one row of the catalogue',
  'modules/customers/customer-import.service.ts#readFile customer.findMany': 'the codes of one file, at most 1,000 a statement (inChunks)',
  'modules/customers/customer-price-jobs.service.ts#work raw': ONE_ROW,
  'modules/customers/customer-price-jobs.service.ts#refreshes priceRefresh.findMany': IDS,
  'modules/customers/customer-price-work.ts#requestPrices raw': 'what one change or one event names, inserted: at most 1,000',
  'modules/customers/customer-price-work.ts#lockPrices raw': 'a count: the customers of one chunk, at most 100',
  'modules/customers/customer-price-work.ts#reconcile customer.findMany': 'the pairs of one chunk: at most 100, or the items of one save or order (at most 200)',
  'modules/customers/customer-price-work.ts#reconcile customerPrice.findMany': 'the pairs of one chunk: at most 100, or the items of one save or order (at most 200)',
  'modules/customers/customer-price-work.ts#reconcile raw': 'the pairs of one chunk: at most 100, or the items of one save or order (at most 200)',
  'modules/customers/customer-price-work.ts#reconcile raw (2)': 'the pairs of one chunk: at most 100, or the items of one save or order (at most 200)',
  'modules/customers/customer-price-work.ts#reconcile raw (3)': 'the pairs of one chunk: at most 100, or the items of one save or order (at most 200)',
  'modules/customers/customer-prices.service.ts#products customerPrice.findMany': 'the items of one page, or of one search step (1,000), by the unique key',
  'modules/customers/customer-prices.service.ts#products customerPrice.findMany (2)': 'the items of one page, or of one search step (1,000), by the unique key',
  'modules/customers/customer-prices.service.ts#save customerPrice.findMany': 'the rows of one save, by the unique key: at most 100',
  'modules/customers/customer-prices.service.ts#apply customerPrice.findMany': 'the rows of one save or one file, in chunks (inChunks, WRITE_CHUNK)',
  'modules/customers/customer-prices.service.ts#apply raw': 'the rows of one save or one file, in chunks (inChunks, WRITE_CHUNK)',
  'modules/customers/customer-prices.service.ts#apply raw (2)': 'the rows of one save or one file, in chunks (inChunks, WRITE_CHUNK)',
  'modules/customers/customer-prices.service.ts#apply raw (3)': 'the rows of one save or one file, in chunks (inChunks, WRITE_CHUNK)',
  'modules/customers/customer-prices.service.ts#readFile customerPrice.findMany': 'the items of one file, at most 1,000 a statement (inChunks)',
  'modules/customers/customer-prices.service.ts#byIds customerPrice.findMany': IDS,
  'modules/customers/customer-prices.service.ts#lockCustomer raw': ONE_ROW,
  'modules/customers/customers.service.ts#updateCreditTerms raw': ONE_ROW,
  'modules/customers/customers.service.ts#updateCreditTerms raw (2)': "one number: one customer's open bills",
  'modules/customers/customers.service.ts#updateShelfLife raw': ONE_ROW,
  'modules/customers/customers.service.ts#setSisterCompany raw': ONE_ROW,
  'modules/customers/customers.service.ts#assignOwner raw': 'the customers chosen, locked: at most 500 (MAX_BULK_OWNER_CUSTOMERS)',
  'modules/customers/customers.service.ts#assignOwner customer.findMany': 'the customers chosen: at most 500 (MAX_BULK_OWNER_CUSTOMERS)',
  'modules/customers/customers.service.ts#billsByIds customerBill.findMany': IDS,
  'modules/customers/customers.service.ts#runningLedger raw (2)': "one number: one side of one customer's receipts, notes and opening bills (a balance)",
  // Customer groups (0.2.0 step 5-11): the customers one call names (1 to 100, GROUP_MEMBERS_PER_CALL), and one page of the filters
  'modules/customers/customer-groups.service.ts#addMembers customer.findMany': 'the customers one call names: at most 100 (GROUP_MEMBERS_PER_CALL), take is their count',
  'modules/customers/customer-groups.service.ts#addMembers customerGroupMember.findMany': 'which of those at most 100 are in the group already, by the primary key; take is their count',
  'modules/customers/customer-groups.service.ts#addFromFilters customer.findMany': 'nextBatch: one page of the filters, at most 100 (GROUP_MEMBERS_PER_CALL); take is in args',
  'modules/customers/customer-groups.service.ts#addFromFilters customerGroupMember.findMany': 'which of that page (at most 100) are in the group already, by the primary key; take is their count',
  'modules/customers/customer-groups.service.ts#removeMembers customerGroupMember.findMany': 'the members one call names: at most 100 (GROUP_MEMBERS_PER_CALL), by the primary key; take is their count',
  'modules/customers/owners.service.ts#lockOwner raw': ONE_ROW,
  'modules/customers/owners.service.ts#lockOwner raw (2)': ONE_ROW,
  'modules/customers/owners.service.ts#listOwners customer.groupBy': 'one row per owner of one page, over their customers and the unassigned (a short master: one per debtors group)',
  'modules/customers/owners.service.ts#listOwners customer.groupBy (2)': 'one row per owner of one page, over their customers and the unassigned',
  'modules/customers/owners.service.ts#loadBuckets raw': "one row per owner of one page, over the book's open bills",
  'modules/customers/owners.service.ts#inactiveOwnersWithDues raw': "the book's inactive owners still owed money (GET /owners?withDues=true, 0.2.0 9d): a short master, one per person who chases dues",
  'modules/customers/owners.service.ts#lockOwners raw': LOCK,
  'modules/customers/owners.service.ts#queueGroupMove raw': "one owner's customers, when its Tally group changes: one number comes back",
  'modules/health/health.controller.ts#readiness raw': 'SELECT 1',
  'modules/office-cash/office-cash-book.service.ts#draw raw': ONE_ROW,
  'modules/office-cash/office-cash-book.service.ts#receive raw': ONE_ROW,
  'modules/office-cash/office-cash-book.service.ts#replaceOpening raw': ONE_ROW,
  'modules/office-cash/office-cash-book.service.ts#replaceOpening raw (2)': ONE_ROW,
  'modules/office-cash/office-cash.service.ts#entries raw (3)': "one number: what the book's lines after a day moved, from the index alone",
  'modules/opening/opening.service.ts#postBills raw': "one book's opening bills, locked, before go-live: what earlier files posted, at most 20,000 a file (MAX_OPENING_ROWS)",
  'modules/opening/opening.service.ts#postBills customerBill.groupBy': 'one row per customer with an opening bill, before go-live: at most 20,000 a file',
  'modules/opening/opening.service.ts#lockState raw': ONE_ROW,
  'modules/opening/opening.service.ts#parseBills raw': "one boolean, over the book's opening bills, before go-live",
  'modules/opening/opening.service.ts#registerTallyLedgers bankAccount.findMany': "one book's banks: a short master",
  'modules/opening/opening.service.ts#registerTallyLedgers expenseHead.findMany': "one book's expense heads: a short master",
  'modules/opening/opening.service.ts#loadCustomers raw': "the customers a file names, of one book's customers read once; at most 20,000 rows a file",
  'modules/opening/opening.service.ts#loadCustomers customer.findMany': 'the customers a file names, at most 1,000 a statement (inChunks)',
  'modules/opening/opening.service.ts#loadInvoiceRefs raw': "the references a file repeats, among the bills of its customers, before go-live; at most 1,000 customers a statement",
  'modules/receivables/numbering-events.consumer.ts#handle raw': ONE_ROW,
  'modules/receivables/receipt-ledger.service.ts#nextReceiptNo raw': ONE_ROW,
  'modules/receivables/receipt-ledger.service.ts#oldestBills raw': "one customer's open bills, read once; the ones a payment takes from come back",
  'modules/receivables/receivables.service.ts#ageingBuckets raw': "five rows, over the book's open bills (its partial index): a numbered page of the overview",
  'modules/receivables/receivables.service.ts#filteredSummary raw': 'one row, over the customers the filters select: a numbered page of the overview',
  'modules/receivables/receivables.service.ts#filteredSummary raw (2)': "five rows, over the book's open bills: a numbered page of the overview",
  'modules/receivables/receivables.service.ts#bookSummary raw': "one row, over the book's customers (an index-only read): a numbered page of the overview",
  'modules/receivables/receivables.service.ts#getOverview raw (3)': 'one row per customer of one page, over their notes with credit on account',
  'modules/receivables/receivables.service.ts#listReceipts receipt.findMany (2)': PAGE,
  'modules/receivables/tally-receipt.service.ts#components bankAccount.findMany': 'the banks of one receipt: at most 20 tenders',
};

const results: [string, boolean, string?][] = [];
function check(name: string, run: () => void) {
  try {
    run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.message ?? String(err)]);
  }
}

const { sites, unexplained, stale } = audit('src', REGISTER);
check(`every read of many rows in src names its limit or is in the register (${sites.length} reads, ${Object.keys(REGISTER).length} registered)`, () => {
  assert.ok(sites.length > 100, 'the scan found too little');
  assert.deepStrictEqual(unexplained.map((s) => `${s.key} (line ${s.line}): ${s.text}`), []);
});
check('no entry of the register is stale', () => assert.deepStrictEqual(stale, []));
check('a read that is not registered, or an entry that is gone, would fail', () => {
  const [one] = Object.keys(REGISTER);
  const { [one]: _gone, ...rest } = REGISTER;
  assert.deepStrictEqual(audit('src', rest).unexplained.map((s) => s.key), [one]);
  assert.deepStrictEqual(audit('src', { ...REGISTER, 'x.ts#y z.findMany': 'gone' }).stale, ['x.ts#y z.findMany']);
  assert.deepStrictEqual(audit('src', { ...REGISTER, [one]: ' ' }).unexplained.map((s) => s.key), [one]);
});
check('no list counts a relation (Prisma joins a count of the whole other table), drops repeats in memory (distinct), or pages by orderByStable or pageOrCursor', () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
  for (const file of files('src').filter((f) => f.endsWith('.ts') && !/list-query|bounded-list/.test(f))) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /_count:\s*\{\s*select/, file);
    assert.doesNotMatch(source, /\bdistinct:\s*\[/, file);
    assert.doesNotMatch(source, /\bpageOrCursor\(|\borderByStable\(/, file);
  }
});

const failed = results.filter(([, ok]) => !ok);
for (const [name, ok, error] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${error ? `\n      ${error}` : ''}`);
console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
