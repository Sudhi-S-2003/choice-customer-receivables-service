/**
 * 0.2.0 piece 13a on a real PostgreSQL, small: the undo of a receipt, an office-cash voucher and a credit note, at once or as a
 * request Tally answers (contract 1a, 1b; TALLY-NUMBERS-AND-IDS.md section 6c).
 *  - NOT_SENT (tally-sync has no job): the reverse or set-off applies at once.
 *  - WAITING or IN_TALLY: only the request is recorded (tallyRequest, who, when, why); the view tally-sync reads shows the Cancel
 *    (cancelled) or the set-off (requested allocations, on_account, key) and tallyChangedAt moves; nothing else changes.
 *  - Tally's outcome (tally-sync-events, through TallyOutcomesConsumer): a confirmed cancel or alter applies once, a second delivery
 *    is a no-op; a refusal closes the request, and one after the cancel was sent (cancelSent) makes the document final (F-c).
 *  - The withdraw route: allowed while not sent; 409 TALLY_REQUEST_SENT once sent; 503 when tally-sync cannot be read.
 *  - F-d: a note set against a bill is 409 SET_AGAINST. A receipt's reverse reopens its bills and takes its cash back.
 *  - A reversed receipt (the 13a follow-up) stays in the registers with its status and is out of every total, count and cash figure:
 *    the views as analytics and order-sales read them (their SQL copied from their src), the counter day, the overview's last receipt.
 *  - A receipt's reverse refused (the waived API needs): 409 BALANCE_NOT_RESTORABLE (a crafted bill), 409 RECEIPT_CASH_IN_DRAWER (a
 *    collector's cash handed to billing on a day still open, before the transaction and, by a handover in between, inside it), and
 *    409 COLLECTION_CONFLICT (the receipt changed between the read and the guarded write), each with nothing moved.
 *
 * tally-sync's state is a stand-in (the reader's two calls): the suite sets each document's state, and a race check may change the
 * document once when the reversal reads that state (between its first read and its transaction). Throwaway databases only
 * (run-db-suite.sh migrates it and applies the contract views): rows under made-up companies, removed afterwards.
 *   DESK_CASH_TEST_DATABASE_URL=<url> npx ts-node test/tally-requests-db.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { dec } from '../src/common/utils/money.util';
import { businessToday, toDbDate } from '../src/common/utils/date.util';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { TALLY_KINDS, TALLY_OUTCOME_EVENTS } from '../src/common/constants/business.constants';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { TallyDocumentState } from '../src/infrastructure/readers/tally-state-reader.service';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { CounterService } from '../src/modules/counter/counter.service';
import { CreditStandingService } from '../src/modules/customers/credit-standing.service';
import { CustomersService } from '../src/modules/customers/customers.service';
import { CreditNotesService } from '../src/modules/credit-notes/credit-notes.service';
import { OfficeCashBookService } from '../src/modules/office-cash/office-cash-book.service';
import { OfficeCashService } from '../src/modules/office-cash/office-cash.service';
import { ReceiptLedgerService } from '../src/modules/receivables/receipt-ledger.service';
import { ReceiptReversalService } from '../src/modules/receivables/receipt-reversal.service';
import { ReceivablesService } from '../src/modules/receivables/receivables.service';
import { ListReceiptsQueryDto, ReceivablesOverviewQueryDto } from '../src/modules/receivables/dto/receivables.dto';
import { TallyOutcomesConsumer } from '../src/modules/tally-outcomes/tally-outcomes.consumer';
import { seedId } from '../prisma/seed-ids';
import { financialYearOf } from '../src/common/utils/financial-year.util';

// Who numbers each series (0.2.0 step 4-3): the ERP, so receipts, credit notes and office cash vouchers are minted as before
const ERP_NUMBERING: any = { numberedBy: async () => 'ERP' };

Logger.overrideLogger(false);

const url = process.env.DESK_CASH_TEST_DATABASE_URL;
if (!url || !/(throwaway|test|scratch)/i.test(new URL(url).pathname) || (new URL(url).port || '5432') === '5432') {
  console.error('Refused: give a throwaway database (its name says throwaway or test) on a port other than 5432.');
  process.exit(2);
}
const tid = (name: string): string => seedId(`test:tally-requests:${name}`);
const person = (id: string, permissions: string[]): RequestUser => ({ id, code: id, name: id, email: `${id}@x`, roleId: 'R', roleCode: 'R', roleName: 'R', permissions, sessionId: 's', companies: [] }) as any;
const SUPERVISOR = person(tid('usr-sup'), ['*']);
const BILLING = person(tid('usr-billing'), [PERMISSIONS.CREDIT_NOTE_SET_OFF, PERMISSIONS.RECEIVABLES_COLLECT, PERMISSIONS.OFFICE_CASH_MD_PAYOUT]);
const DESK = person(tid('usr-desk'), [PERMISSIONS.CASH_DESK_RECONCILE, PERMISSIONS.CASH_DESK_CLOSE]);
const SETTINGS = { warnPct: 80, overdueGraceDays: 30, changeFloat: dec(4000), creditNoteLimit: dec(5000), pettyCashLimit: dec(2000), officeCashLedger: 'OFFICE', mdCashLedger: 'MD', companyStateCode: '32' };
const codeOf = (e: any) => e?.getResponse?.().error ?? String(e?.message ?? e);
const refused = (run: Promise<unknown>, code: string) => assert.rejects(run, (e) => (assert.strictEqual(codeOf(e), code), true));

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack?.split('\n').slice(0, 5).join(' | ') ?? String(err)]);
  }
}

async function main() {
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const outbox = new OutboxService();
  const settings: any = {
    getSettings: async () => SETTINGS,
    creditRulesForDisplay: async () => ({ warnPct: 80, overdueGraceDays: 30 }),
    creditNoteDocuments: async () => new Map(),
    creditNoteDocument: async () => null,
  };
  const staff: any = { namesOf: async () => new Map() };
  const orderReader: any = { ordersOf: async () => new Map() };

  // tally-sync's state, document by document (kind:id); no entry is NOT_SENT. sent: the cancel was handed to Tally (null: unreadable)
  const states = new Map<string, TallyDocumentState>();
  const sent = new Map<string, boolean | null>();
  // The race checks: a change made to the document once, when the reversal reads its state (after the reversal's first read and
  // checks, before its transaction), on the suite's own connection
  const beforeTx = new Map<string, () => Promise<void>>();
  const tally: any = {
    stateOf: async (_c: string, kind: string, id: string) => {
      const change = beforeTx.get(`${kind}:${id}`);
      beforeTx.delete(`${kind}:${id}`);
      if (change) await change();
      return states.get(`${kind}:${id}`) ?? 'NOT_SENT';
    },
    cancelSent: async (_c: string, kind: string, id: string) => (sent.has(`${kind}:${id}`) ? sent.get(`${kind}:${id}`) : false),
  };

  const ledger = new ReceiptLedgerService(outbox);
  const standing = new CreditStandingService(prisma as any, outbox, settings);
  const receivables = new ReceivablesService(prisma as any, ledger, standing, {} as any, orderReader, staff, ERP_NUMBERING);
  const book = new OfficeCashBookService(outbox);
  const counter = new CounterService(prisma as any, outbox, settings, {} as any, {} as any, { counterPayments: async () => [] } as any, staff, book);
  const reversal = new ReceiptReversalService(prisma as any, book, receivables, tally);
  const office = new OfficeCashService(prisma as any, book, settings, staff, outbox, tally, ERP_NUMBERING);
  const notes = new CreditNotesService(prisma as any, book, outbox, settings, orderReader, {} as any, staff, { reverseReturn: async () => ({}) } as any, tally, ERP_NUMBERING);
  const consumer = new TallyOutcomesConsumer({ get: () => 'false' } as any, {} as any, reversal, office, notes);

  const run = Date.now().toString(36);
  const companies: string[] = [];
  let keys = 0;
  const key = () => `tr-${run}-${++keys}`;

  /** A made-up company: an open counter, office cash of 5,000, and one customer owing 10,000 on two bills (4,000 then 6,000). */
  const company = async (n: number) => {
    const companyId = `TR${run}${n}`.slice(0, 20);
    companies.push(companyId);
    const customerId = tid(`cust-${run}-${n}`);
    await prisma.customer.create({
      data: {
        id: customerId, companyId, code: `TR-${run}-${n}`, name: 'Tally request test customer', customerType: 'HORECA' as any, address: 'A', area: 'B', pincode: '695001',
        distanceKm: 1, phone: '9000000000', stateCode: '32', creditLimit: 50000, currentOutstanding: 10000, creditDays: 30,
      } as any,
    });
    const today = toDbDate(businessToday());
    const bills: string[] = [];
    for (const [i, amount] of [[1, 4000], [2, 6000]] as const) {
      bills.push((await prisma.customerBill.create({ data: { companyId, customerId, ref: `TR-${run}-${n}-${i}`, billDate: new Date(today.getTime() - (3 - i) * 86_400_000), dueDate: today, amount, pending: amount } as any })).id);
    }
    await prisma.counterOpening.create({ data: { companyId, date: today, counterId: 'COUNTER-01', changeFloat: dec(4000), denominations: { '500': 8 }, openedBy: SUPERVISOR.id } });
    await prisma.$transaction((tx) => book.receive(tx, { companyId, kind: 'OPENING', ref: 'OPENING', amount: 5000, narration: 'Tally request test', actorId: SUPERVISOR.id }));
    return { companyId, customerId, bills };
  };
  type Co = Awaited<ReturnType<typeof company>>;
  const collect = async (c: Co, amount: number, mode: 'CASH' | 'UPI' = 'UPI', who = BILLING) =>
    ((await receivables.recordCollection(who, c.companyId, { customerId: c.customerId, allocation: 'OLDEST_FIRST', components: [{ mode, amount, ...(mode === 'UPI' ? { reference: `UTR${++keys}` } : {}) }] } as any)) as any).receipt;
  const pendings = async (c: Co) => (await prisma.customerBill.findMany({ where: { customerId: c.customerId }, orderBy: { billDate: 'asc' } })).map((b) => b.pending.toNumber());
  const outstandingOf = async (c: Co) => (await prisma.customer.findUniqueOrThrow({ where: { id: c.customerId } })).currentOutstanding.toNumber();
  const officeBalance = async (c: Co) => (await book.balance(prisma as any, c.companyId)).toNumber();
  const audits = async (c: Co, action: string) => prisma.customerAuditLog.count({ where: { companyId: c.companyId, action } });
  /** An on-account credit note issued for the customer (the customer's outstanding already less its total). */
  const creditNote = async (c: Co, amount: number) => {
    const note = await prisma.creditNote.create({
      data: {
        companyId: c.companyId, cnNo: `${c.companyId}/CN-${++keys}`, kind: 'ON_ACCOUNT', status: 'ISSUED', customerId: c.customerId, reason: 'SCHEME' as any, isInterState: false,
        subtotal: amount, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, total: amount, onAccount: amount, approvalReasons: [], sourceRequestId: key(), createdBy: BILLING.id, issuedAt: new Date(), fy: financialYearOf(new Date()),
      } as any,
    });
    await prisma.customer.update({ where: { id: c.customerId }, data: { currentOutstanding: { decrement: amount } } });
    return note;
  };
  /** One tally-sync-events message, as the consumer receives it. */
  const deliver = (event: Record<string, unknown>) =>
    consumer.handle({ topic: 'tally-sync-events', partition: 0, message: { value: Buffer.from(JSON.stringify(event)), headers: { eventType: Buffer.from(String(event.eventType)) } } } as any);
  const outcome = (c: Co, kind: string, docId: string, eventType: string, extra: object = {}) => ({ eventId: randomUUID(), eventType, companyId: c.companyId, kind, docId, jobId: randomUUID(), ...extra });
  const viewRow = async (view: string, docId: string) => (await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM ${view} WHERE doc_id = $1::uuid`, docId))[0];

  try {
    // ------------------------------------------------------------------ receipts
    await check('receipt, never sent: reversed at once, number kept, its bills reopened and the outstanding back; a second reverse is 409 CANCEL_FINAL', async () => {
      const c = await company(1);
      const r = await collect(c, 5000);
      assert.deepStrictEqual(await pendings(c), [0, 5000]);
      const view: any = await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Entered twice' });
      assert.deepStrictEqual([view.status, view.receiptNo, view.reverseReason, view.reversedBy, view.tallyRequest], ['REVERSED', r.receiptNo, 'Entered twice', SUPERVISOR.id, null]);
      assert.deepStrictEqual(await pendings(c), [4000, 6000]);
      assert.strictEqual(await outstandingOf(c), 10000);
      assert.strictEqual(await audits(c, 'RECEIPT_REVERSED'), 1);
      assert.strictEqual((await viewRow('v_tally_receipts', r.id)).cancelled, true);
      const moves = await prisma.$queryRaw<{ sum: number }[]>`SELECT SUM(amount)::float8 AS sum FROM v_customer_ledger_moves WHERE customer_id = ${c.customerId}::uuid`;
      assert.strictEqual(moves[0].sum, 10000, 'the ledger moves give the bills back at the reversal');
      await refused(reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Again' }), 'CANCEL_FINAL');
      await refused(reversal.withdrawRequest(SUPERVISOR, c.companyId, r.id, {}), 'NO_TALLY_REQUEST');
    });

    await check('receipt cash: on an open day it leaves the drawer (custody REVERSED); after the close it comes back out of office cash against that closing', async () => {
      const c = await company(2);
      // A field collector's cash (HELD) goes back to the customer with no book line
      const held = await collect(c, 200, 'CASH');
      assert.strictEqual(held.cashCustody, 'HELD');
      await reversal.reverse(SUPERVISOR, c.companyId, held.id, { reason: 'Collected in error' });
      assert.strictEqual((await prisma.receipt.findUniqueOrThrow({ where: { id: held.id } })).cashCustody, 'REVERSED');
      assert.strictEqual(await prisma.officeCashEntry.count({ where: { companyId: c.companyId } }), 1, 'only the opening line');
      const open = await collect(c, 500, 'CASH', DESK);
      assert.strictEqual(open.cashCustody, 'DESK');
      await reversal.reverse(SUPERVISOR, c.companyId, open.id, { reason: 'Wrong customer' });
      assert.strictEqual((await prisma.receipt.findUniqueOrThrow({ where: { id: open.id } })).cashCustody, 'REVERSED');
      const closedDay = await collect(c, 500, 'CASH', DESK);
      const closing: any = await counter.closeCounter(c.companyId, DESK, { floatDenominations: { '500': 8 }, denominations: { '500': 1 }, notes: 'Test' } as any);
      assert.strictEqual(closing.cashCollections, 500, 'only the receipt still in the drawer');
      const before = await officeBalance(c);
      await reversal.reverse(SUPERVISOR, c.companyId, closedDay.id, { reason: 'Paid twice' });
      assert.strictEqual(await officeBalance(c), before - 500);
      const line = await prisma.officeCashEntry.findFirstOrThrow({ where: { companyId: c.companyId, kind: 'COUNTER_CLOSING', cashOut: { gt: 0 } } });
      assert.strictEqual(line.closingId, closing.id);
      assert.deepStrictEqual(await pendings(c), [4000, 6000]);
    });

    await check('receipt waiting for Tally: only the request (view cancelled, tallyChangedAt moved); withdraw allowed; again, then Tally confirms once', async () => {
      const c = await company(3);
      const r = await collect(c, 3000);
      states.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, 'WAITING');
      const changedBefore = (await prisma.receipt.findUniqueOrThrow({ where: { id: r.id } })).tallyChangedAt;
      const asked: any = await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Customer cheque bounced' });
      assert.deepStrictEqual([asked.status, asked.tallyRequest, asked.tallyRequestedBy, asked.tallyRequestReason], ['ACTIVE', 'CANCEL', SUPERVISOR.id, 'Customer cheque bounced']);
      assert.deepStrictEqual(await pendings(c), [1000, 6000], 'no bill moves on a request');
      assert.strictEqual((await viewRow('v_tally_receipts', r.id)).cancelled, true);
      assert.ok((await prisma.receipt.findUniqueOrThrow({ where: { id: r.id } })).tallyChangedAt > changedBefore, 'the scan sees the request');
      await refused(reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Twice' }), 'TALLY_REQUEST_OPEN');

      const back: any = await reversal.withdrawRequest(SUPERVISOR, c.companyId, r.id, { note: 'Cheque cleared' });
      assert.strictEqual(back.tallyRequest, null);
      assert.strictEqual((await viewRow('v_tally_receipts', r.id)).cancelled, false);
      assert.strictEqual(await audits(c, 'RECEIPT_TALLY_REQUEST_WITHDRAWN'), 1);

      states.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, 'IN_TALLY');
      await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Bounced after all' });
      const confirmed = outcome(c, TALLY_KINDS.RECEIPT, r.id, TALLY_OUTCOME_EVENTS.VOUCHER_CANCELLED);
      await deliver(confirmed);
      await deliver(confirmed);
      const now = await prisma.receipt.findUniqueOrThrow({ where: { id: r.id } });
      assert.deepStrictEqual([now.status, now.tallyRequest, now.tallyCancelFinal, now.reversedBy, now.reverseReason], ['REVERSED', null, true, SUPERVISOR.id, 'Bounced after all']);
      assert.deepStrictEqual(await pendings(c), [4000, 6000], 'the bills reopened once');
      assert.strictEqual(await outstandingOf(c), 10000);
      assert.strictEqual(await audits(c, 'RECEIPT_CANCEL_CONFIRMED'), 1);
    });

    await check('receipt: a refusal closes the request with its reason; one after the cancel was sent is final (F-c); withdraw 409 once sent, 503 unreadable', async () => {
      const c = await company(4);
      const r = await collect(c, 1000);
      states.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, 'IN_TALLY');
      await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Wrong bill' });
      sent.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, true);
      await refused(reversal.withdrawRequest(SUPERVISOR, c.companyId, r.id, {}), 'TALLY_REQUEST_SENT');
      sent.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, null);
      await refused(reversal.withdrawRequest(SUPERVISOR, c.companyId, r.id, {}), 'TALLY_STATE_UNAVAILABLE');
      await deliver(outcome(c, TALLY_KINDS.RECEIPT, r.id, TALLY_OUTCOME_EVENTS.VOUCHER_REFUSED, { code: 'LOCKED_PERIOD', reason: 'The period is closed in Tally', cancelSent: false }));
      let now = await prisma.receipt.findUniqueOrThrow({ where: { id: r.id } });
      assert.deepStrictEqual([now.status, now.tallyRequest, now.tallyRefusal, now.tallyCancelFinal], ['ACTIVE', null, 'The period is closed in Tally', false]);
      assert.strictEqual((await viewRow('v_tally_receipts', r.id)).cancelled, false);
      // Asked again, and refused after the cancel reached Tally: never asked again here
      await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Wrong bill' });
      await deliver(outcome(c, TALLY_KINDS.RECEIPT, r.id, TALLY_OUTCOME_EVENTS.VOUCHER_REFUSED, { reason: 'Tally kept it', cancelSent: true }));
      now = await prisma.receipt.findUniqueOrThrow({ where: { id: r.id } });
      assert.deepStrictEqual([now.status, now.tallyRequest, now.tallyCancelFinal], ['ACTIVE', null, true]);
      await refused(reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Third time' }), 'CANCEL_FINAL');
      assert.deepStrictEqual(await pendings(c), [3000, 6000], 'the receipt stands');
    });

    await check('a reversed receipt stays in the registers with its status and is out of every total, count and cash figure (the views as analytics and order-sales read them, the counter day, the overview)', async () => {
      const c = await company(10);
      // One that stands (desk cash), then three reversed at once: desk cash of the open day, a collector's cash, and the newest (UPI)
      const kept = await collect(c, 1000, 'CASH', DESK);
      const desk = await collect(c, 400, 'CASH', DESK);
      const held = await collect(c, 300, 'CASH');
      const newest = await collect(c, 2000);
      for (const r of [desk, held, newest]) await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Entered in error' });
      const range = [c.companyId, new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() + 3_600_000).toISOString()];
      const q = (sql: string, params: unknown[] = [c.companyId]) => prisma.$queryRawUnsafe<any[]>(sql, ...params);

      // The registers keep all four, the reversed with status and when
      const register = await q(`SELECT receipt_id, status, reversed_at FROM v_analytics_receipts WHERE company_id = $1 ORDER BY created_at`);
      assert.deepStrictEqual(register.map((r) => [r.receipt_id, r.status, !!r.reversed_at]), [[kept.id, 'ACTIVE', false], [desk.id, 'REVERSED', true], [held.id, 'REVERSED', true], [newest.id, 'REVERSED', true]]);
      assert.deepStrictEqual((await q(`SELECT status FROM v_receipts WHERE company_id = $1 ORDER BY created_at`)).map((r) => r.status), ['ACTIVE', 'REVERSED', 'REVERSED', 'REVERSED']);
      assert.strictEqual((await q(`SELECT count(*)::int AS n FROM v_receipt_components WHERE company_id = $1 AND status = 'REVERSED'`))[0].n, 3);
      const listed: any = await receivables.listReceipts(c.companyId, Object.assign(new ListReceiptsQueryDto(), { limit: 10 }));
      assert.deepStrictEqual(listed.items.map((r: any) => r.status).sort(), ['ACTIVE', 'REVERSED', 'REVERSED', 'REVERSED']);

      // analytics' dashboard collections (dashboard.service.ts collections, as it sends it)
      const [dash] = await q(
        `SELECT COALESCE(SUM(total) FILTER (WHERE created_at >= $2::timestamptz), 0)::float8 AS today, COUNT(*) FILTER (WHERE created_at >= $2::timestamptz)::int AS receipts_today, COALESCE(SUM(total), 0)::float8 AS mtd
         FROM v_receipts WHERE company_id = $1 AND created_at >= $3::timestamptz AND created_at < $4::timestamptz AND status <> 'REVERSED'`,
        [c.companyId, range[1], range[1], range[2]],
      );
      assert.deepStrictEqual(dash, { today: 1000, receipts_today: 1, mtd: 1000 });
      // order-sales' desk overview (customer-reader.service.ts collectionsBetween, as it sends it)
      const modes = await q(
        `SELECT mode, SUM(amount)::float8 AS amount FROM v_receipt_components WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz AND status <> 'REVERSED' GROUP BY mode`,
        range,
      );
      assert.deepStrictEqual(modes, [{ mode: 'CASH', amount: 1000 }]);
      const [total] = await q(`SELECT COALESCE(SUM(total), 0)::float8 AS total FROM v_receipts WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz AND status <> 'REVERSED'`, range);
      assert.strictEqual(total.total, 1000);

      // The last receipt is the last that stands; the cash figures take each reversal out once, by its custody
      const keptAt = (await prisma.receipt.findUniqueOrThrow({ where: { id: kept.id } })).createdAt;
      const [aged] = await q(`SELECT last_receipt_at FROM v_analytics_customers WHERE customer_id = $1::uuid`, [c.customerId]);
      assert.strictEqual(aged.last_receipt_at.toISOString(), keptAt.toISOString());
      assert.strictEqual((await q(`SELECT COALESCE(SUM(amount), 0)::float8 AS cash FROM v_analytics_drawer_cash WHERE company_id = $1`))[0].cash, 1000);
      assert.strictEqual((await q(`SELECT count(*)::int AS n FROM v_analytics_cash_custody WHERE company_id = $1`))[0].n, 0);
      const withCustomers = new ReceivablesService(prisma as any, ledger, standing, new CustomersService(prisma as any, standing, orderReader, {} as any), orderReader, staff, ERP_NUMBERING);
      const overview: any = await withCustomers.getOverview(c.companyId, new ReceivablesOverviewQueryDto());
      assert.strictEqual(overview.items.find((i: any) => i.customerId === c.customerId).lastReceiptAt, keptAt.toISOString());
      const counterDay = new CounterService(prisma as any, outbox, settings, { tripsOf: async () => new Map() } as any, orderReader, { counterPayments: async () => [] } as any, staff, book);
      const day: any = await counterDay.getDay(c.companyId);
      assert.deepStrictEqual([day.cashCollections, day.expectedCash, day.receipts.map((r: any) => r.id)], [1000, 1000, [kept.id]]);
      assert.deepStrictEqual(await pendings(c), [3000, 6000], 'only the receipt that stands is off the bills');
    });

    // ------------------------------------------------------------------ receipt reversal refusals (the waived API needs, 13 Dec)
    const receiptOf = (id: string) => prisma.receipt.findUniqueOrThrow({ where: { id } });
    /** Billing (cash desk) receives a field collector's cash by its receipts: custody HANDED_OVER, the handover dated now. */
    const handOver = (c: Co, receiptId: string, amount: number) => counter.receiveCollectorHandover(c.companyId, DESK, { collectorId: BILLING.id, receiptIds: [receiptId], amount } as any);

    await check("receipt: giving an allocation back that would lift a bill's pending above its amount is 409 BALANCE_NOT_RESTORABLE, and nothing moves (receipt-reversal.service.ts:218-227)", async () => {
      const c = await company(11);
      const r = await collect(c, 5000);
      assert.deepStrictEqual(await pendings(c), [0, 5000], '4,000 off the first bill, 1,000 off the second');
      // Crafted row (no route changes a bill's amount): the second bill's amount down to its pending, so it cannot take its 1,000 back
      await prisma.customerBill.update({ where: { id: c.bills[1] }, data: { amount: 5000 } });
      let err: any;
      await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Entered twice' }).catch((e) => (err = e));
      assert.strictEqual(codeOf(err), 'BALANCE_NOT_RESTORABLE');
      assert.strictEqual(err.getStatus(), 409);
      assert.strictEqual(err.getResponse().details.billId, c.bills[1]);
      const now = await receiptOf(r.id);
      assert.deepStrictEqual([now.status, now.reversedAt, now.cashCustody], ['ACTIVE', null, r.cashCustody]);
      assert.deepStrictEqual(await pendings(c), [0, 5000], 'no bill given back, the first one rolled back with the rest');
      assert.strictEqual(await outstandingOf(c), 5000);
      assert.strictEqual(await audits(c, 'RECEIPT_REVERSED'), 0);
    });

    await check("receipt: a collector's cash handed to billing on a counter day still open is 409 RECEIPT_CASH_IN_DRAWER before anything moves or a request is recorded (never sent, or waiting for Tally); after that day's closing it reverses, out of office cash (receipt-reversal.service.ts:300-313)", async () => {
      const c = await company(12);
      const r = await collect(c, 500, 'CASH');
      assert.strictEqual(r.cashCustody, 'HELD');
      await handOver(c, r.id, 500);
      assert.strictEqual((await receiptOf(r.id)).cashCustody, 'HANDED_OVER');
      await refused(reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Collected in error' }), 'RECEIPT_CASH_IN_DRAWER');
      states.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, 'WAITING');
      await refused(reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Collected in error' }), 'RECEIPT_CASH_IN_DRAWER');
      const now = await receiptOf(r.id);
      assert.deepStrictEqual([now.status, now.cashCustody, now.tallyRequest], ['ACTIVE', 'HANDED_OVER', null], 'no request recorded');
      assert.strictEqual((await viewRow('v_tally_receipts', r.id)).cancelled, false);
      assert.strictEqual(await audits(c, 'RECEIPT_CANCEL_REQUESTED') + (await audits(c, 'RECEIPT_REVERSED')), 0);
      assert.deepStrictEqual(await pendings(c), [3500, 6000]);
      // The day closed (the handover in its drawer), the same receipt reverses: its cash comes back out of office cash
      states.delete(`${TALLY_KINDS.RECEIPT}:${r.id}`);
      const closing: any = await counter.closeCounter(c.companyId, DESK, { floatDenominations: { '500': 8 }, denominations: { '500': 1 }, notes: 'Test' } as any);
      const before = await officeBalance(c);
      await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Collected in error' });
      assert.strictEqual((await receiptOf(r.id)).status, 'REVERSED');
      assert.strictEqual(await officeBalance(c), before - 500);
      const line = await prisma.officeCashEntry.findFirstOrThrow({ where: { companyId: c.companyId, kind: 'COUNTER_CLOSING', cashOut: { gt: 0 } } });
      assert.strictEqual(line.closingId, closing.id);
      assert.deepStrictEqual(await pendings(c), [4000, 6000]);
    });

    await check("receipt: a collector's cash handed to billing between the reversal's read and its transaction (the day still open) is 409 RECEIPT_CASH_IN_DRAWER inside the transaction, and nothing moves (receipt-reversal.service.ts:266-270)", async () => {
      const c = await company(13);
      const r = await collect(c, 400, 'CASH');
      assert.strictEqual(r.cashCustody, 'HELD', 'held when the reversal reads it, so the check before the transaction lets it by');
      beforeTx.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, async () => {
        await handOver(c, r.id, 400);
      });
      await refused(reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Collected in error' }), 'RECEIPT_CASH_IN_DRAWER');
      assert.strictEqual(beforeTx.size, 0, 'the handover ran in between');
      const now = await receiptOf(r.id);
      assert.deepStrictEqual([now.status, now.reversedAt, now.cashCustody], ['ACTIVE', null, 'HANDED_OVER']);
      assert.deepStrictEqual(await pendings(c), [3600, 6000], 'the bills given back rolled back');
      assert.strictEqual(await outstandingOf(c), 9600);
      assert.strictEqual(await audits(c, 'RECEIPT_REVERSED'), 0);
      assert.strictEqual(await prisma.officeCashEntry.count({ where: { companyId: c.companyId } }), 1, 'only the opening line');
    });

    await check('receipt waiting for Tally whose cash is handed to billing between the read and the guarded request (custody as read) is 409 COLLECTION_CONFLICT, and no request is recorded (receipt-reversal.service.ts:85-89, :320-326)', async () => {
      const c = await company(14);
      const r = await collect(c, 300, 'CASH');
      assert.strictEqual(r.cashCustody, 'HELD');
      states.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, 'WAITING');
      beforeTx.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, async () => {
        await handOver(c, r.id, 300);
      });
      await refused(reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Collected in error' }), 'COLLECTION_CONFLICT');
      assert.strictEqual(beforeTx.size, 0, 'the handover ran in between');
      const now = await receiptOf(r.id);
      assert.deepStrictEqual([now.status, now.cashCustody, now.tallyRequest, now.tallyRequestedBy], ['ACTIVE', 'HANDED_OVER', null, null]);
      assert.strictEqual((await viewRow('v_tally_receipts', r.id)).cancelled, false);
      assert.strictEqual(await audits(c, 'RECEIPT_CANCEL_REQUESTED'), 0);
      // Asked again: the cash is now in today's open drawer
      await refused(reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Collected in error' }), 'RECEIPT_CASH_IN_DRAWER');
    });

    await check('receipt: the guarded reverse finding it changed since the read, and open again when it looks why (a request recorded, then withdrawn, in between), is 409 COLLECTION_CONFLICT and nothing moves; asked again it reverses (receipt-reversal.service.ts:101-103, :320-326)', async () => {
      const c = await company(15);
      const r = await collect(c, 1000);
      // The reversal's own transaction, with a change after its guarded claim of the receipt (its first receipt.updateMany), made on the
      // suite's own connection while that transaction is still open
      let afterClaim: (() => Promise<void>) | null = null;
      const bound = (target: any, p: string | symbol) => {
        const v = Reflect.get(target, p);
        return typeof v === 'function' ? v.bind(target) : v;
      };
      const hookedTx = (tx: any) =>
        new Proxy(tx, {
          get: (t, p) =>
            p !== 'receipt'
              ? bound(t, p)
              : new Proxy(t.receipt, {
                  get: (model, m) =>
                    m !== 'updateMany'
                      ? bound(model, m)
                      : async (args: any) => {
                          const result = await t.receipt.updateMany(args);
                          const change = afterClaim;
                          afterClaim = null;
                          if (change) await change();
                          return result;
                        },
                }),
        });
      const hooked: any = new Proxy(prisma, {
        get: (t, p) => (p === '$transaction' ? (fn: (tx: any) => Promise<unknown>, options?: any) => prisma.$transaction((tx) => fn(hookedTx(tx)), options) : bound(t, p)),
      });
      const racing = new ReceiptReversalService(hooked, book, receivables, tally);
      beforeTx.set(`${TALLY_KINDS.RECEIPT}:${r.id}`, async () => {
        await prisma.receipt.update({ where: { id: r.id }, data: { tallyRequest: 'CANCEL' } });
      });
      afterClaim = async () => {
        await prisma.receipt.update({ where: { id: r.id }, data: { tallyRequest: null } });
      };
      await refused(racing.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Entered twice' }), 'COLLECTION_CONFLICT');
      assert.deepStrictEqual([beforeTx.size, afterClaim], [0, null], 'both changes ran');
      const now = await receiptOf(r.id);
      assert.deepStrictEqual([now.status, now.reversedAt, now.tallyRequest], ['ACTIVE', null, null]);
      assert.deepStrictEqual(await pendings(c), [3000, 6000]);
      assert.strictEqual(await audits(c, 'RECEIPT_REVERSED'), 0);
      const again: any = await reversal.reverse(SUPERVISOR, c.companyId, r.id, { reason: 'Entered twice' });
      assert.strictEqual(again.status, 'REVERSED');
      assert.deepStrictEqual(await pendings(c), [4000, 6000]);
    });

    // ------------------------------------------------------------------ office cash
    await check('office cash: never sent reverses at once; waiting records the Cancel (view cancelled), Tally confirms once and the cash comes back once', async () => {
      const c = await company(5);
      const now: any = await office.cashToMd(c.companyId, BILLING, { sourceRequestId: key(), amount: 1000 });
      await office.reverse(c.companyId, SUPERVISOR, now.id, { sourceRequestId: key(), reason: 'Entered twice' });
      assert.strictEqual(await officeBalance(c), 5000);
      await refused(office.reverse(c.companyId, SUPERVISOR, now.id, { sourceRequestId: key(), reason: 'Again' }), 'CANCEL_FINAL');

      const v: any = await office.cashToMd(c.companyId, BILLING, { sourceRequestId: key(), amount: 700 });
      states.set(`${TALLY_KINDS.CASH_TO_MD}:${v.id}`, 'WAITING');
      const asked: any = await office.reverse(c.companyId, SUPERVISOR, v.id, { sourceRequestId: key(), reason: 'MD returned it' });
      assert.strictEqual(asked.tallyRequest, 'CANCEL');
      assert.strictEqual(await officeBalance(c), 4300, 'no cash moves on a request');
      assert.strictEqual((await viewRow('v_tally_md_vouchers', v.id)).cancelled, true);
      const confirmed = outcome(c, TALLY_KINDS.CASH_TO_MD, v.id, TALLY_OUTCOME_EVENTS.VOUCHER_CANCELLED);
      await deliver(confirmed);
      await deliver(confirmed);
      const row = await prisma.mdCashVoucher.findUniqueOrThrow({ where: { id: v.id } });
      assert.ok(row.reversedAt);
      assert.deepStrictEqual([row.tallyRequest, row.tallyCancelFinal, row.reversedBy], [null, true, SUPERVISOR.id]);
      assert.strictEqual(await officeBalance(c), 5000);
      assert.strictEqual(await audits(c, 'OFFICE_CASH_CANCEL_CONFIRMED'), 1);
      // The withdraw route of a voucher with no request
      await refused(office.withdrawRequest(c.companyId, SUPERVISOR, v.id, {}), 'NO_TALLY_REQUEST');
    });

    await check('office cash: a withdrawn request leaves the voucher as it was; Tally cancelling a voucher nobody asked about is followed', async () => {
      const c = await company(6);
      const v: any = await office.cashToMd(c.companyId, BILLING, { sourceRequestId: key(), amount: 400 });
      states.set(`${TALLY_KINDS.CASH_TO_MD}:${v.id}`, 'IN_TALLY');
      await office.reverse(c.companyId, SUPERVISOR, v.id, { sourceRequestId: key(), reason: 'Mistake' });
      await office.withdrawRequest(c.companyId, SUPERVISOR, v.id, { note: 'It was right' });
      let row = await prisma.mdCashVoucher.findUniqueOrThrow({ where: { id: v.id } });
      assert.deepStrictEqual([row.tallyRequest, row.reversedAt, row.reversalRequestId], [null, null, null]);
      assert.strictEqual((await viewRow('v_tally_md_vouchers', v.id)).cancelled, false);
      await deliver(outcome(c, TALLY_KINDS.CASH_TO_MD, v.id, TALLY_OUTCOME_EVENTS.VOUCHER_CANCELLED, { reason: 'Deleted in Tally' }));
      row = await prisma.mdCashVoucher.findUniqueOrThrow({ where: { id: v.id } });
      assert.ok(row.reversedAt, 'the ERP follows Tally');
      assert.strictEqual(row.tallyCancelFinal, true);
      assert.strictEqual(await officeBalance(c), 5000);
    });

    // ------------------------------------------------------------------ credit notes
    await check('credit note set-off waiting for Tally: held (the bills untouched), in the view and its key; Tally\'s alter applies it once', async () => {
      const c = await company(7);
      const n = await creditNote(c, 1500);
      states.set(`${TALLY_KINDS.CREDIT_NOTE}:${n.id}`, 'IN_TALLY');
      const keyBefore = (await viewRow('v_tally_credit_notes', n.id)).key;
      const asked: any = await notes.setOff(BILLING, c.companyId, n.id, { sourceRequestId: key(), amount: 1000 });
      assert.strictEqual(asked.tallyRequest, 'ALTER');
      assert.deepStrictEqual(asked.requestedAllocations.map((a: any) => Number(a.amount)), [1000]);
      assert.deepStrictEqual(await pendings(c), [4000, 6000], 'no bill moves on a request');
      const shown = await prisma.$queryRaw<any[]>`SELECT amount::float8 AS amount, source, requested FROM v_tally_credit_note_allocations WHERE doc_id = ${n.id}::uuid`;
      assert.deepStrictEqual(shown, [{ amount: 1000, source: 'SET_OFF', requested: true }]);
      const view = await viewRow('v_tally_credit_notes', n.id);
      assert.strictEqual(Number(view.on_account), 500);
      assert.notStrictEqual(view.key, keyBefore);
      await refused(notes.reverse(SUPERVISOR, 't', c.companyId, n.id, { sourceRequestId: key(), reason: 'No' }), 'TALLY_REQUEST_OPEN');

      const altered = outcome(c, TALLY_KINDS.CREDIT_NOTE, n.id, TALLY_OUTCOME_EVENTS.VOUCHER_ALTERED);
      await deliver(altered);
      await deliver(altered);
      const now = await prisma.creditNote.findUniqueOrThrow({ where: { id: n.id }, include: { allocations: true } });
      assert.deepStrictEqual([now.tallyRequest, now.onAccount.toNumber(), now.allocations.map((a) => [a.source, a.amount.toNumber()])], [null, 500, [['SET_OFF', 1000]]]);
      assert.deepStrictEqual(await pendings(c), [3000, 6000], 'the oldest bill took it, once');
      assert.strictEqual(await prisma.creditNoteRequestedAllocation.count({ where: { creditNoteId: n.id } }), 0);
      assert.strictEqual(await audits(c, 'CREDIT_NOTE_ALTER_CONFIRMED'), 1);
      // F-d: set against a bill, it cannot be reversed
      states.delete(`${TALLY_KINDS.CREDIT_NOTE}:${n.id}`);
      await refused(notes.reverse(SUPERVISOR, 't', c.companyId, n.id, { sourceRequestId: key(), reason: 'No' }), 'SET_AGAINST');
    });

    await check('credit note: a withdrawn or refused set-off drops its held bills; a never-sent set-off applies at once', async () => {
      const c = await company(8);
      const n = await creditNote(c, 800);
      states.set(`${TALLY_KINDS.CREDIT_NOTE}:${n.id}`, 'WAITING');
      await notes.setOff(BILLING, c.companyId, n.id, { sourceRequestId: key(), amount: 300 });
      await refused(notes.withdrawRequest(person(tid('usr-other'), [PERMISSIONS.CREDIT_NOTE_REVERSE]), c.companyId, n.id, {}), 'AUTH_INSUFFICIENT_PERMISSIONS');
      await notes.withdrawRequest(BILLING, c.companyId, n.id, { note: 'Wrong bill' });
      assert.strictEqual(await prisma.creditNoteRequestedAllocation.count({ where: { creditNoteId: n.id } }), 0);
      assert.strictEqual(Number((await viewRow('v_tally_credit_notes', n.id)).on_account), 800);

      await notes.setOff(BILLING, c.companyId, n.id, { sourceRequestId: key(), amount: 300 });
      await deliver(outcome(c, TALLY_KINDS.CREDIT_NOTE, n.id, TALLY_OUTCOME_EVENTS.VOUCHER_REFUSED, { reason: 'Bill not in Tally' }));
      let now = await prisma.creditNote.findUniqueOrThrow({ where: { id: n.id } });
      assert.deepStrictEqual([now.tallyRequest, now.tallyRefusal, now.onAccount.toNumber()], [null, 'Bill not in Tally', 800]);
      assert.strictEqual(await prisma.creditNoteRequestedAllocation.count({ where: { creditNoteId: n.id } }), 0);

      states.delete(`${TALLY_KINDS.CREDIT_NOTE}:${n.id}`);
      await notes.setOff(BILLING, c.companyId, n.id, { sourceRequestId: key(), amount: 300 });
      now = await prisma.creditNote.findUniqueOrThrow({ where: { id: n.id } });
      assert.deepStrictEqual([now.tallyRequest, now.onAccount.toNumber()], [null, 500]);
      assert.deepStrictEqual(await pendings(c), [3700, 6000]);
    });

    await check('credit note reverse waiting for Tally: the Cancel only (view cancelled); Tally confirms once and the credit goes', async () => {
      const c = await company(9);
      const n = await creditNote(c, 600);
      states.set(`${TALLY_KINDS.CREDIT_NOTE}:${n.id}`, 'IN_TALLY');
      const asked: any = await notes.reverse(SUPERVISOR, 't', c.companyId, n.id, { sourceRequestId: key(), reason: 'Scheme withdrawn' });
      assert.deepStrictEqual([asked.status, asked.tallyRequest], ['ISSUED', 'CANCEL']);
      assert.strictEqual((await viewRow('v_tally_credit_notes', n.id)).cancelled, true);
      assert.strictEqual(await outstandingOf(c), 9400, 'nothing moves on a request');
      const confirmed = outcome(c, TALLY_KINDS.CREDIT_NOTE, n.id, TALLY_OUTCOME_EVENTS.VOUCHER_CANCELLED);
      await deliver(confirmed);
      await deliver(confirmed);
      const now = await prisma.creditNote.findUniqueOrThrow({ where: { id: n.id } });
      assert.deepStrictEqual([now.status, now.tallyRequest, now.tallyCancelFinal, now.onAccount.toNumber(), now.reversedBy], ['REVERSED', null, true, 0, SUPERVISOR.id]);
      assert.strictEqual(await outstandingOf(c), 10000, 'the credit goes, once');
      assert.strictEqual(await audits(c, 'CREDIT_NOTE_CANCEL_CONFIRMED'), 1);
      await refused(notes.reverse(SUPERVISOR, 't', c.companyId, n.id, { sourceRequestId: key(), reason: 'Again' }), 'CANCEL_FINAL');
      // An outcome of a kind this service does not own changes nothing
      await deliver(outcome(c, 'SALES', n.id, TALLY_OUTCOME_EVENTS.VOUCHER_CANCELLED));
      await deliver(outcome(c, TALLY_KINDS.CN_REFUND, n.id, TALLY_OUTCOME_EVENTS.VOUCHER_CANCELLED));
      assert.strictEqual(await audits(c, 'CREDIT_NOTE_CANCEL_CONFIRMED'), 1);
    });
  } finally {
    for (const companyId of companies) {
      await prisma.$executeRaw`DELETE FROM bill_allocations WHERE "receiptId" IN (SELECT id FROM receipts WHERE "companyId" = ${companyId})`.catch(() => undefined);
      await prisma.$executeRaw`DELETE FROM receipt_allocations WHERE "receiptId" IN (SELECT id FROM receipts WHERE "companyId" = ${companyId})`.catch(() => undefined);
      await prisma.$executeRaw`DELETE FROM payment_components WHERE "receiptId" IN (SELECT id FROM receipts WHERE "companyId" = ${companyId})`.catch(() => undefined);
      await prisma.$executeRaw`DELETE FROM credit_note_requested_allocations WHERE "creditNoteId" IN (SELECT id FROM credit_notes WHERE "companyId" = ${companyId})`.catch(() => undefined);
      await prisma.$executeRaw`DELETE FROM credit_note_allocations WHERE "creditNoteId" IN (SELECT id FROM credit_notes WHERE "companyId" = ${companyId})`.catch(() => undefined);
      await prisma.$executeRaw`DELETE FROM office_cash_entries WHERE "companyId" = ${companyId} AND "reversesEntryId" IS NOT NULL`.catch(() => undefined);
      await prisma.officeCashEntry.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.officeCashBook.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.creditNote.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.mdCashVoucher.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.receipt.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.cashHandover.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.customerBill.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.customerAuditLog.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.counterClosing.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.counterOpening.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.customer.deleteMany({ where: { companyId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  }

  for (const [name, ok, error] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${error ? `\n      ${error}` : ''}`);
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
