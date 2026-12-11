/**
 * 0.2.0 step 4-3 on a real PostgreSQL, small (1 to 10 rows): receipts (RCT), credit notes (CN) and office cash vouchers (CMD, CTR,
 * PCV) numbered by Tally, and this service's copies of a sale's invoice number.
 *  - The real TallyNumberingReaderService against a stand-in v_tally_numbering (tally-sync's view, made here as a view over a table):
 *    TALLY, ERP, and UNKNOWN for no row, a value it does not know, another company, no URL and a database it cannot reach.
 *  - Saved unnumbered when the series is Tally's or not known (receiptNo / cnNo / voucherNo null, the issued state set, no sequence
 *    touched, the trail reading "(number pending from Tally)", the views' doc_no and tally_number null, the print 409 NUMBER_PENDING);
 *    minted as before when it is the ERP's.
 *  - voucher.numbered (TallyNumbersService.applyNumbered, through TallyOutcomesConsumer as it comes off tally-sync-events): the
 *    number, the event id, one audit line, the views' tally_number, the office cash book's ref. The same event again: nothing. 8 copies
 *    at once (each its own connection): one change, one audit line. Another number for a numbered document: ours kept, one
 *    TALLY_NUMBER_MISMATCH for 8 copies. A number another document holds: 409 TALLY_NUMBER_CLASH. No document: 503. Not ours: IGNORED.
 *  - CN_REFUND: Tally's number of a note's cash refund (refundTallyNo, v_tally_refunds.tally_number), the first kept.
 *  - SALES: the bill's ref, the allocations' refs and the notes' invoiceNo filled where empty; no bill is IGNORED; charged_to_account
 *    takes the order's number when its event has none, and never overwrites a bill's ref.
 *  - The 1 April rollover on RCT, CN and CMD: 31 Mar 2027 23:59 IST mints /26-27, 1 Apr 2027 00:00 IST starts /27-28 at 1.
 *  - 0.2.0 step 5-3, a sale's number that came before its row (tally-sync's v_tally_document_states stood in by a view over a table):
 *    charged_to_account and a credit note's invoice take it from the view while order-sales has none; the hourly catch-up by 8 copies.
 *  - 0.2.0 step 5-3b, one invoice number in two financial years (order-sales' v_creditable_invoices and its lines stood in by views over
 *    a table, read by the real OrderReaderService): a credit note keyed in Tally takes the latest invoice of that number on or before its
 *    own date, never a later one or another customer's; a receipt's Agst Ref never takes a sale's bill dated after it.
 *  - Step 4-4: a receipt and the three office cash vouchers brought in from a Tally voucher with no number are kept without one (no
 *    series moved, even on an ERP series), origin TALLY, the trail reading "(no number in Tally)"; a credit note brought in is TALLY and
 *    credit_note_issued still says fromTally; the API (detail and list) shows origin, CHOICE_ERP for documents made in the app and the customer.
 *
 *   TALLY_NUMBERS_TEST_DATABASE_URL=<throwaway url> npm run test:tally-numbers-db   (run-db-suite.sh applies the init and the views)
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { businessToday, toDbDate } from '../src/common/utils/date.util';
import { documentNumberYear, nextCreditNoteNo, nextYearlyNo } from '../src/common/utils/document-sequence.util';
import { dec } from '../src/common/utils/money.util';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { TallyNumberingReaderService } from '../src/infrastructure/readers/tally-numbering-reader.service';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { CreditNotesService } from '../src/modules/credit-notes/credit-notes.service';
import { ListCreditNotesQueryDto } from '../src/modules/credit-notes/dto/credit-note.dto';
import { CreditStandingService } from '../src/modules/customers/credit-standing.service';
import { CustomersService } from '../src/modules/customers/customers.service';
import { ReceivablesDocumentsService } from '../src/modules/documents/receivables-documents.service';
import { OfficeCashBookService } from '../src/modules/office-cash/office-cash-book.service';
import { OfficeCashService } from '../src/modules/office-cash/office-cash.service';
import { ReceiptLedgerService } from '../src/modules/receivables/receipt-ledger.service';
import { ReceiptReversalService } from '../src/modules/receivables/receipt-reversal.service';
import { ReceivablesService } from '../src/modules/receivables/receivables.service';
import { ListReceiptsQueryDto } from '../src/modules/receivables/dto/receivables.dto';
import { TallyReceiptService } from '../src/modules/receivables/tally-receipt.service';
import { TallyNumberedEvent, TallyNumbersService } from '../src/modules/tally-outcomes/tally-numbers.service';
import { TallyOutcomesConsumer } from '../src/modules/tally-outcomes/tally-outcomes.consumer';
import { seedId } from '../prisma/seed-ids';
import { financialYearOf } from '../src/common/utils/financial-year.util';
import { JOBS } from '../src/common/constants/business.constants';
import { JobRunner, Semaphore } from '../src/common/jobs/job-runner';
import { TallyNumberReaderService } from '../src/infrastructure/readers/tally-number-reader.service';
import { catchUpSlot, TallyNumberCatchUpService } from '../src/modules/tally-outcomes/tally-number-catch-up';

Logger.overrideLogger(false);
const tid = (name: string): string => seedId(`test:tally-numbers:${name}`);
const url = process.env.TALLY_NUMBERS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url || !/(scratch|throwaway|tmp|temp|test)/i.test(new URL(url).pathname) || (new URL(url).port || '5432') === '5432') {
  console.error('Refused: give a throwaway database (its name says throwaway or test) on a port other than 5432.');
  process.exit(2);
}

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack?.split('\n').slice(0, 6).join(' | ') ?? String(err)]);
  }
}

const BOOK = 'CTL';
const OTHER = 'FS';
const SYSTEM = 'tally-sync-service';
const WORKERS = 8;
const PENDING = '(number pending from Tally)';
const CUSTOMER = tid('customer');
const FY = documentNumberYear();
const person = (id: string, permissions: string[]): RequestUser => ({ id, code: id, name: id, email: `${id}@x`, roleId: 'R', roleCode: 'R', roleName: 'R', permissions, sessionId: 's', companies: [] }) as any;
const BILLING = person(tid('usr-billing'), [PERMISSIONS.CREDIT_NOTE_RAISE, PERMISSIONS.PETTY_CASH_RAISE, PERMISSIONS.RECEIVABLES_COLLECT, PERMISSIONS.OFFICE_CASH_MD_PAYOUT]);
const SETTINGS = { warnPct: 80, overdueGraceDays: 30, changeFloat: dec(4000), creditNoteLimit: dec(5000), pettyCashLimit: dec(2000), officeCashLedger: 'OFFICE', mdCashLedger: 'MD', companyStateCode: '32' };
/** Each series this suite numbers, as the stand-in view holds it. */
const KEYS = ['RCT', 'CN', 'CMD', 'CTR', 'PCV'] as const;

async function main() {
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const clients = Array.from({ length: WORKERS }, () => new PrismaClient({ datasources: { db: { url } } }));
  const reader = new TallyNumberingReaderService({ get: (key: string, fallback?: string) => (key === 'TALLY_READ_DATABASE_URL' ? url : fallback) } as any);
  const outbox = new OutboxService();
  const settings: any = { getSettings: async () => SETTINGS, creditRulesForDisplay: async () => ({ warnPct: 80, overdueGraceDays: 30 }), creditNoteDocuments: async () => new Map(), creditNoteDocument: async () => null };
  const staff: any = { namesOf: async () => new Map() };
  // The sale order-sales holds (for charged_to_account's number when its event has none)
  const orderNumbers = new Map<string, string | null>();
  const orders: any = { ordersOf: async (ids: string[]) => new Map(ids.filter((id) => orderNumbers.has(id)).map((id) => [id, { orderId: id, orderNo: 'SO-1', invoiceNo: orderNumbers.get(id) ?? null, companyId: BOOK, customerId: CUSTOMER }])) };
  const ledger = new ReceiptLedgerService(outbox);
  const standing = new CreditStandingService(prisma as any, outbox, settings);
  const receivables = new ReceivablesService(prisma as any, ledger, standing, {} as any, orders, staff, reader);
  const book = new OfficeCashBookService(outbox);
  const office = new OfficeCashService(prisma as any, book, settings, staff, outbox, undefined, reader);
  const notes = new CreditNotesService(prisma as any, book, outbox, settings, orders, {} as any, staff, { reverseReturn: async () => ({}) } as any, undefined, reader);
  const reversal = new ReceiptReversalService(prisma as any, book, receivables);
  const tallyNumbers = new TallyNumbersService(prisma as any);
  const consumer = new TallyOutcomesConsumer({ get: () => 'false' } as any, {} as any, reversal, office, notes, tallyNumbers);
  const workers = clients.map((c) => new TallyNumbersService(c as any));
  const docs = new ReceivablesDocumentsService(prisma as any, { sellerOf: async () => ({}) } as any, orders, staff, {} as any);
  const today = toDbDate(businessToday());

  const setSeries = async (numberedBy: string | null) => {
    await prisma.$executeRawUnsafe(`DELETE FROM tally_numbering_standin`);
    if (numberedBy) for (const k of KEYS) await prisma.$executeRawUnsafe(`INSERT INTO tally_numbering_standin VALUES ('CTL', $1, 'Voucher', $2, NULL, NULL)`, k, numberedBy);
  };
  let keys = 0;
  const key = () => `tn-${++keys}`;
  const collect = async (amount: number): Promise<any> =>
    ((await receivables.recordCollection(BILLING, BOOK, { customerId: CUSTOMER, allocation: 'OLDEST_FIRST', components: [{ mode: 'UPI', amount, reference: `UTR${++keys}` }] } as any)) as any).receipt;
  const raiseNote = async (amount: number): Promise<any> => notes.raise(BILLING, BOOK, { kind: 'ON_ACCOUNT', customerId: CUSTOMER, reason: 'SCHEME', sourceRequestId: key(), amount } as any);
  const toMd = async (amount: number): Promise<any> => office.cashToMd(BOOK, BILLING, { sourceRequestId: key(), amount } as any);
  const contra = async (amount: number): Promise<any> => office.recordContra(BOOK, BILLING, { sourceRequestId: key(), type: 'DEPOSIT', toBankId: tid('bank'), amount } as any);
  const petty = async (amount: number): Promise<any> => office.raisePetty(BOOK, BILLING, { sourceRequestId: key(), headId: tid('head'), paidTo: 'Tea stall', amount } as any);
  const audits = (action: string, refKey: string, id: string) => prisma.customerAuditLog.count({ where: { action, refs: { path: [refKey], equals: id } } });
  const auditOf = (action: string, refKey: string, id: string) => prisma.customerAuditLog.findFirstOrThrow({ where: { action, refs: { path: [refKey], equals: id } }, orderBy: { createdAt: 'desc' } });
  const view = async (name: string, id: string) => (await prisma.$queryRawUnsafe<any[]>(`SELECT tally_number FROM ${name} WHERE doc_id = $1::uuid`, id))[0];
  const sequences = () => prisma.documentSequence.count({ where: { key: { in: KEYS.map((k) => `${k}:${BOOK}:${FY}`) } } });
  const bookRefs = (where: object) => prisma.officeCashEntry.findMany({ where: { companyId: BOOK, ...where }, select: { ref: true }, orderBy: { seq: 'asc' } }).then((rows) => rows.map((r) => r.ref));
  let events = 0;
  const numbered = (kind: string, docId: string, number: string, over: Partial<TallyNumberedEvent> = {}): TallyNumberedEvent => ({
    eventId: tid(`event-${(events += 1)}`), companyId: BOOK, kind, docId, number, docNo: null, voucherType: 'Voucher', jobId: tid(`job-${events}`), ...over,
  });
  /** As the consumer takes it off tally-sync-events: header eventType, JSON value. */
  const deliver = (event: Record<string, unknown>) =>
    consumer.handle({ topic: 'tally-sync-events', partition: 0, message: { value: Buffer.from(JSON.stringify(event)), headers: { eventType: Buffer.from('choice.tally.voucher_numbered') } } } as any);
  const statusOf = async (run: Promise<unknown>) => {
    try {
      await run;
      return 'resolved';
    } catch (err: any) {
      return `${err.getStatus?.()} ${err.getResponse?.()?.error}`;
    }
  };
  /** The five documents, each with how to read its number, its audit ref, its view and its print. */
  const KINDS = {
    RECEIPT: { make: () => collect(10), no: async (id: string) => (await prisma.receipt.findUniqueOrThrow({ where: { id } })).receiptNo, ref: 'receiptId', view: 'v_tally_receipts', print: (id: string) => docs.receiptPdf(BOOK, id) },
    CREDIT_NOTE: { make: () => raiseNote(10), no: async (id: string) => (await prisma.creditNote.findUniqueOrThrow({ where: { id } })).cnNo, ref: 'creditNoteId', view: 'v_tally_credit_notes', print: null },
    CASH_TO_MD: { make: () => toMd(10), no: async (id: string) => (await prisma.mdCashVoucher.findUniqueOrThrow({ where: { id } })).voucherNo, ref: 'voucherId', view: 'v_tally_md_vouchers', print: (id: string) => docs.voucherPdf(BOOK, 'cash-to-md', id) },
    CONTRA: { make: () => contra(10), no: async (id: string) => (await prisma.contraVoucher.findUniqueOrThrow({ where: { id } })).voucherNo, ref: 'voucherId', view: 'v_tally_contra_vouchers', print: (id: string) => docs.voucherPdf(BOOK, 'contra', id) },
    PETTY_CASH: { make: () => petty(10), no: async (id: string) => (await prisma.pettyVoucher.findUniqueOrThrow({ where: { id } })).voucherNo, ref: 'voucherId', view: 'v_tally_petty_vouchers', print: (id: string) => docs.voucherPdf(BOOK, 'petty', id) },
  } as const;
  type Kind = keyof typeof KINDS;
  const ALL = Object.keys(KINDS) as Kind[];

  const wipe = async () => {
    await prisma.customerAuditLog.deleteMany({ where: { companyId: { in: [BOOK, OTHER] } } });
    await prisma.outboxEvent.deleteMany({});
    await prisma.creditNoteRequestedAllocation.deleteMany({ where: { creditNote: { customerId: CUSTOMER } } });
    await prisma.creditNoteAllocation.deleteMany({ where: { creditNote: { customerId: CUSTOMER } } });
    await prisma.officeCashEntry.deleteMany({ where: { companyId: BOOK } });
    await prisma.creditNote.deleteMany({ where: { customerId: CUSTOMER } });
    await prisma.billAllocation.deleteMany({ where: { receipt: { customerId: CUSTOMER } } });
    await prisma.paymentComponent.deleteMany({ where: { receipt: { customerId: CUSTOMER } } });
    await prisma.receipt.deleteMany({ where: { customerId: CUSTOMER } });
    await prisma.customerBill.deleteMany({ where: { customerId: CUSTOMER } });
    await prisma.mdCashVoucher.deleteMany({ where: { companyId: BOOK } });
    await prisma.contraVoucher.deleteMany({ where: { companyId: BOOK } });
    await prisma.pettyVoucher.deleteMany({ where: { companyId: BOOK } });
    await prisma.officeCashBook.deleteMany({ where: { companyId: BOOK } });
    await prisma.bankAccount.deleteMany({ where: { id: tid('bank') } });
    await prisma.expenseHead.deleteMany({ where: { id: tid('head') } });
    await prisma.customer.deleteMany({ where: { id: CUSTOMER } });
    await prisma.documentSequence.deleteMany({ where: { key: { contains: `:${BOOK}:` } } });
  };

  try {
    await wipe();
    await prisma.$executeRawUnsafe(`DROP VIEW IF EXISTS v_tally_numbering`);
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS tally_numbering_standin`);
    await prisma.$executeRawUnsafe(
      `CREATE TABLE tally_numbering_standin (company_id text NOT NULL, series_key text NOT NULL, voucher_type text, numbered_by text, last_number text, last_number_date date, PRIMARY KEY (company_id, series_key))`,
    );
    await prisma.$executeRawUnsafe(`CREATE VIEW v_tally_numbering AS SELECT company_id, series_key, voucher_type, numbered_by, last_number, last_number_date FROM tally_numbering_standin`);
    await prisma.customer.create({
      data: {
        id: CUSTOMER, companyId: BOOK, code: 'TN-1', name: 'Numbers Test Stores', customerType: 'HORECA' as any, address: 'A', area: 'B', pincode: '695001',
        distanceKm: 1, phone: '9000000000', stateCode: '32', creditLimit: 50000, currentOutstanding: 10000, creditDays: 30,
      } as any,
    });
    await prisma.customerBill.create({ data: { companyId: BOOK, customerId: CUSTOMER, ref: 'TN-BILL-1', billDate: today, dueDate: today, amount: 10000, pending: 10000 } as any });
    await prisma.bankAccount.create({ data: { id: tid('bank'), companyId: BOOK, name: 'Test Bank' } as any });
    await prisma.expenseHead.create({ data: { id: tid('head'), companyId: BOOK, name: 'Tea' } as any });
    await prisma.$transaction((tx) => book.receive(tx, { companyId: BOOK, kind: 'OPENING', ref: 'OPENING', amount: 5000, narration: 'Numbers test', actorId: BILLING.id }));

    await check('the reader: TALLY and ERP as v_tally_numbering says; no row, an unknown value, another company, no URL or no database is UNKNOWN', async () => {
      await setSeries(null);
      await prisma.$executeRawUnsafe(`INSERT INTO tally_numbering_standin VALUES ('CTL', 'RCT', 'Receipt', 'TALLY', NULL, NULL), ('CTL', 'CN', 'Credit Note', 'ERP', NULL, NULL), ('CTL', 'CMD', 'Payment', 'SOMETIMES', NULL, NULL)`);
      assert.deepStrictEqual(await Promise.all(['RCT', 'CN', 'CMD', 'PCV'].map((k) => reader.numberedBy(BOOK, k))), ['TALLY', 'ERP', 'UNKNOWN', 'UNKNOWN']);
      assert.strictEqual(await reader.numberedBy(OTHER, 'RCT'), 'UNKNOWN');
      const none = new TallyNumberingReaderService({ get: (_k: string, d?: string) => d } as any);
      assert.strictEqual(await none.numberedBy(BOOK, 'RCT'), 'UNKNOWN');
      const down = new TallyNumberingReaderService({ get: (k: string, d?: string) => (k === 'TALLY_READ_DATABASE_URL' ? 'postgresql://reader:x@127.0.0.1:1/throwaway_test' : d) } as any);
      try {
        assert.strictEqual(await down.numberedBy(BOOK, 'RCT'), 'UNKNOWN');
      } finally {
        await down.onModuleDestroy();
      }
    });

    const pending: Record<string, string> = {};
    for (const [label, series] of [['numbered by Tally', 'TALLY'], ['not known (no row)', null]] as const) {
      await check(`RCT, CN, CMD, CTR and PCV ${label}: saved unnumbered with the issued state, no sequence touched, the trail and the views read well, no print (409 NUMBER_PENDING)`, async () => {
        await setSeries(series);
        const now: Record<string, string> = {};
        for (const kind of ALL) {
          const made = await KINDS[kind].make();
          now[kind] = made.id;
          if (series === 'TALLY') pending[kind] = made.id;
          assert.strictEqual(await KINDS[kind].no(made.id), null, kind);
          assert.deepStrictEqual(await view(KINDS[kind].view, made.id), { tally_number: null }, kind);
          if (KINDS[kind].print) assert.strictEqual(await statusOf(KINDS[kind].print!(made.id)), '409 NUMBER_PENDING', kind);
        }
        assert.strictEqual(await sequences(), 0, 'no number was made and lost');
        const note = await prisma.creditNote.findUniqueOrThrow({ where: { id: now.CREDIT_NOTE } });
        assert.deepStrictEqual([note.status, !!note.issuedAt], ['ISSUED', true]);
        const receipt = await prisma.receipt.findUniqueOrThrow({ where: { id: now.RECEIPT } });
        assert.ok(receipt.invoicedAt instanceof Date);
        assert.ok((await auditOf('COLLECTION', 'receiptId', now.RECEIPT)).detail.startsWith(`Receipt ${PENDING}: ₹10.00 from Numbers Test Stores against TN-BILL-1`));
        assert.ok((await auditOf('CREDIT_NOTE_ISSUED', 'creditNoteId', now.CREDIT_NOTE)).detail.startsWith(`Credit note ${PENDING} (`));
        assert.ok((await auditOf('CASH_TO_MD', 'voucherId', now.CASH_TO_MD)).detail.startsWith(`Voucher ${PENDING}: ₹10.00 to the MD`));
        assert.deepStrictEqual(await bookRefs({ voucherId: now.CASH_TO_MD }), [null], 'the book line waits for the number too');
      });
    }

    const erp: Record<string, { id: string; no: string }> = {};
    await check("RCT, CN, CMD, CTR and PCV the ERP's (a Manual or None voucher type): minted at save as before, tally_number is the number", async () => {
      await setSeries('ERP');
      const shapes: Record<Kind, RegExp> = {
        RECEIPT: /^RCT-\d{5}\/\d{2}-\d{2}$/, CREDIT_NOTE: /^CTL\/CN-\d+\/\d{2}-\d{2}$/, CASH_TO_MD: /^CMD-\d{5}\/\d{2}-\d{2}$/, CONTRA: /^CTR-\d{5}\/\d{2}-\d{2}$/, PETTY_CASH: /^PCV-\d{5}\/\d{2}-\d{2}$/,
      };
      for (const kind of ALL) {
        const made = await KINDS[kind].make();
        const no = await KINDS[kind].no(made.id);
        assert.match(String(no), shapes[kind], kind);
        erp[kind] = { id: made.id, no: no! };
        assert.deepStrictEqual(await view(KINDS[kind].view, made.id), { tally_number: no }, kind);
      }
      assert.strictEqual(await sequences(), KEYS.length);
    });

    await check('step 4-4: a receipt and office cash vouchers brought in with no number in Tally are kept without one (the series untouched), origin TALLY, the trail without "null"; made in the app, CHOICE_ERP; the API shows origin; a credit note brought in is TALLY and credit_note_issued still says fromTally', async () => {
      // On ERP series (a Manual type): before 4-4 the bring-in minted the book's next RCT, CMD, PCV and CTR here
      await setSeries('ERP');
      const seq = async () => (await prisma.documentSequence.findMany({ where: { key: { in: KEYS.map((k) => `${k}:${BOOK}:${FY}`) } }, orderBy: { key: 'asc' } })).map((s) => [s.key, s.lastValue, s.highestIssued]);
      const before = await seq();
      const origin = (masterId: number, voucherNo: string | null = null) => ({ masterId, voucherNo, voucherDate: businessToday() });
      const eventOf = async (field: string, id: string, type: string) =>
        (await prisma.outboxEvent.findMany({ where: { value: { path: [field], equals: id } } })).map((e) => e.value as any).find((v) => v.eventType === type);
      const tallyReceipts = new TallyReceiptService(prisma as any, ledger, book);
      const receiptBody: any = { dryRun: false, sourceRequestId: 'tally-bring-in:tn-44:receipt', tallyOrigin: origin(4401), customerId: CUSTOMER, allocations: [{ billRef: 'TN-BILL-1', amount: 7 }], tenders: [{ mode: 'CASH', amount: 7 }] };
      const r: any = await tallyReceipts.bringIn(BILLING, BOOK, receiptBody);
      assert.strictEqual(r.docNo, null);
      const row = await prisma.receipt.findUniqueOrThrow({ where: { id: r.docId } });
      assert.deepStrictEqual([row.receiptNo, row.origin, row.tallyMasterId, row.tallyVoucherNo, row.tallyBroughtInBy], [null, 'TALLY', 4401, null, BILLING.id]);
      const receiptLine = await auditOf('COLLECTION', 'receiptId', r.docId);
      assert.ok(receiptLine.detail.startsWith('Receipt (no number in Tally): ₹7.00 from Numbers Test Stores against TN-BILL-1 ₹7.00, brought in from a Tally voucher with no number (master id 4401, '), receiptLine.detail);
      assert.ok(receiptLine.detail.includes('(Tally gave it no number: kept without one)') && !receiptLine.detail.includes('null'), receiptLine.detail);
      assert.deepStrictEqual(await bookRefs({ voucherId: r.docId }), [null], 'its office cash line carries no number either');
      const minted = await eventOf('receiptId', r.docId, 'choice.customer.receipt_minted');
      assert.deepStrictEqual([minted.receiptNo, minted.fromTally, minted.tallyMasterId], [null, true, 4401]);
      // A repeat answers the same receipt, still without a number
      assert.deepStrictEqual(await tallyReceipts.bringIn(BILLING, BOOK, receiptBody), { docId: r.docId, docNo: null });
      // Not printed without a number (409 NUMBER_PENDING as before), in words that do not wait for a number that never comes
      const printRefusal: any = await docs.receiptPdf(BOOK, r.docId).then(() => null, (e) => e);
      assert.deepStrictEqual([printRefusal?.getStatus(), printRefusal?.getResponse().error], [409, 'NUMBER_PENDING']);
      assert.strictEqual(printRefusal.getResponse().message, 'This receipt was brought in from Tally, where it has no number: it is not printed without one');

      const md: any = await office.bringInMd(BOOK, BILLING, { dryRun: false, sourceRequestId: 'tally-bring-in:tn-44:md', tallyOrigin: origin(4402), amount: 3 } as any);
      const paid: any = await office.bringInPetty(BOOK, BILLING, { dryRun: false, sourceRequestId: 'tally-bring-in:tn-44:petty', tallyOrigin: origin(4403), headId: tid('head'), amount: 2 } as any);
      const deposit: any = await office.bringInContra(BOOK, BILLING, { dryRun: false, sourceRequestId: 'tally-bring-in:tn-44:contra', tallyOrigin: origin(4404), type: 'DEPOSIT', toBankId: tid('bank'), amount: 1 } as any);
      assert.deepStrictEqual([md.docNo, paid.docNo, deposit.docNo], [null, null, null]);
      const mdRow = await prisma.mdCashVoucher.findUniqueOrThrow({ where: { id: md.docId } });
      const pettyRow = await prisma.pettyVoucher.findUniqueOrThrow({ where: { id: paid.docId } });
      const contraRow = await prisma.contraVoucher.findUniqueOrThrow({ where: { id: deposit.docId } });
      assert.deepStrictEqual([mdRow, pettyRow, contraRow].map((v) => [v.voucherNo, v.origin, v.tallyMasterId]), [[null, 'TALLY', 4402], [null, 'TALLY', 4403], [null, 'TALLY', 4404]]);
      for (const [action, id, start] of [
        ['CASH_TO_MD', md.docId, 'Voucher (no number in Tally): ₹3.00 to the MD (Payment: MD, from OFFICE), brought in from a Tally voucher with no number (master id 4402, '],
        ['PETTY_PAID', paid.docId, 'Voucher (no number in Tally): ₹2.00 to Entered in Tally (Tea), brought in from a Tally voucher with no number (master id 4403, '],
        ['CONTRA', deposit.docId, 'Voucher (no number in Tally): ₹1.00 office cash → Test Bank, brought in from a Tally voucher with no number (master id 4404, '],
      ] as const) {
        const line = await auditOf(action, 'voucherId', id);
        assert.ok(line.detail.startsWith(start) && line.detail.includes('(Tally gave it no number: kept without one)') && !line.detail.includes('null'), line.detail);
      }
      assert.deepStrictEqual(await office.bringInMd(BOOK, BILLING, { dryRun: false, sourceRequestId: 'tally-bring-in:tn-44:md', tallyOrigin: origin(4402), amount: 3 } as any), { docId: md.docId, docNo: null });

      // A credit note from Tally always has Tally's number (the route requires cnNo): TALLY, and its event still says fromTally
      const cn: any = await notes.bringInFromTally(BILLING, BOOK, { dryRun: false, sourceRequestId: 'tally-bring-in:tn-44:credit-note', tallyOrigin: origin(4405, 'TCN-44'), customerId: CUSTOMER, cnNo: 'TCN-44', invoiceNo: null, lines: [], tallyTotal: 4 } as any);
      assert.strictEqual(cn.docNo, 'TCN-44');
      assert.strictEqual((await prisma.creditNote.findUniqueOrThrow({ where: { id: cn.docId } })).origin, 'TALLY');
      const issued = await eventOf('creditNoteId', cn.docId, 'choice.customer.credit_note_issued');
      assert.deepStrictEqual([issued.fromTally, issued.tallyMasterId, issued.cnNo], [true, 4405, 'TCN-44']);
      // No series moved: nothing was minted for them (TCN-44 is not on the CN series either)
      assert.deepStrictEqual(await seq(), before);

      // The API shows origin (detail and list), fromTally worked out from it; made in the app it is CHOICE_ERP
      const receiptView: any = await receivables.getReceipt(BOOK, r.docId);
      assert.deepStrictEqual([receiptView.origin, receiptView.fromTally, receiptView.receiptNo], ['TALLY', true, null]);
      assert.deepStrictEqual([((await receivables.getReceipt(BOOK, erp.RECEIPT.id)) as any).origin, ((await receivables.getReceipt(BOOK, erp.RECEIPT.id)) as any).fromTally], ['CHOICE_ERP', false]);
      const originsOf = (items: any[]) => new Map(items.map((i: any) => [i.id, i.origin]));
      const receipts = originsOf(((await receivables.listReceipts(BOOK, Object.assign(new ListReceiptsQueryDto(), { limit: 100 }))) as any).items);
      assert.deepStrictEqual([receipts.get(r.docId), receipts.get(erp.RECEIPT.id)], ['TALLY', 'CHOICE_ERP']);
      const noteView: any = await notes.get(BOOK, cn.docId);
      assert.deepStrictEqual([noteView.origin, noteView.fromTally], ['TALLY', true]);
      assert.deepStrictEqual([((await notes.get(BOOK, erp.CREDIT_NOTE.id)) as any).origin, ((await notes.get(BOOK, erp.CREDIT_NOTE.id)) as any).fromTally], ['CHOICE_ERP', false]);
      const listedNotes = originsOf(((await notes.list(BOOK, Object.assign(new ListCreditNotesQueryDto(), { limit: 100 }))) as any).items);
      assert.deepStrictEqual([listedNotes.get(cn.docId), listedNotes.get(erp.CREDIT_NOTE.id)], ['TALLY', 'CHOICE_ERP']);
      // The overview's latest vouchers of each kind (the per-kind lists GET /office-cash/petty, /cash-to-md and /contra were removed
      // in 0.2.0 step 5-13)
      const overview: any = await office.overview(BOOK);
      const [mds, pettys, contras] = [overview.mdVouchers, overview.petty, overview.contras];
      assert.deepStrictEqual([originsOf(mds).get(md.docId), originsOf(mds).get(erp.CASH_TO_MD.id)], ['TALLY', 'CHOICE_ERP']);
      assert.deepStrictEqual([originsOf(pettys).get(paid.docId), originsOf(pettys).get(erp.PETTY_CASH.id)], ['TALLY', 'CHOICE_ERP']);
      assert.deepStrictEqual([originsOf(contras).get(deposit.docId), originsOf(contras).get(erp.CONTRA.id)], ['TALLY', 'CHOICE_ERP']);
      assert.deepStrictEqual([mds.find((v: any) => v.id === md.docId).fromTally, mds.find((v: any) => v.id === erp.CASH_TO_MD.id).fromTally], [true, false]);
      const customers = new CustomersService(prisma as any, standing, orders, {} as any);
      assert.strictEqual(((await customers.getCustomer(BOOK, CUSTOMER)) as any).origin, 'CHOICE_ERP');
      assert.strictEqual((await prisma.customer.findUniqueOrThrow({ where: { id: CUSTOMER } })).origin, 'CHOICE_ERP');
    });

    await check('voucher.numbered of each kind, off the topic: the number, the event id, one audit line, tally_number, the book line named; the same event again changes nothing', async () => {
      for (const kind of ALL) {
        const id = pending[kind];
        const event = numbered(kind, id, `  T-${kind}-1  `);
        await deliver(event as any);
        assert.strictEqual(await KINDS[kind].no(id), `T-${kind}-1`, kind);
        assert.deepStrictEqual(await view(KINDS[kind].view, id), { tally_number: `T-${kind}-1` }, kind);
        assert.strictEqual(await audits('TALLY_NUMBER_APPLIED', KINDS[kind].ref, id), 1, kind);
        const line = await auditOf('TALLY_NUMBER_APPLIED', KINDS[kind].ref, id);
        assert.strictEqual(line.actorId, SYSTEM);
        assert.ok(line.detail.startsWith(`T-${kind}-1: `) && line.detail.includes(`event ${event.eventId}`), line.detail);
        assert.strictEqual(await tallyNumbers.applyNumbered(event), 'REPEAT', kind);
        assert.strictEqual(await audits('TALLY_NUMBER_APPLIED', KINDS[kind].ref, id), 1, kind);
      }
      const md = await prisma.mdCashVoucher.findUniqueOrThrow({ where: { id: pending.CASH_TO_MD } });
      assert.ok(md.tallyNumberedEventId && md.tallyNumberedAt);
      assert.deepStrictEqual(await bookRefs({ voucherId: pending.CASH_TO_MD }), ['T-CASH_TO_MD-1']);
      assert.ok((await auditOf('TALLY_NUMBER_APPLIED', 'voucherId', pending.CASH_TO_MD)).detail.startsWith('T-CASH_TO_MD-1: cash to the MD voucher numbered by Tally; named so on 1 office cash line (voucher type Voucher; '));
      // The receipt's text reads with its number now
      const reversed: any = await reversal.reverse(person(tid('usr-sup'), ['*']), BOOK, pending.RECEIPT, { reason: 'Entered twice' });
      assert.strictEqual(reversed.receiptNo, 'T-RECEIPT-1');
      assert.ok((await auditOf('RECEIPT_REVERSED', 'receiptId', pending.RECEIPT)).detail.includes('T-RECEIPT-1'));
    });

    await check(`voucher.numbered by ${WORKERS} workers at once: numbered once, one audit line; another number later: ours kept, one TALLY_NUMBER_MISMATCH for ${WORKERS} copies`, async () => {
      await setSeries('TALLY');
      const made = await toMd(5);
      const event = numbered('CASH_TO_MD', made.id, 'T-MD-8');
      const outcomes = await Promise.all(workers.map((w) => w.applyNumbered(event)));
      assert.strictEqual(outcomes.filter((o) => o === 'APPLIED').length, 1, outcomes.join(','));
      assert.ok(outcomes.every((o) => o === 'APPLIED' || o === 'REPEAT'), outcomes.join(','));
      assert.strictEqual(await KINDS.CASH_TO_MD.no(made.id), 'T-MD-8');
      assert.strictEqual(await audits('TALLY_NUMBER_APPLIED', 'voucherId', made.id), 1);
      const other = numbered('CASH_TO_MD', made.id, 'T-MD-9');
      const mismatch = await Promise.all(workers.map((w) => w.applyNumbered(other)));
      assert.ok(mismatch.every((o) => o === 'MISMATCH'), mismatch.join(','));
      const row = await prisma.mdCashVoucher.findUniqueOrThrow({ where: { id: made.id } });
      assert.deepStrictEqual([row.voucherNo, row.tallyNumberedEventId], ['T-MD-8', other.eventId]);
      assert.strictEqual(await audits('TALLY_NUMBER_MISMATCH', 'voucherId', made.id), 1);
      assert.ok((await auditOf('TALLY_NUMBER_MISMATCH', 'voucherId', made.id)).detail.startsWith('T-MD-8: Tally numbered this voucher T-MD-9. The cash to the MD voucher keeps T-MD-8'));
      // The ERP's own number read back the same: the event recorded, no audit line
      const same = numbered('RECEIPT', erp.RECEIPT.id, erp.RECEIPT.no, { docNo: erp.RECEIPT.no });
      assert.strictEqual(await tallyNumbers.applyNumbered(same), 'REPEAT');
      const r = await prisma.receipt.findUniqueOrThrow({ where: { id: erp.RECEIPT.id } });
      assert.deepStrictEqual([r.receiptNo, r.tallyNumberedEventId, !!r.tallyNumberedAt], [erp.RECEIPT.no, same.eventId, true]);
      assert.strictEqual(await prisma.customerAuditLog.count({ where: { actorId: SYSTEM, refs: { path: ['receiptId'], equals: erp.RECEIPT.id } } }), 0);
    });

    await check('a number another document of the book holds: 409 TALLY_NUMBER_CLASH, nothing changes; no document is 503; not ours is IGNORED; the consumer skips a bad message', async () => {
      await setSeries('TALLY');
      const r = await collect(5);
      assert.strictEqual(await statusOf(tallyNumbers.applyNumbered(numbered('RECEIPT', r.id, erp.RECEIPT.no))), '409 TALLY_NUMBER_CLASH');
      const n = await raiseNote(5);
      assert.strictEqual(await statusOf(tallyNumbers.applyNumbered(numbered('CREDIT_NOTE', n.id, erp.CREDIT_NOTE.no))), '409 TALLY_NUMBER_CLASH');
      assert.deepStrictEqual([await KINDS.RECEIPT.no(r.id), await KINDS.CREDIT_NOTE.no(n.id)], [null, null]);
      for (const kind of ALL) assert.strictEqual(await statusOf(tallyNumbers.applyNumbered(numbered(kind, tid(`no-such-${kind}`), 'X-404'))), '503 NUMBERED_DOCUMENT_NOT_FOUND', kind);
      assert.strictEqual(await statusOf(tallyNumbers.applyNumbered(numbered('RECEIPT', r.id, 'X-FS', { companyId: OTHER }))), '503 NUMBERED_DOCUMENT_NOT_FOUND');
      for (const event of [
        numbered('PURCHASE', r.id, 'X-1'),
        numbered('RECEIPT', r.id, 'X-1', { companyId: 'XX' }),
        numbered('RECEIPT', 'not-a-uuid', 'X-1'),
        numbered('RECEIPT', r.id, '   '),
        numbered('RECEIPT', r.id, 'X-1', { eventId: '' }),
      ]) {
        assert.strictEqual(await tallyNumbers.applyNumbered(event), 'IGNORED');
      }
      await deliver({ eventId: tid('bad'), companyId: BOOK, kind: 'RECEIPT', docId: r.id });
      await consumer.handle({ topic: 'tally-sync-events', partition: 0, message: { value: Buffer.from('not json'), headers: { eventType: Buffer.from('choice.tally.voucher_numbered') } } } as any);
      assert.strictEqual(await KINDS.RECEIPT.no(r.id), null);
    });

    await check('deleted in Tally: each kind is marked and gives its number to the next document; sent again it takes the new number; cancelled there and back; the receipts and notes lists filter them', async () => {
      const standing = (kind: string, docId: string, value: string) =>
        consumer.handle({ topic: 'tally-sync-events', partition: 0, message: { value: Buffer.from(JSON.stringify({ eventId: tid('st'), eventType: 'choice.tally.voucher_standing', companyId: BOOK, kind, docId, standing: value })), headers: {} } } as any);
      for (const [kind, k] of Object.entries(KINDS)) {
        const [a, b] = [(await k.make()).id, (await k.make()).id];
        const no = `GONE-${kind}`;
        const gone = async (id: string) => ((await prisma.$queryRawUnsafe<any[]>(`SELECT "tallyGone" AS g FROM ${{ RECEIPT: 'receipts', CREDIT_NOTE: 'credit_notes', CASH_TO_MD: 'md_cash_vouchers', CONTRA: 'contra_vouchers', PETTY_CASH: 'petty_vouchers' }[kind]} WHERE id = $1::uuid`, id))[0]).g;
        await deliver({ ...numbered(kind, a, no), eventType: 'choice.tally.voucher_numbered' });
        await deliver({ ...numbered(kind, b, no, { removedDocIds: [a] }), eventType: 'choice.tally.voucher_numbered' });
        assert.deepStrictEqual([await k.no(a), await gone(a), await k.no(b), await gone(b)], [no, 'REMOVED', no, null], kind);
        if (kind === 'RECEIPT') assert.deepStrictEqual((await receivables.listReceipts(BOOK, { tally: 'REMOVED', limit: 10, skip: 0 } as any)).items.map((r: any) => r.id), [a]);
        if (kind === 'CREDIT_NOTE') assert.deepStrictEqual((await notes.list(BOOK, { tally: 'REMOVED', limit: 10, skip: 0 } as any)).items.map((r: any) => r.id), [a]);
        await deliver({ ...numbered(kind, a, `${no}-2`, { previousNumber: no }), eventType: 'choice.tally.voucher_numbered' });
        assert.deepStrictEqual([await k.no(a), await gone(a)], [`${no}-2`, null], `${kind} sent again`);
        await standing(kind, b, 'CANCELLED');
        assert.strictEqual(await gone(b), 'CANCELLED');
        await standing(kind, b, 'IN_TALLY');
        assert.strictEqual(await gone(b), null);
      }
    });

    await check("CN_REFUND: Tally's number of a note's cash refund on refundTallyNo and v_tally_refunds, one audit line; the same event or another number later keeps the first", async () => {
      const note = await prisma.creditNote.create({
        data: {
          companyId: BOOK, cnNo: null, kind: 'GOODS_RETURN', status: 'ISSUED', customerId: CUSTOMER, reason: 'SCHEME' as any, isInterState: false, subtotal: 20, cgstAmount: 0, sgstAmount: 0, igstAmount: 0,
          total: 20, refundCash: true, cashRefunded: 20, approvalReasons: [], sourceRequestId: key(), createdBy: BILLING.id, issuedAt: new Date(), fy: financialYearOf(new Date()),
        } as any,
      });
      assert.deepStrictEqual(await view('v_tally_refunds', note.id), { tally_number: null });
      const event = numbered('CN_REFUND', note.id, 'PAY-T-1');
      await deliver(event as any);
      const row = await prisma.creditNote.findUniqueOrThrow({ where: { id: note.id } });
      assert.deepStrictEqual([row.refundTallyNo, row.refundNumberedEventId, row.cnNo], ['PAY-T-1', event.eventId, null]);
      assert.deepStrictEqual(await view('v_tally_refunds', note.id), { tally_number: 'PAY-T-1' });
      assert.strictEqual(await audits('TALLY_NUMBER_APPLIED', 'creditNoteId', note.id), 1);
      assert.ok((await auditOf('TALLY_NUMBER_APPLIED', 'creditNoteId', note.id)).detail.startsWith(`PAY-T-1: the cash refund of Credit note ${PENDING} numbered by Tally`));
      assert.strictEqual(await tallyNumbers.applyNumbered(event), 'REPEAT');
      assert.strictEqual(await tallyNumbers.applyNumbered(numbered('CN_REFUND', note.id, 'PAY-T-2')), 'MISMATCH');
      assert.strictEqual((await prisma.creditNote.findUniqueOrThrow({ where: { id: note.id } })).refundTallyNo, 'PAY-T-1');
      assert.strictEqual(await audits('TALLY_NUMBER_APPLIED', 'creditNoteId', note.id), 1);
      // The refund voucher of a note still unnumbered is not printed
      assert.strictEqual(await statusOf(docs.voucherPdf(BOOK, 'refund', note.id)), '409 NUMBER_PENDING');
      // A note that refunds no cash is not ours to number
      assert.strictEqual(await tallyNumbers.applyNumbered(numbered('CN_REFUND', erp.CREDIT_NOTE.id, 'PAY-T-3')), 'IGNORED');
    });

    await check("SALES: the bill's ref, its allocations' refs and the notes' invoiceNo filled where empty, once; no bill is IGNORED; charged_to_account takes the order's number and never overwrites a bill's ref", async () => {
      const order = tid('order-1');
      const bill = await prisma.customerBill.create({ data: { companyId: BOOK, customerId: CUSTOMER, ref: null, orderId: order, billDate: today, dueDate: today, amount: 100, pending: 100 } as any });
      const receipt = await prisma.receipt.create({ data: { companyId: BOOK, receiptNo: null, customerId: CUSTOMER, context: 'COLLECTION', total: 10, cashAmount: 0, createdBy: BILLING.id, fy: financialYearOf(new Date()) } as any });
      await prisma.billAllocation.create({ data: { receiptId: receipt.id, billId: bill.id, ref: null, amount: 10 } });
      const note = await prisma.creditNote.create({
        data: {
          companyId: BOOK, cnNo: 'CTL/CN-SALE-1', kind: 'PRICE_CORRECTION', status: 'ISSUED', customerId: CUSTOMER, orderId: order, invoiceNo: null, invoiceDate: today, reason: 'SCHEME' as any, isInterState: false,
          subtotal: 5, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, total: 5, approvalReasons: [], sourceRequestId: key(), createdBy: BILLING.id, issuedAt: new Date(), fy: financialYearOf(new Date()),
        } as any,
      });
      await prisma.creditNoteAllocation.create({ data: { creditNoteId: note.id, billId: bill.id, ref: null, amount: 5, source: 'ISSUE', createdBy: BILLING.id } as any });
      await prisma.creditNoteRequestedAllocation.create({ data: { creditNoteId: note.id, billId: bill.id, ref: null, amount: 1, requestId: key(), createdBy: BILLING.id } as any });
      const event = numbered('SALES', order, 'CW-777/26-27');
      await deliver(event as any);
      assert.strictEqual((await prisma.customerBill.findUniqueOrThrow({ where: { id: bill.id } })).ref, 'CW-777/26-27');
      assert.deepStrictEqual((await prisma.billAllocation.findMany({ where: { billId: bill.id } })).map((a) => a.ref), ['CW-777/26-27']);
      assert.deepStrictEqual((await prisma.creditNoteAllocation.findMany({ where: { billId: bill.id } })).map((a) => a.ref), ['CW-777/26-27']);
      assert.deepStrictEqual((await prisma.creditNoteRequestedAllocation.findMany({ where: { billId: bill.id } })).map((a) => a.ref), ['CW-777/26-27']);
      assert.strictEqual((await prisma.creditNote.findUniqueOrThrow({ where: { id: note.id } })).invoiceNo, 'CW-777/26-27');
      // Again, or another number later: nothing changes (no event id: by state), and no audit line for copies
      assert.strictEqual(await tallyNumbers.applyNumbered(event), 'REPEAT');
      assert.strictEqual(await tallyNumbers.applyNumbered(numbered('SALES', order, 'CW-OTHER')), 'REPEAT');
      assert.strictEqual((await prisma.customerBill.findUniqueOrThrow({ where: { id: bill.id } })).ref, 'CW-777/26-27');
      assert.strictEqual(await prisma.customerAuditLog.count({ where: { actorId: SYSTEM, refs: { path: ['kind'], equals: 'SALES' } } }), 0);
      // charged_to_account for a sale that already has its bill: the bill (and its number) stays as it is
      await receivables.handleChargedToAccount({ orderId: order, companyId: BOOK, customerId: CUSTOMER, invoiceNo: 'CW-LATE', amount: 100, billedAt: new Date().toISOString(), dueDate: businessToday() } as any);
      assert.strictEqual((await prisma.customerBill.findUniqueOrThrow({ where: { id: bill.id } })).ref, 'CW-777/26-27');
      // A sale with no bill here and no note naming it: IGNORED
      assert.strictEqual(await tallyNumbers.applyNumbered(numbered('SALES', tid('order-unknown'), 'CW-1')), 'IGNORED');
      // charged_to_account after Tally numbered the sale, its event with no number: the bill takes the order's number
      const late = tid('order-2');
      orderNumbers.set(late, 'CW-778/26-27');
      await receivables.handleChargedToAccount({ orderId: late, companyId: BOOK, customerId: CUSTOMER, invoiceNo: null, amount: 50, billedAt: new Date().toISOString(), dueDate: businessToday() } as any);
      assert.strictEqual((await prisma.customerBill.findUniqueOrThrow({ where: { orderId: late } })).ref, 'CW-778/26-27');
      // ... and before it, unnumbered: the bill waits with no number and SALES fills it
      const early = tid('order-3');
      orderNumbers.set(early, null);
      await receivables.handleChargedToAccount({ orderId: early, companyId: BOOK, customerId: CUSTOMER, invoiceNo: null, amount: 50, billedAt: new Date().toISOString(), dueDate: businessToday() } as any);
      assert.strictEqual((await prisma.customerBill.findUniqueOrThrow({ where: { orderId: early } })).ref, null);
      assert.strictEqual(await tallyNumbers.applyNumbered(numbered('SALES', early, 'CW-779/26-27')), 'APPLIED');
      assert.strictEqual((await prisma.customerBill.findUniqueOrThrow({ where: { orderId: early } })).ref, 'CW-779/26-27');
    });

    await check('0.2.0 step 5-2: one number per book, series and financial year: RCT, CN, CMD, CTR and PCV take one Tally number dated 31 Mar 2026 (2025-26) and again dated 1 Apr 2026 (2026-27); a third in 2026-27 is 409 TALLY_NUMBER_CLASH; the replay changes nothing', async () => {
      await setSeries('TALLY');
      const TABLE: Record<Kind, [string, string]> = {
        RECEIPT: ['receipts', '"createdAt"'], CREDIT_NOTE: ['credit_notes', '"issuedAt"'], CASH_TO_MD: ['md_cash_vouchers', '"createdAt"'], CONTRA: ['contra_vouchers', '"createdAt"'], PETTY_CASH: ['petty_vouchers', '"paidAt"'],
      };
      const march = new Date('2026-03-31T18:20:00.000Z'); // 23:50 IST on 31 March 2026
      const april = new Date('2026-03-31T18:40:00.000Z'); // 00:10 IST on 1 April 2026
      for (const kind of ALL) {
        const [table, dated] = TABLE[kind];
        const [old, next, third] = [await KINDS[kind].make(), await KINDS[kind].make(), await KINDS[kind].make()];
        // Saved with the financial year of its Tally date
        const made = (await prisma.$queryRawUnsafe<any[]>(`SELECT fy, ${dated} AS at FROM ${table} WHERE id = $1::uuid`, third.id))[0];
        assert.strictEqual(made.fy, financialYearOf(made.at), `${kind}: the year of its Tally date`);
        for (const [doc, at] of [[old, march], [next, april], [third, april]] as const) {
          await prisma.$executeRawUnsafe(`UPDATE ${table} SET ${dated} = $2::timestamptz, fy = $3 WHERE id = $1::uuid`, doc.id, at.toISOString(), financialYearOf(at));
        }
        assert.deepStrictEqual([financialYearOf(march), financialYearOf(april)], [2025, 2026]);
        const first = numbered(kind, old.id, `FY-${kind}`);
        assert.strictEqual(await tallyNumbers.applyNumbered(first), 'APPLIED', kind);
        assert.strictEqual(await tallyNumbers.applyNumbered(numbered(kind, next.id, `FY-${kind}`)), 'APPLIED', `${kind}: the same number in the next year`);
        assert.strictEqual(await statusOf(tallyNumbers.applyNumbered(numbered(kind, third.id, `FY-${kind}`))), '409 TALLY_NUMBER_CLASH', `${kind}: twice in one year`);
        assert.strictEqual(await tallyNumbers.applyNumbered(first), 'REPEAT', kind);
        assert.deepStrictEqual([await KINDS[kind].no(old.id), await KINDS[kind].no(next.id), await KINDS[kind].no(third.id)], [`FY-${kind}`, `FY-${kind}`, null], kind);
        assert.strictEqual(await audits('TALLY_NUMBER_APPLIED', KINDS[kind].ref, old.id), 1, kind);
      }
      // Brought in from Tally: the number is held per year of the voucher's date, so 31 Mar and 1 Apr both keep it, a second in one year is refused
      const origin = (masterId: number, voucherDate: string) => ({ masterId, voucherNo: 'TFY/1', voucherDate });
      const md = (masterId: number, voucherDate: string) => office.bringInMd(BOOK, BILLING, { dryRun: false, sourceRequestId: `tally-bring-in:tn-52:${masterId}`, tallyOrigin: origin(masterId, voucherDate), amount: 1 } as any);
      const cn = (masterId: number, voucherDate: string) =>
        notes.bringInFromTally(BILLING, BOOK, { dryRun: false, sourceRequestId: `tally-bring-in:tn-52:${masterId}`, tallyOrigin: origin(masterId, voucherDate), customerId: CUSTOMER, cnNo: 'TFY/1', invoiceNo: null, lines: [], tallyTotal: 1 } as any);
      for (const [label, bring, read] of [
        ['CMD', md, (id: string) => prisma.mdCashVoucher.findUniqueOrThrow({ where: { id } }).then((v) => [v.voucherNo, v.fy])],
        ['CN', cn, (id: string) => prisma.creditNote.findUniqueOrThrow({ where: { id } }).then((n) => [n.cnNo, n.fy])],
      ] as const) {
        const base = label === 'CMD' ? 5201 : 5211;
        const a: any = await bring(base, '2026-03-31');
        const b: any = await bring(base + 1, '2026-04-01');
        assert.deepStrictEqual([await read(a.docId), await read(b.docId)], [['TFY/1', 2025], ['TFY/1', 2026]], label);
        const refused: any = await bring(base + 2, '2026-04-02').then(() => null, (e) => e);
        // A voucher's refusal is NUMBER_USED; a credit note's has its own code, as before 5-2
        const why = refused?.getResponse().details?.reason;
        assert.deepStrictEqual([refused?.getStatus(), why], [409, label === 'CN' ? 'CREDIT_NOTE_NUMBER_USED' : 'NUMBER_USED'], `${label}: twice in 2026-27`);
        // The same request again answers the same document
        assert.strictEqual(((await bring(base + 1, '2026-04-01')) as any).docId, b.docId, label);
      }
    });

    await check('the 1 April rollover on an ERP series: RCT, CN and CMD mint /26-27 at 31 Mar 2027 23:59 IST and start /27-28 at 1 at 1 Apr 2027 00:00 IST', async () => {
      const march = new Date('2027-03-31T18:29:00.000Z');
      const april = new Date('2027-03-31T18:30:00.000Z');
      const [rct, cn, cmd] = await prisma.$transaction(async (tx) => [
        [await ledger.nextReceiptNo(tx, BOOK, march), await ledger.nextReceiptNo(tx, BOOK, april), await ledger.nextReceiptNo(tx, BOOK, april)],
        [await nextCreditNoteNo(tx, BOOK, march), await nextCreditNoteNo(tx, BOOK, april), await nextCreditNoteNo(tx, BOOK, april)],
        [await nextYearlyNo(tx, 'CMD', BOOK, march), await nextYearlyNo(tx, 'CMD', BOOK, april), await nextYearlyNo(tx, 'CMD', BOOK, april)],
      ]);
      assert.match(rct[0], /^RCT-\d{5}\/26-27$/);
      assert.deepStrictEqual(rct.slice(1), ['RCT-00001/27-28', 'RCT-00002/27-28']);
      assert.match(cn[0], /^CTL\/CN-\d+\/26-27$/);
      assert.deepStrictEqual(cn.slice(1), ['CTL/CN-1/27-28', 'CTL/CN-2/27-28']);
      assert.match(cmd[0], /^CMD-\d{5}\/26-27$/);
      assert.deepStrictEqual(cmd.slice(1), ['CMD-00001/27-28', 'CMD-00002/27-28']);
    });


    // ------------------------------------------------------------------------------------------------------------------------------
    // 0.2.0 step 5-3: a sale's number that came before its row. tally-sync's v_tally_document_states stood in by a view over a table
    // (row before event and the replay: the SALES check above)
    // ------------------------------------------------------------------------------------------------------------------------------
    await prisma.$executeRawUnsafe(`DROP VIEW IF EXISTS v_tally_document_states`);
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS tally_states_standin`);
    await prisma.$executeRawUnsafe(
      `CREATE TABLE tally_states_standin (company_id text NOT NULL, kind text NOT NULL, doc_id text NOT NULL, tally_number text, voucher_date date, PRIMARY KEY (company_id, kind, doc_id))`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE VIEW v_tally_document_states AS SELECT company_id, 'choice-erp:' || company_id || ':' || kind || ':' || doc_id AS ref, kind, doc_id, true AS in_tally, false AS waiting, false AS cancel_sent, tally_number, voucher_date FROM tally_states_standin`,
    );
    /** Tally numbered a sale, as tally-sync's view would say (null: a job, no number yet). */
    const tallyHas = (orderId: string, number: string | null, companyId = BOOK) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO tally_states_standin VALUES ($1, 'SALES', $2, $3, '2026-12-01') ON CONFLICT (company_id, kind, doc_id) DO UPDATE SET tally_number = EXCLUDED.tally_number`,
        companyId,
        orderId,
        number,
      );
    const numberReader = new TallyNumberReaderService({ get: (key: string, fallback?: string) => (key === 'TALLY_READ_DATABASE_URL' ? url : fallback) } as any);
    const charging = new ReceivablesService(prisma as any, ledger, standing, {} as any, orders, staff, reader, numberReader);
    const charge = (via: ReceivablesService, orderId: string) =>
      via.handleChargedToAccount({ orderId, companyId: BOOK, customerId: CUSTOMER, invoiceNo: null, amount: 20, billedAt: new Date().toISOString(), dueDate: businessToday() } as any);
    const billOf = async (orderId: string) => (await prisma.customerBill.findUniqueOrThrow({ where: { orderId } })).ref;

    await check("5-3 event before row: voucher.numbered SALES finds no bill (IGNORED); charged_to_account then takes Tally's number from tally-sync's view while order-sales has none; the event's and the order's number come first; without the reader the bill waits", async () => {
      const first = tid('5-3:order-e1');
      await tallyHas(first, 'CW-E1/26-27');
      orderNumbers.set(first, null);
      assert.strictEqual(await tallyNumbers.applyNumbered(numbered('SALES', first, 'CW-E1/26-27')), 'IGNORED');
      await charge(charging, first);
      assert.strictEqual(await billOf(first), 'CW-E1/26-27');
      // The order's number first (order-sales stored it), the view not asked; the event's before both
      const second = tid('5-3:order-e2');
      await tallyHas(second, 'CW-VIEW/26-27');
      orderNumbers.set(second, 'CW-E2/26-27');
      await charge(charging, second);
      const third = tid('5-3:order-e3');
      await tallyHas(third, 'CW-VIEW3/26-27');
      await charging.handleChargedToAccount({ orderId: third, companyId: BOOK, customerId: CUSTOMER, invoiceNo: 'CW-E3/26-27', amount: 20, billedAt: new Date().toISOString(), dueDate: businessToday() } as any);
      assert.deepStrictEqual([await billOf(second), await billOf(third)], ['CW-E2/26-27', 'CW-E3/26-27']);
      // Not numbered yet in Tally, or built without the reader: no number; voucher.numbered SALES or the catch-up fills it
      const fourth = tid('5-3:order-e4');
      await tallyHas(fourth, null);
      await charge(charging, fourth);
      const blind = tid('5-3:order-e5');
      await tallyHas(blind, 'CW-E5/26-27');
      await charge(receivables, blind);
      assert.deepStrictEqual([await billOf(fourth), await billOf(blind)], [null, null]);
    });

    await check("5-3 event before row: a credit note raised against a sale order-sales has no number for yet takes Tally's from the view; order-sales' own number is kept; none in either, none", async () => {
      const invoices = new Map<string, string | null>([[tid('5-3:order-e1'), null], [tid('5-3:order-e2'), 'CW-OWN/26-27'], [tid('5-3:order-e4'), null]]);
      const invoiceOrders: any = {
        ...orders,
        creditableInvoice: async (orderId: string) => (invoices.has(orderId) ? { orderId, orderNo: 'SO-5-3', invoiceNo: invoices.get(orderId), companyId: BOOK, customerId: CUSTOMER, creditable: true } : null),
      };
      const raising = new CreditNotesService(prisma as any, book, outbox, settings, invoiceOrders, {} as any, staff, { reverseReturn: async () => ({}) } as any, undefined, reader, numberReader);
      const invoiceOf = async (orderId: string) => ((await (raising as any).creditable(BOOK, orderId)) as any).invoiceNo;
      assert.deepStrictEqual(
        [await invoiceOf(tid('5-3:order-e1')), await invoiceOf(tid('5-3:order-e2')), await invoiceOf(tid('5-3:order-e4'))],
        ['CW-E1/26-27', 'CW-OWN/26-27', null],
      );
    });

    await check(`5-3 the hourly catch-up by ${WORKERS} copies at once (chunks of 4): bills, notes and allocations of a numbered sale filled once, from the bill's own number, order-sales' or the view's; the rest left; the run DONE; again nothing; the next hour takes what came since`, async () => {
      const o = (n: number) => tid(`5-3:sw-order:${n}`);
      // Sales 1, 2 numbered in the view, 3 by order-sales only, 4 a job not numbered yet, 5 nothing, 7 a bill with its number whose allocation is empty
      await tallyHas(o(1), 'CW-S1');
      await tallyHas(o(2), 'CW-S2');
      await tallyHas(o(4), null);
      await tallyHas(o(6), 'CW-S6');
      await tallyHas(o(3), 'FCW-OTHER', OTHER);
      orderNumbers.set(o(3), 'CW-S3');
      const bills = new Map<number, string>();
      for (const n of [1, 2, 3, 4, 5, 7]) {
        const bill = await prisma.customerBill.create({ data: { companyId: BOOK, customerId: CUSTOMER, ref: n === 7 ? 'CW-S7' : null, orderId: o(n), billDate: today, dueDate: today, amount: 100, pending: 100 } as any });
        bills.set(n, bill.id);
      }
      const receipt = await prisma.receipt.create({ data: { companyId: BOOK, receiptNo: null, customerId: CUSTOMER, context: 'COLLECTION', total: 40, cashAmount: 0, createdBy: BILLING.id, fy: financialYearOf(new Date()) } as any });
      for (const n of [1, 3, 4, 7]) await prisma.billAllocation.create({ data: { receiptId: receipt.id, billId: bills.get(n)!, ref: null, amount: 10 } });
      const note = (n: number) =>
        prisma.creditNote.create({
          data: {
            companyId: BOOK, cnNo: `CTL/CN-SW-${n}`, kind: 'PRICE_CORRECTION', status: 'ISSUED', customerId: CUSTOMER, orderId: o(n), invoiceNo: null, invoiceDate: today, reason: 'SCHEME' as any, isInterState: false,
            subtotal: 5, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, total: 5, approvalReasons: [], sourceRequestId: key(), createdBy: BILLING.id, issuedAt: new Date(), fy: financialYearOf(new Date()),
          } as any,
        });
      const n2 = await note(2);
      const n6 = await note(6);
      await prisma.creditNoteAllocation.create({ data: { creditNoteId: n2.id, billId: bills.get(2)!, ref: null, amount: 5, source: 'ISSUE', createdBy: BILLING.id } as any });
      await prisma.creditNoteRequestedAllocation.create({ data: { creditNoteId: n2.id, billId: bills.get(1)!, ref: null, amount: 1, requestId: key(), createdBy: BILLING.id } as any });
      const empties = async () =>
        Number(
          (
            await prisma.$queryRawUnsafe<{ n: number }[]>(
              `SELECT (SELECT COUNT(*) FROM customer_bills WHERE ref IS NULL AND "orderId" IS NOT NULL) + (SELECT COUNT(*) FROM credit_notes WHERE "invoiceNo" IS NULL AND "orderId" IS NOT NULL)
                    + (SELECT COUNT(*) FROM bill_allocations WHERE ref IS NULL) + (SELECT COUNT(*) FROM credit_note_allocations WHERE ref IS NULL) + (SELECT COUNT(*) FROM credit_note_requested_allocations WHERE ref IS NULL) AS n`,
            )
          )[0].n,
        );
      const before = await empties();
      const CHUNK = 4;
      const copies = clients.map((c, i) => {
        const copy = new TallyNumberCatchUpService({ get: (k: string, d?: string) => (k === 'JOB_WORKER_NAME' ? `cu-${i}` : d) } as any, c as any, outbox, new TallyNumbersService(c as any), orders, numberReader);
        (copy as any).runner = new JobRunner(c as any, { job: JOBS.TALLY_NUMBER_CATCH_UP, worker: `cu-${i}`, connections: new Semaphore(2), chunkSize: CHUNK, chunkSizeReason: 'tally-numbers-db: 10 or more empty copies in chunks of 4, so 8 copies race over several steps (production JOB_CHUNK_SIZE, 100)' });
        return copy;
      });
      const slot = catchUpSlot(new Date('2026-12-09T04:40:00Z'));
      assert.strictEqual(slot, '2026-12-09T10', '10:10 IST is the 10 o\'clock slot');
      const ticks = await Promise.all(copies.map((c) => c.runner.tick([c.run(slot)])));
      for (const t of ticks) assert.deepStrictEqual([t.outcomes.failed, t.outcomes.transient], [0, 0], 'no failure, no lock timeout or deadlock');
      const run = await prisma.jobRun.findUniqueOrThrow({ where: { job_runKey: { job: JOBS.TALLY_NUMBER_CATCH_UP, runKey: slot } } });
      // A sale's fill takes all its copies, so a source reads only what another source's chunk left empty: at most what was empty
      assert.strictEqual(run.status, 'DONE');
      assert.ok(Number(run.rows) > 0 && Number(run.rows) <= before, `rows ${run.rows} of ${before}`);
      const refs = async () => {
        const out: Record<string, unknown> = {};
        for (const n of [1, 2, 3, 4, 5, 7]) out[`bill${n}`] = (await prisma.customerBill.findUniqueOrThrow({ where: { id: bills.get(n)! } })).ref;
        for (const n of [1, 3, 4, 7]) out[`alloc${n}`] = (await prisma.billAllocation.findFirstOrThrow({ where: { receiptId: receipt.id, billId: bills.get(n)! } })).ref;
        out.note2 = (await prisma.creditNote.findUniqueOrThrow({ where: { id: n2.id } })).invoiceNo;
        out.note6 = (await prisma.creditNote.findUniqueOrThrow({ where: { id: n6.id } })).invoiceNo;
        out.cnAlloc2 = (await prisma.creditNoteAllocation.findFirstOrThrow({ where: { creditNoteId: n2.id } })).ref;
        out.reqAlloc1 = (await prisma.creditNoteRequestedAllocation.findFirstOrThrow({ where: { creditNoteId: n2.id } })).ref;
        // The bill charged without the reader (check above) and the sale Tally has not numbered yet
        out.blind = await billOf(tid('5-3:order-e5'));
        out.notYet = await billOf(tid('5-3:order-e4'));
        return out;
      };
      assert.deepStrictEqual(await refs(), {
        bill1: 'CW-S1', bill2: 'CW-S2', bill3: 'CW-S3', bill4: null, bill5: null, bill7: 'CW-S7',
        alloc1: 'CW-S1', alloc3: 'CW-S3', alloc4: null, alloc7: 'CW-S7',
        note2: 'CW-S2', note6: 'CW-S6', cnAlloc2: 'CW-S2', reqAlloc1: 'CW-S1', blind: 'CW-E5/26-27', notYet: null,
      });
      // The same hour again: the run is done, no step; voucher.numbered arriving after it is a repeat
      const again = await copies[0].runner.tick([copies[0].run(slot)]);
      assert.deepStrictEqual([again.steps, await prisma.jobRun.count({ where: { job: JOBS.TALLY_NUMBER_CATCH_UP, runKey: slot } })], [0, 1]);
      assert.strictEqual(await tallyNumbers.applyNumbered(numbered('SALES', o(1), 'CW-OTHER')), 'REPEAT');
      // Tally numbers sale 4 later: the next hour's run takes its bill and allocation, reading only what is still empty
      await tallyHas(o(4), 'CW-S4');
      const left = await empties();
      const next = catchUpSlot(new Date('2026-12-09T05:40:00Z'));
      await Promise.all(copies.map((c) => c.runner.tick([c.run(next)])));
      const nextRun = await prisma.jobRun.findUniqueOrThrow({ where: { job_runKey: { job: JOBS.TALLY_NUMBER_CATCH_UP, runKey: next } } });
      const after = await refs();
      assert.deepStrictEqual([nextRun.status, Number(nextRun.rows) <= left, after.bill4, after.alloc4, await empties()], ['DONE', true, 'CW-S4', 'CW-S4', left - 2]);
      // A finished run over 30 days old goes at the end of a run; a newer one stays
      await prisma.jobRun.update({ where: { id: run.id }, data: { startedAt: new Date(Date.now() - 31 * 86_400_000) } });
      const third = catchUpSlot(new Date('2026-12-09T06:40:00Z'));
      await copies[0].runner.tick([copies[0].run(third)]);
      assert.deepStrictEqual(
        (await prisma.jobRun.findMany({ where: { job: JOBS.TALLY_NUMBER_CATCH_UP }, select: { runKey: true }, orderBy: { runKey: 'asc' } })).map((r) => r.runKey),
        [next, third],
      );
      for (const copy of copies) copy.onModuleDestroy();
    });

    // 0.2.0 step 5-3b: CTL's yearly series restart on 1 April with no year suffix, so CW-FY1 is an invoice of 2026-27 and one of 2027-28
    // for the customer (and one of another customer's). order-sales' views stand in as views over a table, read by the real
    // OrderReaderService; the bring-in runs the real CreditNotesService on it
    await check("5-3b one number in two financial years: a credit note keyed in Tally against CW-FY1 takes the customer's latest CW-FY1 on or before its own date (31 Mar 2027 the 2026-27 one, 2 Apr 2027 the 2027-28 one), never a later one or another customer's; dated before both, ORDER_NOT_FOUND", async () => {
      const ITEM = tid('5-3b:item');
      const OTHER_CUSTOMER = tid('5-3b:other-customer');
      const [o26, o27, oOther] = [tid('5-3b:order-26'), tid('5-3b:order-27'), tid('5-3b:order-other')];
      await prisma.$executeRawUnsafe(`DROP VIEW IF EXISTS v_creditable_invoice_lines`);
      await prisma.$executeRawUnsafe(`DROP VIEW IF EXISTS v_creditable_invoices`);
      await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS sales_orders_standin`);
      await prisma.$executeRawUnsafe(`CREATE TABLE sales_orders_standin (id uuid PRIMARY KEY, company_id text NOT NULL, customer_id uuid NOT NULL, invoice_no text, invoiced_at timestamptz)`);
      await prisma.$executeRawUnsafe(
        `CREATE VIEW v_creditable_invoices AS SELECT company_id, id AS order_id, 'SO-' || left(id::text, 8) AS order_no, invoice_no, invoiced_at, customer_id, 'Numbers Test Stores'::text AS customer_name,
                'DELIVERED'::text AS status, TRUE AS creditable, '32'::text AS place_of_supply, FALSE AS is_inter_state, 100::numeric AS subtotal, 0::numeric AS discount_amount,
                100::numeric AS grand_total, 0::numeric AS credit_amount, NULL::text AS tally_gone FROM sales_orders_standin`,
      );
      await prisma.$executeRawUnsafe(
        `CREATE VIEW v_creditable_invoice_lines AS SELECT v.*, md5('line-' || v.order_id)::uuid AS line_id, '${ITEM}'::uuid AS item_id, 'SKU-53B'::text AS sku, 'Item'::text AS item_name,
                'Nos'::text AS uom, NULL::text AS hsn_code, NULL::uuid AS godown_id, NULL::uuid AS batch_id, 1::numeric AS qty, 100::numeric AS unit_price, 0::numeric AS gst_rate,
                100::numeric AS taxable_amount FROM v_creditable_invoices v`,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO sales_orders_standin VALUES ($1::uuid, 'CTL', $4::uuid, 'CW-FY1', '2026-05-10T10:00:00+05:30'), ($2::uuid, 'CTL', $4::uuid, 'CW-FY1', '2027-04-02T10:00:00+05:30'),
                ($3::uuid, 'CTL', $5::uuid, 'CW-FY1', '2027-03-01T10:00:00+05:30')`,
        o26, o27, oOther, CUSTOMER, OTHER_CUSTOMER,
      );
      const orderReader = new OrderReaderService({ get: (k: string, d?: string) => (k === 'ORDER_READ_DATABASE_URL' ? url : d) } as any);
      try {
        const pick = async (day: string, customer = CUSTOMER) => (await orderReader.creditableInvoiceByNo(BOOK, customer, 'CW-FY1', day))?.orderId ?? null;
        assert.deepStrictEqual(
          [await pick('2026-05-09'), await pick('2026-05-10'), await pick('2027-03-31'), await pick('2027-04-01'), await pick('2027-04-02'), await pick('2027-06-30')],
          [null, o26, o26, o26, o27, o27],
          "the latest on or before the note's India calendar day; on the invoice's own day it counts",
        );
        assert.deepStrictEqual([await pick('2027-03-31', OTHER_CUSTOMER), await pick('2027-02-28', OTHER_CUSTOMER), await pick('2027-03-31', tid('5-3b:nobody'))], [oOther, null, null], "another customer's is its own");
        const read = await orderReader.creditableInvoiceByNo(BOOK, CUSTOMER, 'CW-FY1', '2027-03-31');
        assert.deepStrictEqual([read?.invoiceNo, read?.lines.length, read?.lines[0]?.itemId], ['CW-FY1', 1, ITEM], 'the invoice with its line');

        // The bring-in end to end: the note stores the invoice it attached to
        const keyed = new CreditNotesService(prisma as any, book, outbox, settings, orderReader, {} as any, staff, { reverseReturn: async () => ({}) } as any, undefined, reader);
        const bringIn = (masterId: number, day: string) =>
          keyed.bringInFromTally(BILLING, BOOK, {
            dryRun: false, sourceRequestId: `tally-bring-in:tn-53b-${masterId}:credit-note`, tallyOrigin: { masterId, voucherNo: `TCN-53B-${masterId}`, voucherDate: day },
            customerId: CUSTOMER, cnNo: `TCN-53B-${masterId}`, invoiceNo: 'CW-FY1', lines: [{ itemId: ITEM, qty: 1 }], tallyTotal: 100,
          } as any) as Promise<any>;
        const march = await bringIn(5301, '2027-03-31');
        const april = await bringIn(5302, '2027-04-02');
        const noteOf = async (id: string) => {
          const n = await prisma.creditNote.findUniqueOrThrow({ where: { id } });
          return [n.orderId, n.invoiceNo, n.fy];
        };
        assert.deepStrictEqual([await noteOf(march.docId), await noteOf(april.docId)], [[o26, 'CW-FY1', 2026], [o27, 'CW-FY1', 2027]], 'each note on its own year\'s invoice');
        const early: any = await bringIn(5303, '2026-05-01').then(() => null, (e) => e);
        assert.deepStrictEqual([early?.getStatus(), early?.getResponse().details?.reason], [409, 'ORDER_NOT_FOUND'], 'no CW-FY1 on or before 1 May 2026');
      } finally {
        await orderReader.onModuleDestroy();
      }
    });

    await check("5-3b a receipt keyed in Tally against CW-FY2 (a bill of 2026-27, settled, and one of 2027-28, open) never takes the bill dated after it: dated 31 Mar 2027, BILL_NOT_OPEN; dated 2 Apr 2027, the 2027-28 bill; both open, the oldest on or before its date", async () => {
      const [b26, b27] = await Promise.all(
        [['2026-05-10', 0], ['2027-04-02', 50]].map(([day, pending]) =>
          prisma.customerBill.create({ data: { companyId: BOOK, customerId: CUSTOMER, ref: 'CW-FY2', orderId: tid(`5-3b:bill-order-${day}`), billDate: toDbDate(day as string), dueDate: toDbDate(day as string), amount: 50, pending } as any }),
        ),
      );
      const tallyReceipts = new TallyReceiptService(prisma as any, ledger, book);
      const receive = (masterId: number, day: string) =>
        tallyReceipts.bringIn(BILLING, BOOK, {
          dryRun: false, sourceRequestId: `tally-bring-in:tn-53b-${masterId}:receipt`, tallyOrigin: { masterId, voucherNo: null, voucherDate: day }, customerId: CUSTOMER,
          allocations: [{ billRef: 'CW-FY2', amount: 5 }], tenders: [{ mode: 'CASH', amount: 5 }],
        } as any) as Promise<any>;
      const billOfReceipt = async (receiptId: string) => (await prisma.billAllocation.findFirstOrThrow({ where: { receiptId } })).billId;
      // Before 5-3b the open 2027-28 bill was taken by a receipt of 31 Mar 2027
      const refused: any = await receive(5311, '2027-03-31').then(() => null, (e) => e);
      assert.deepStrictEqual([refused?.getStatus(), refused?.getResponse().details?.reason], [409, 'BILL_NOT_OPEN'], 'the open CW-FY2 is dated after the receipt');
      assert.strictEqual(Number((await prisma.customerBill.findUniqueOrThrow({ where: { id: b27.id } })).pending), 50, 'untouched');
      assert.strictEqual(await billOfReceipt((await receive(5312, '2027-04-02')).docId), b27.id, "dated on the bill's day: that bill");
      await prisma.customerBill.update({ where: { id: b26.id }, data: { pending: 20 } });
      assert.strictEqual(await billOfReceipt((await receive(5313, '2027-04-03')).docId), b26.id, 'both open: the oldest on or before the receipt');
    });
    await check('receipts by number: the unnumbered come last both ways, every receipt once by cursor (pages of 1)', async () => {
      const all = await prisma.receipt.findMany({ where: { companyId: BOOK }, select: { id: true, receiptNo: true }, take: 50 });
      assert.ok(all.some((r) => r.receiptNo === null) && all.some((r) => r.receiptNo !== null));
      const nulls = all.filter((r) => r.receiptNo === null).map((r) => r.id).sort();
      for (const sortOrder of ['asc', 'desc'] as const) {
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 60; page += 1) {
          const answer: any = await receivables.listReceipts(BOOK, Object.assign(new ListReceiptsQueryDto(), { sortBy: 'receiptNo', sortOrder, limit: 1, ...(cursor ? { cursor } : {}) }));
          seen.push(...answer.items.map((i: any) => i.id));
          if (!answer.nextCursor) break;
          cursor = answer.nextCursor;
        }
        assert.deepStrictEqual([...seen].sort(), all.map((r) => r.id).sort(), sortOrder);
        assert.deepStrictEqual(seen.slice(seen.length - nulls.length).sort(), nulls, `${sortOrder}: the unnumbered come last`);
      }
    });
  } finally {
    await wipe();
    await prisma.$executeRawUnsafe(`DROP VIEW IF EXISTS v_tally_numbering`);
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS tally_numbering_standin`);
    await prisma.$executeRawUnsafe(`DROP VIEW IF EXISTS v_tally_document_states`);
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS tally_states_standin`);
    await reader.onModuleDestroy();
    await Promise.all([prisma, ...clients].map((c) => c.$disconnect()));
  }

  for (const [name, ok, err] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${err ? `\n      ${err}` : ''}`);
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
