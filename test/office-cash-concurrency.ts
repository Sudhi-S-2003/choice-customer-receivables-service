/**
 * Many requests draw on the office cash book together, on a real PostgreSQL: it never goes below zero, and the stored balance,
 * the lines and the numbers all agree. This proves the SQL the in-process exercise can only assume.
 *
 * Throwaway databases only. It writes rows under its own made-up company and removes them afterwards, and it refuses port 5432
 * and any database whose name does not say it is throwaway. Migrate it first:
 *
 *   CUSTOMER_DATABASE_URL=<url> npx prisma migrate deploy
 *   OFFICE_CASH_TEST_DATABASE_URL=<url> npx ts-node test/office-cash-concurrency.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { dec } from '../src/common/utils/money.util';
import { businessToday, toDbDate } from '../src/common/utils/date.util';
import { documentNumberYear } from '../src/common/utils/document-sequence.util';
import { ERROR_CODES } from '../src/common/constants/business.constants';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { CounterService } from '../src/modules/counter/counter.service';
import { OfficeCashBookService } from '../src/modules/office-cash/office-cash-book.service';
import { OfficeCashService } from '../src/modules/office-cash/office-cash.service';

// Who numbers each series (0.2.0 step 4-3): the ERP, so receipts, credit notes and office cash vouchers are minted as before
const ERP_NUMBERING: any = { numberedBy: async () => 'ERP' };

Logger.overrideLogger(false);

const url = process.env.OFFICE_CASH_TEST_DATABASE_URL;
const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;

function refuseUnsafeDatabase() {
  if (!url) {
    console.error('Set OFFICE_CASH_TEST_DATABASE_URL to a throwaway database.');
    process.exit(2);
  }
  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  if ((parsed.port || '5432') === '5432') {
    console.error('Refused: this test never runs against port 5432.');
    process.exit(2);
  }
  if (!THROWAWAY.test(database) && !THROWAWAY.test(parsed.searchParams.get('schema') ?? '') && process.env.OFFICE_CASH_TEST_I_MEAN_IT !== database) {
    console.error(`Refused: "${database}" does not look like a throwaway database. Name it with scratch, throwaway, tmp, temp or test, or set OFFICE_CASH_TEST_I_MEAN_IT to its name.`);
    process.exit(2);
  }
}

const results: { name: string; ok: boolean; error?: string }[] = [];

async function check(name: string, run: () => Promise<unknown>) {
  try {
    await run();
    results.push({ name, ok: true });
  } catch (err: any) {
    results.push({ name, ok: false, error: err?.message ?? String(err) });
  }
}

const person = (id: string, permissions: string[]): RequestUser => ({ id, code: id, name: id, email: `${id}@x`, roleId: 'R', roleCode: 'R', roleName: 'R', permissions, sessionId: 's', companies: [] });
const BILLING = person('usr-test-billing', [PERMISSIONS.OFFICE_CASH_MD_PAYOUT, PERMISSIONS.OFFICE_CASH_CONTRA, PERMISSIONS.PETTY_CASH_RAISE]);
const SUPERVISOR = person('usr-test-supervisor', ['*']);

const SETTINGS = { warnPct: 80, overdueGraceDays: 30, changeFloat: dec(4000), creditNoteLimit: dec(5000), pettyCashLimit: dec(2000), officeCashLedger: 'CASH IN HAND - OFFICE', mdCashLedger: 'CASH TAKEN BY MD' };

async function main() {
  refuseUnsafeDatabase();
  const prisma = new PrismaClient({ datasources: { db: { url: url! } } });
  const settings: any = { getSettings: async () => SETTINGS };
  const staff: any = { namesOf: async () => new Map() };
  const book = new OfficeCashBookService(new OutboxService());
  const office = new OfficeCashService(prisma as any, book, settings, staff, new OutboxService(), undefined, ERP_NUMBERING);
  const run = Date.now().toString(36);
  const fy = documentNumberYear();
  const companies: string[] = [];
  let keys = 0;

  /** A fresh book under a company no real row can belong to. */
  const newCompany = async (opening: number) => {
    const companyId = `CTEST${run}${companies.length}`;
    companies.push(companyId);
    await prisma.$transaction((tx) => book.receive(tx, { companyId, kind: 'OPENING', ref: 'OPENING', amount: opening, narration: 'Concurrency test', actorId: BILLING.id }));
    return companyId;
  };
  const key = () => `conc-${run}-${++keys}`;

  const reconcile = async (companyId: string) => {
    const stored = await book.balance(prisma, companyId);
    const rows = await prisma.$queryRaw<{ sum: Prisma.Decimal; lowest: Prisma.Decimal }[]>`
      SELECT COALESCE(SUM(line), 0) AS sum, COALESCE(MIN(running), 0) AS lowest
        FROM (
          SELECT e."cashIn" - e."cashOut" AS line, SUM(e."cashIn" - e."cashOut") OVER (ORDER BY e.at, e.seq) AS running
            FROM office_cash_entries e WHERE e."companyId" = ${companyId}
        ) t`;
    assert.ok(dec(rows[0].sum).equals(stored), `lines add up to ${rows[0].sum} but the book says ${stored}`);
    assert.ok(dec(rows[0].lowest).gte(0), `the running balance went to ${rows[0].lowest}`);
    assert.ok(stored.gte(0), `the book holds ${stored}`);
    return stored;
  };

  // A slow machine can time a transaction out (P2028, 503 SERVICE_BUSY to a caller). It rolled back, so do what a caller does: send it again.
  let timeouts = 0;
  const retrying = async (job: () => Promise<unknown>, tries = 8): Promise<unknown> => {
    try {
      return await job();
    } catch (err: any) {
      if (err?.code !== 'P2028' || tries <= 1) throw err;
      timeouts += 1;
      return retrying(job, tries - 1);
    }
  };
  const settle = async (jobs: (() => Promise<unknown>)[]) => {
    const settled = await Promise.allSettled(jobs.map((j) => retrying(j)));
    const ok = settled.filter((s) => s.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const refused = settled.filter((s) => s.status === 'rejected') as PromiseRejectedResult[];
    return { ok: ok.map((s) => s.value), refused: refused.map((s) => s.reason) };
  };
  const codeOf = (err: any) => err?.getResponse?.()?.error ?? err?.code ?? err?.message;

  await check('50 draws of 100 on a book of 1,000: exactly 10 go through, 40 get OFFICE_CASH_SHORT, the book ends at zero', async () => {
    const companyId = await newCompany(1000);
    const { ok, refused } = await settle(Array.from({ length: 50 }, () => () => office.cashToMd(companyId, BILLING, { sourceRequestId: key(), amount: 100 })));
    assert.strictEqual(ok.length, 10);
    assert.strictEqual(refused.length, 40);
    for (const err of refused) assert.strictEqual(codeOf(err), ERROR_CODES.OFFICE_CASH_SHORT, String(err));
    const stored = await reconcile(companyId);
    assert.ok(stored.equals(0));
    // The refused requests rolled back, so the numbers run 1..10 with no gap and no repeat
    const numbers = ok.map((v) => v.voucherNo).sort();
    assert.deepStrictEqual(numbers, Array.from({ length: 10 }, (_, i) => `CMD-${String(i + 1).padStart(5, '0')}/${fy}`));
  });

  await check('payments and receipts at once, of every kind: never below zero, and the lines reconcile', async () => {
    const companyId = await newCompany(5000);
    const bank = await prisma.bankAccount.create({ data: { companyId, name: `Test Bank ${run}` } });
    const head = await prisma.expenseHead.create({ data: { companyId, name: `Test Head ${run}` } });
    const jobs: (() => Promise<unknown>)[] = [];
    for (let i = 0; i < 80; i++) {
      const amount = 50 + (i % 7) * 25;
      if (i % 4 === 0) jobs.push(() => office.cashToMd(companyId, BILLING, { sourceRequestId: key(), amount }));
      if (i % 4 === 1) jobs.push(() => office.raisePetty(companyId, BILLING, { sourceRequestId: key(), headId: head.id, paidTo: 'Crew', amount }));
      if (i % 4 === 2) jobs.push(() => office.recordContra(companyId, BILLING, { sourceRequestId: key(), type: 'DEPOSIT', amount, toBankId: bank.id }));
      if (i % 4 === 3) jobs.push(() => office.recordContra(companyId, BILLING, { sourceRequestId: key(), type: 'WITHDRAWAL', amount, fromBankId: bank.id }));
    }
    const { refused } = await settle(jobs);
    for (const err of refused) assert.strictEqual(codeOf(err), ERROR_CODES.OFFICE_CASH_SHORT, String(err));
    await reconcile(companyId);
  });

  await check('the same key 20 times at once: one voucher, one line, every caller gets it', async () => {
    const companyId = await newCompany(1000);
    const k = key();
    const { ok, refused } = await settle(Array.from({ length: 20 }, () => () => office.cashToMd(companyId, BILLING, { sourceRequestId: k, amount: 100 })));
    assert.strictEqual(refused.length, 0, refused.map(String).join('; '));
    assert.strictEqual(new Set(ok.map((v) => v.id)).size, 1);
    assert.strictEqual(await prisma.mdCashVoucher.count({ where: { companyId } }), 1);
    const stored = await reconcile(companyId);
    assert.ok(stored.equals(900));
  });

  await check('20 reversals of one voucher at once: the cash comes back once', async () => {
    const companyId = await newCompany(1000);
    const v = await office.cashToMd(companyId, BILLING, { sourceRequestId: key(), amount: 400 });
    const { ok, refused } = await settle(Array.from({ length: 20 }, () => () => office.reverse(companyId, SUPERVISOR, v.id, { sourceRequestId: key(), reason: 'Test' })));
    assert.strictEqual(ok.length, 1);
    for (const err of refused) assert.strictEqual(codeOf(err), ERROR_CODES.CANCEL_FINAL, String(err));
    const stored = await reconcile(companyId);
    assert.ok(stored.equals(1000));
  });

  await check('10 approvals of one voucher at once: it is paid once', async () => {
    const companyId = await newCompany(10000);
    const head = await prisma.expenseHead.create({ data: { companyId, name: `Test Head ${run}` } });
    const v = await office.raisePetty(companyId, BILLING, { sourceRequestId: key(), headId: head.id, paidTo: 'Painter', amount: 3000 });
    const { ok, refused } = await settle(Array.from({ length: 10 }, () => () => office.approvePetty(companyId, SUPERVISOR, v.id, { sourceRequestId: key() })));
    assert.strictEqual(ok.length, 1);
    for (const err of refused) assert.strictEqual(codeOf(err), ERROR_CODES.INVALID_STATE, String(err));
    const stored = await reconcile(companyId);
    assert.ok(stored.equals(7000));
  });

  await check('the database itself refuses a negative balance, whatever the code does', async () => {
    const companyId = await newCompany(10);
    await assert.rejects(() => prisma.$executeRaw`UPDATE office_cash_books SET balance = balance - 11 WHERE "companyId" = ${companyId}`, /office_cash_books_balance_non_negative|23514/);
    const stored = await book.balance(prisma, companyId);
    assert.ok(stored.equals(10));
  });

  await check('a bank name twice at once, in either case: one row, the others get DUPLICATE_NAME', async () => {
    const companyId = await newCompany(10);
    const { ok, refused } = await settle(
      Array.from({ length: 6 }, (_, i) => () => office.saveBank(companyId, SUPERVISOR, { sourceRequestId: key(), name: i % 2 ? 'Same Bank' : 'SAME BANK' })),
    );
    assert.strictEqual(ok.length, 1);
    for (const err of refused) assert.strictEqual(codeOf(err), ERROR_CODES.DUPLICATE_NAME, String(err));
    const k = key();
    const again = await settle(Array.from({ length: 6 }, () => () => office.saveBank(companyId, SUPERVISOR, { sourceRequestId: k, name: 'Retry Bank' })));
    assert.strictEqual(again.refused.length, 0, again.refused.map(String).join('; '));
    assert.strictEqual(new Set(again.ok.map((b: any) => b.id)).size, 1);
  });

  await check('GET /office-cash on real SQL: rows newest first with a running balance, in one snapshot', async () => {
    const companyId = await newCompany(1000);
    const v = await office.cashToMd(companyId, BILLING, { sourceRequestId: key(), amount: 100 });
    await office.reverse(companyId, SUPERVISOR, v.id, { sourceRequestId: key(), reason: 'Test' });
    const o: any = await office.overview(companyId);
    assert.strictEqual(o.balance, 1000);
    assert.deepStrictEqual(o.rows.map((r: any) => [r.kind, r.cashIn, r.cashOut, r.balance]), [
      ['CASH_TO_MD', 100, 0, 1000],
      ['CASH_TO_MD', 0, 100, 900],
      ['OPENING', 1000, 0, 1000],
    ]);
    assert.strictEqual(o.rows[0].reversesEntryId, o.rows[1].id);
    assert.strictEqual(o.entries, 3);
    assert.strictEqual(o.mdVouchers[0].voucherNo, v.voucherNo);
    assert.ok(o.mdVouchers[0].reversedAt);
  });

  await check('a re-import of the opening on real SQL: replaced ahead of the book, or refused if too much was paid out', async () => {
    const companyId = await newCompany(1);
    await prisma.$transaction((tx) => book.replaceOpening(tx, companyId, BILLING.id, '2026-11-01', [{ account: 'CASH', amount: dec(1000) }]));
    await office.cashToMd(companyId, BILLING, { sourceRequestId: key(), amount: 400 });
    await assert.rejects(() => prisma.$transaction((tx) => book.replaceOpening(tx, companyId, BILLING.id, '2026-11-01', [{ account: 'CASH', amount: dec(399) }])), /already paid out/);
    await prisma.$transaction((tx) => book.replaceOpening(tx, companyId, BILLING.id, '2026-11-01', [{ account: 'CASH', amount: dec(500) }]));
    const stored = await reconcile(companyId);
    assert.ok(stored.equals(100));
    const first = await prisma.officeCashEntry.findFirst({ where: { companyId }, orderBy: [{ at: 'asc' }, { seq: 'asc' }] });
    assert.strictEqual(first!.kind, 'OPENING');
    assert.strictEqual(await prisma.officeCashEntry.count({ where: { companyId, kind: 'OPENING' } }), 1);
  });

  await check('10 closings of one day at once: one closing, and its cash reaches the book once', async () => {
    const companyId = await newCompany(1000);
    const procurement: any = { counterPayments: async () => [] };
    const counter = new CounterService(prisma as any, new OutboxService(), settings, {} as any, {} as any, procurement, staff, book);
    const closer = person('usr-test-billing', [PERMISSIONS.CASH_DESK_RECONCILE, PERMISSIONS.CASH_DESK_CLOSE]);
    await prisma.counterOpening.create({ data: { companyId, date: toDbDate(businessToday()), counterId: 'COUNTER-01', changeFloat: dec(4000), denominations: { '500': 8 }, openedBy: closer.id } });
    const { ok, refused } = await settle(
      Array.from({ length: 10 }, () => () => counter.closeCounter(companyId, closer, { floatDenominations: { '500': 8 }, denominations: { '500': 1 }, notes: 'Test' })),
    );
    assert.strictEqual(ok.length, 1);
    for (const err of refused) assert.strictEqual(codeOf(err), ERROR_CODES.COUNTER_ALREADY_CLOSED, String(err));
    assert.strictEqual(ok[0].cashToOffice, 500);
    const stored = await reconcile(companyId);
    assert.ok(stored.equals(1500));
    assert.strictEqual(await prisma.officeCashEntry.count({ where: { companyId, kind: 'COUNTER_CLOSING' } }), 1);
  });

  // Only this run's made-up companies
  for (const companyId of companies) {
    await prisma.counterClosing.deleteMany({ where: { companyId } });
    await prisma.counterOpening.deleteMany({ where: { companyId } });
    await prisma.pettyVoucher.deleteMany({ where: { companyId } });
    await prisma.contraVoucher.deleteMany({ where: { companyId } });
    await prisma.mdCashVoucher.deleteMany({ where: { companyId } });
    await prisma.expenseHead.deleteMany({ where: { companyId } });
    await prisma.bankAccount.deleteMany({ where: { companyId } });
    await prisma.customerAuditLog.deleteMany({ where: { companyId } });
    await prisma.$executeRaw`DELETE FROM outbox_events WHERE value->>'companyId' = ${companyId}`;
    await prisma.$executeRaw`DELETE FROM office_cash_entries WHERE "companyId" = ${companyId} AND "reversesEntryId" IS NOT NULL`;
    await prisma.officeCashEntry.deleteMany({ where: { companyId } });
    await prisma.officeCashBook.deleteMany({ where: { companyId } });
    await prisma.$executeRaw`DELETE FROM document_sequences WHERE key LIKE ${`%:${companyId}:%`}`;
  }
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? `\n      ${r.error}` : ''}`);
  if (timeouts) console.log(`${timeouts} timed out and were sent again`);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
