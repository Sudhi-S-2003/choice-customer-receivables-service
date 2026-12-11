/**
 * 0.2.0 piece 6 on a real PostgreSQL, small: a collection's request key (F7) and cash against the counter's close (F11).
 *  - F7: a collection sent again with its sourceRequestId answers the receipt already made (one receipt, the bills settled
 *    once); five at once with one id make one; the id on another payment is 409 REQUEST_KEY_REUSED.
 *  - F11: desk cash after the close is 409 COUNTER_ALREADY_CLOSED, UPI is not; a counter sale's cash the same; and cash racing
 *    the close is either in that closing or refused, never in no closing.
 *  - B14 and D2-48: a receipt keeps the balances it left (each bill's and the customer's), and its PDF is drawn from them,
 *    frozen; another book's receipt is not found; the statement of account adds up to the open bills.
 *
 * Throwaway databases only (run-db-suite.sh migrates it): rows under made-up companies, removed afterwards.
 *   DESK_CASH_TEST_DATABASE_URL=<url> npx ts-node test/desk-cash-db.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { dec } from '../src/common/utils/money.util';
import { businessToday, toDbDate } from '../src/common/utils/date.util';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { CounterService } from '../src/modules/counter/counter.service';
import { CreditStandingService } from '../src/modules/customers/credit-standing.service';
import { OfficeCashBookService } from '../src/modules/office-cash/office-cash-book.service';
import { ReceiptLedgerService } from '../src/modules/receivables/receipt-ledger.service';
import { ReceivablesService } from '../src/modules/receivables/receivables.service';
import { ReceivablesDocumentsService } from '../src/modules/documents/receivables-documents.service';
import { seedId } from '../prisma/seed-ids';

// Who numbers each series (0.2.0 step 4-3): the ERP, so receipts, credit notes and office cash vouchers are minted as before
const ERP_NUMBERING: any = { numberedBy: async () => 'ERP' };

Logger.overrideLogger(false);

const url = process.env.DESK_CASH_TEST_DATABASE_URL;
if (!url || !/(throwaway|test|scratch)/i.test(new URL(url).pathname) || (new URL(url).port || '5432') === '5432') {
  console.error('Refused: give a throwaway database (its name says throwaway or test) on a port other than 5432.');
  process.exit(2);
}
const tid = (name: string): string => seedId(`test:desk-cash:${name}`);
const person = (id: string, permissions: string[]): RequestUser => ({ id, code: id, name: id, email: `${id}@x`, roleId: 'R', roleCode: 'R', roleName: 'R', permissions, sessionId: 's', companies: [] }) as any;
const DESK = person(tid('usr-desk'), [PERMISSIONS.CASH_DESK_RECONCILE, PERMISSIONS.CASH_DESK_CLOSE]);
const SETTINGS = { warnPct: 80, overdueGraceDays: 30, changeFloat: dec(4000), creditNoteLimit: dec(5000), pettyCashLimit: dec(2000), officeCashLedger: 'OFFICE', mdCashLedger: 'MD', companyStateCode: '32' };
const codeOf = (e: any) => e?.getResponse?.().error ?? String(e?.message ?? e);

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
  const settings: any = { getSettings: async () => SETTINGS, creditRulesForDisplay: async () => ({ warnPct: 80, overdueGraceDays: 30 }) };
  const staff: any = { namesOf: async () => new Map() };
  const ledger = new ReceiptLedgerService(outbox);
  const standing = new CreditStandingService(prisma as any, outbox, settings);
  const orders = new Map<string, any>();
  const orderReader: any = { ordersOf: async (ids: string[]) => new Map(ids.filter((i) => orders.has(i)).map((i) => [i, orders.get(i)])) };
  const receivables = new ReceivablesService(prisma as any, ledger, standing, {} as any, orderReader, staff, ERP_NUMBERING);
  const book = new OfficeCashBookService(outbox);
  const counter = new CounterService(prisma as any, outbox, settings, {} as any, {} as any, { counterPayments: async () => [] } as any, staff, book);
  const run = Date.now().toString(36);
  const companies: string[] = [];

  /** A made-up company with an open counter and one customer owing ₹10,000 on two bills. */
  const company = async (n: number) => {
    const companyId = `DC${run}${n}`.slice(0, 20);
    companies.push(companyId);
    const customerId = tid(`cust-${run}-${n}`);
    await prisma.customer.create({
      data: {
        id: customerId, companyId, code: `DC-${run}-${n}`, name: 'Desk cash test customer', customerType: 'HORECA' as any, address: 'A', area: 'B', pincode: '695001',
        distanceKm: 1, phone: '9000000000', stateCode: '32', creditLimit: 50000, currentOutstanding: 10000, creditDays: 30,
      } as any,
    });
    const today = toDbDate(businessToday());
    for (const [i, amount] of [[1, 4000], [2, 6000]] as const) {
      await prisma.customerBill.create({ data: { companyId, customerId, ref: `DC-${run}-${n}-${i}`, billDate: today, dueDate: today, amount, pending: amount } as any });
    }
    await prisma.counterOpening.create({ data: { companyId, date: today, counterId: 'COUNTER-01', changeFloat: dec(4000), denominations: { '500': 8 }, openedBy: DESK.id } });
    return { companyId, customerId };
  };
  const collect = (c: { companyId: string; customerId: string }, amount: number, mode: 'CASH' | 'UPI' = 'CASH', sourceRequestId?: string) =>
    receivables.recordCollection(DESK, c.companyId, { customerId: c.customerId, allocation: 'OLDEST_FIRST', components: [{ mode, amount, ...(mode === 'UPI' ? { reference: `UTR${Date.now()}` } : {}) }], ...(sourceRequestId ? { sourceRequestId } : {}) } as any);
  const close = (companyId: string) => counter.closeCounter(companyId, DESK, { floatDenominations: { '500': 8 }, denominations: { '500': 1 }, notes: 'Test' } as any);
  const pendingOf = async (customerId: string) => (await prisma.customerBill.aggregate({ where: { customerId }, _sum: { pending: true } }))._sum.pending!.toNumber();

  try {
    await check('F7: the same collection sent again answers the first receipt; the bills are settled once', async () => {
      const c = await company(1);
      const first: any = await collect(c, 1500, 'UPI', 'form-1');
      const again: any = await collect(c, 1500, 'UPI', 'form-1');
      assert.strictEqual(again.receipt.receiptNo, first.receipt.receiptNo);
      assert.strictEqual(await prisma.receipt.count({ where: { companyId: c.companyId } }), 1);
      assert.strictEqual(await pendingOf(c.customerId), 8500);
      await assert.rejects(collect(c, 900, 'UPI', 'form-1'), (e) => codeOf(e) === 'REQUEST_KEY_REUSED', 'the id on another amount');
    });

    await check('F7: five at once with one id make one receipt, and every answer names it', async () => {
      const c = await company(2);
      const answers = await Promise.allSettled(Array.from({ length: 5 }, () => collect(c, 2000, 'UPI', 'form-burst')));
      const ok = answers.filter((a): a is PromiseFulfilledResult<any> => a.status === 'fulfilled').map((a) => a.value.receipt.receiptNo);
      assert.strictEqual(ok.length, 5, JSON.stringify(answers.map((a) => (a.status === 'rejected' ? codeOf(a.reason) : 'ok'))));
      assert.strictEqual(new Set(ok).size, 1);
      assert.strictEqual(await prisma.receipt.count({ where: { companyId: c.companyId } }), 1);
      assert.strictEqual(await pendingOf(c.customerId), 8000);
    });

    await check('C2: a receipt keeps the customer it was made for; a later rename of the customer does not change it', async () => {
      const c = await company(7);
      const first: any = await collect(c, 500, 'UPI', 'form-c2');
      await prisma.customer.update({ where: { id: c.customerId }, data: { name: 'Renamed later', gstin: '32AAAAA0000A1Z5' } });
      const row: any = await receivables.getReceipt(c.companyId, first.receipt.id);
      assert.strictEqual(row.customer.name, 'Desk cash test customer');
      assert.strictEqual(row.customer.gstin, null);
      assert.strictEqual(row.customer.id, c.customerId, 'what was not frozen comes from the live row');
    });

    await check('F11: after the close, desk cash is refused and UPI is not; a counter sale\'s cash the same', async () => {
      const c = await company(3);
      await collect(c, 500);
      const closing: any = await close(c.companyId);
      assert.strictEqual(closing.cashCollections, 500, 'the cash before the close is in it');
      await assert.rejects(collect(c, 300), (e) => codeOf(e) === 'COUNTER_ALREADY_CLOSED');
      await collect(c, 300, 'UPI');
      const sale = (orderId: string, mode: 'CASH' | 'UPI') =>
        receivables.recordCounterSale(DESK, c.companyId, { orderId, customerId: c.customerId, amount: 200, components: [{ mode, amount: 200, ...(mode === 'UPI' ? { reference: 'UTR1' } : {}) }] } as any);
      orders.set(tid(`ord-${run}-cash`), { companyId: c.companyId, customerId: c.customerId, grandTotal: dec(200) });
      orders.set(tid(`ord-${run}-upi`), { companyId: c.companyId, customerId: c.customerId, grandTotal: dec(200) });
      await assert.rejects(sale(tid(`ord-${run}-cash`), 'CASH'), (e) => codeOf(e) === 'COUNTER_ALREADY_CLOSED');
      await sale(tid(`ord-${run}-upi`), 'UPI');
    });

    await check('F11: desk cash racing the close (6 rounds): each receipt is in that closing or refused, never in no closing', async () => {
      for (let round = 0; round < 6; round += 1) {
        const c = await company(10 + round);
        const outcomes = await Promise.allSettled([collect(c, 100), collect(c, 200), close(c.companyId), collect(c, 300)]);
        for (const o of outcomes) if (o.status === 'rejected') assert.strictEqual(codeOf(o.reason), 'COUNTER_ALREADY_CLOSED', String(o.reason));
        const closing = await prisma.counterClosing.findFirstOrThrow({ where: { companyId: c.companyId } });
        const deskCash = await prisma.receipt.aggregate({ where: { companyId: c.companyId, context: 'COLLECTION', cashCustody: 'DESK' }, _sum: { cashAmount: true } });
        assert.strictEqual(dec(closing.cashCollections).toNumber(), dec(deskCash._sum.cashAmount ?? 0).toNumber(), `round ${round}: the closing has exactly the desk cash recorded`);
      }
    });
    await check('B14 and D2-48: the receipt PDF shows the balances the receipt left, frozen; a receipt of another book is not found', async () => {
      const c = await company(20);
      const sent: { docType: string; request: any }[] = [];
      const render: any = { render: async (docType: string, request: any) => (sent.push({ docType, request }), { pdf: Buffer.from('%PDF-'), fileName: 'x.pdf', pages: 1 }) };
      const seller = { name: 'Test seller', address: null, city: null, pincode: null, stateCode: '32', gstin: null, pan: null, phone: null, email: null, fssai: null };
      const documents = new ReceivablesDocumentsService(prisma as any, { sellerOf: async () => seller } as any, orderReader, staff, render);
      const first: any = await collect(c, 5000, 'UPI', 'form-b14');
      await documents.receiptPdf(c.companyId, first.receipt.id);
      const data = sent[0].request.data;
      assert.strictEqual(sent[0].docType, 'receipt');
      assert.strictEqual(data.receiptNo, first.receipt.receiptNo);
      assert.strictEqual(data.total, 5000);
      assert.strictEqual(data.outstandingAfter, 5000, 'the customer owed 10,000 and paid 5,000');
      assert.deepStrictEqual(data.bills.map((b: any) => [b.applied, b.balanceAfter]), [[4000, 0], [1000, 5000]], 'oldest first: the first settled, the second part-paid');
      assert.strictEqual(data.tenders[0].mode, 'UPI');
      assert.ok(data.tenders[0].reference, 'the UTR prints (B12)');
      assert.strictEqual(data.customer.name, 'Desk cash test customer');
      // A later receipt moves the balances; the first receipt still prints what it left
      await collect(c, 1000, 'UPI', 'form-b14-2');
      await documents.receiptPdf(c.companyId, first.receipt.id);
      assert.strictEqual(sent[1].request.data.outstandingAfter, 5000);
      assert.deepStrictEqual(sent[1].request.data.bills.map((b: any) => b.balanceAfter), [0, 5000]);
      await assert.rejects(documents.receiptPdf('OTHERBOOK', first.receipt.id), (e) => codeOf(e) === 'RECEIPT_NOT_FOUND');
      // The statement of account for today: the two bills and the two receipts, ending at what is still open
      const today = businessToday();
      await documents.statementPdf(c.companyId, c.customerId, 'ACCOUNT', today, today);
      const st = sent[2].request.data;
      assert.strictEqual(sent[2].docType, 'statement');
      assert.strictEqual(st.opening, 0);
      assert.strictEqual(st.closing, 4000);
      assert.strictEqual(st.lines.length, 5, 'two bills, and a line for each bill a receipt touched (2 + 1)');
      assert.strictEqual(st.bills.reduce((sum: number, b: any) => sum + b.pending, 0), 4000, 'the closing balance is the open bills');
      assert.strictEqual(sent[2].request.docId, `${c.customerId}:ACCOUNT:${today}:${today}`);
      await assert.rejects(documents.statementPdf('OTHERBOOK', c.customerId, 'OPEN_BILLS'), (e) => codeOf(e) === 'CUSTOMER_NOT_FOUND');
      await assert.rejects(documents.statementPdf(c.companyId, c.customerId, 'ACCOUNT', today, '2099-01-01'), (e) => codeOf(e) === 'RANGE_TOO_LARGE');
      // One day to 366, both dates counted (test review, 12 Dec 2026: 367 were let through): 366 days drawn, 367 refused, to before from refused
      const back = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
      await documents.statementPdf(c.companyId, c.customerId, 'ACCOUNT', back(365), today);
      assert.strictEqual(sent[sent.length - 1].request.docId, `${c.customerId}:ACCOUNT:${back(365)}:${today}`, '366 days are drawn');
      await assert.rejects(documents.statementPdf(c.companyId, c.customerId, 'ACCOUNT', back(366), today), (e) => codeOf(e) === 'RANGE_TOO_LARGE');
      await assert.rejects(documents.statementPdf(c.companyId, c.customerId, 'ACCOUNT', today, back(1)), (e) => codeOf(e) === 'RANGE_TOO_LARGE');
    });
  } finally {
    for (const companyId of companies) {
      await prisma.$executeRaw`DELETE FROM bill_allocations WHERE "receiptId" IN (SELECT id FROM receipts WHERE "companyId" = ${companyId})`.catch(() => undefined);
      await prisma.$executeRaw`DELETE FROM receipt_allocations WHERE "receiptId" IN (SELECT id FROM receipts WHERE "companyId" = ${companyId})`.catch(() => undefined);
      await prisma.$executeRaw`DELETE FROM payment_components WHERE "receiptId" IN (SELECT id FROM receipts WHERE "companyId" = ${companyId})`.catch(() => undefined);
      await prisma.receipt.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.customerBill.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.customerAuditLog.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.counterClosing.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.counterOpening.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.officeCashEntry.deleteMany({ where: { companyId } }).catch(() => undefined);
      await prisma.officeCashBook.deleteMany({ where: { companyId } }).catch(() => undefined);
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
