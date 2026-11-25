/**
 * The list filters of 25 Nov 2026, without a database: what each route asks the database for. The plans are EXPLAINed apart.
 *
 *   npx ts-node test/list-filters.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { CreditNotesService } from '../src/modules/credit-notes/credit-notes.service';
import { CreditableInvoicesQueryDto, ListCreditNotesQueryDto } from '../src/modules/credit-notes/dto/credit-note.dto';
import { CustomerPricesService } from '../src/modules/customers/customer-prices.service';
import { PriceHistoryQueryDto } from '../src/modules/customers/dto/customer-price.dto';
import { OfficeCashEntriesQueryDto, OfficeCashVouchersQueryDto, PettyVouchersQueryDto } from '../src/modules/office-cash/dto/office-cash.dto';
import { OfficeCashController } from '../src/modules/office-cash/office-cash.controller';
import { OfficeCashService } from '../src/modules/office-cash/office-cash.service';
import { ListReceiptsQueryDto } from '../src/modules/receivables/dto/receivables.dto';
import { ReceivablesService } from '../src/modules/receivables/receivables.service';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const q = <T>(metatype: new () => T, value: object) => pipe.transform(value, { type: 'query', metatype }) as Promise<T>;
const D = (n: number) => new Prisma.Decimal(n);
const START = new Date('2026-10-31T18:30:00.000Z'); // 1 Nov 2026, IST
const END = new Date('2026-11-02T18:30:00.000Z'); // the end of 2 Nov
const NOV = { from: '2026-11-01', to: '2026-11-02' };
const code = async (run: () => Promise<unknown>) =>
  run().then(
    () => assert.fail('expected a refusal'),
    (e: any) => e.getResponse().error ?? e.message,
  );

/** Any model of the fake gives the rows of `answer` and remembers what it was asked. */
function db(answer: (model: string, args: any) => any[] = () => []) {
  const asked: { model: string; method: string; args: any }[] = [];
  const model = (name: string) => ({
    findMany: async (args: any) => (asked.push({ model: name, method: 'findMany', args }), answer(name, args)),
    count: async (args: any) => (asked.push({ model: name, method: 'count', args }), 0),
  });
  return { asked, prisma: new Proxy({} as any, { get: (_t, name: string) => model(name) }) };
}
/** A service with these parts and no other. */
const of = <T>(type: { prototype: T }, parts: object): T => Object.assign(Object.create(type.prototype as any), parts);
const staff = { namesOf: async () => new Map<string, string>() };

async function main() {
  // Office cash: the vouchers of each kind
  {
    const { asked, prisma } = db();
    const cash = of(OfficeCashService, { prisma, staff });
    await cash.pettyVouchers('CTL', await q(PettyVouchersQueryDto, { ...NOV, status: 'PAID' }));
    await cash.pettyVouchers('CTL', await q(PettyVouchersQueryDto, { status: 'PAID,REJECTED' }));
    await cash.mdVouchers('CTL', await q(OfficeCashVouchersQueryDto, NOV));
    await cash.contraVouchers('CTL', await q(OfficeCashVouchersQueryDto, {}));
    assert.deepStrictEqual(asked[0].args.where, { AND: [{ companyId: 'CTL', createdAt: { gte: START, lt: END } }, { status: 'PAID' }] });
    assert.deepStrictEqual(asked[0].args.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
    const petty = asked.filter((a) => a.model === 'pettyVoucher' && a.method === 'findMany').slice(1);
    assert.deepStrictEqual(petty.map((a) => a.args.where.AND[1]), [{ status: 'PAID' }, { status: 'REJECTED' }], 'one range per status');
    assert.deepStrictEqual(asked.find((a) => a.model === 'mdCashVoucher')!.args.where, { companyId: 'CTL', createdAt: { gte: START, lt: END } });
    assert.deepStrictEqual(asked.find((a) => a.model === 'contraVoucher')!.args.where, { companyId: 'CTL' });
    assert.strictEqual(await code(() => cash.mdVouchers('CTL', { page: 1, limit: 25, skip: 0, from: '2026-11-02', to: '2026-11-01' } as any)), 'INVALID_DATE_RANGE');
    await assert.rejects(q(OfficeCashVouchersQueryDto, { from: '2026-02-30' }));
    for (const m of ['pettyVouchers', 'mdVouchers', 'contraVouchers']) assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, (OfficeCashController.prototype as any)[m]), [PERMISSIONS.OFFICE_CASH_VIEW]);
  }
  // The book: it holds 500 now, and 100 more came in than went out after 2 Nov, so it held 400 at the end of that day
  {
    const line = (id: string, at: string, cashIn: number, cashOut: number) => ({ id, seq: BigInt(id), at: new Date(at), date: new Date(at), kind: 'OPENING', ref: 'X', cashIn: D(cashIn), cashOut: D(cashOut), narration: '', actorId: 'u', closingId: null, voucherId: null, creditNoteId: null, reversesEntryId: null });
    const sql: string[] = [];
    const prisma = {
      officeCashBook: { findUnique: async () => ({ balance: D(500) }) },
      $queryRaw: async (s: TemplateStringsArray, ...v: any[]) => {
        const statement = Prisma.sql(s, ...v).sql;
        sql.push(statement);
        if (statement.includes('SUM(')) return [{ moved: D(100) }];
        const lines = [line('2', '2026-11-02T10:00:00Z', 60, 0), line('1', '2026-11-01T10:00:00Z', 0, 10)];
        return statement.includes('(e.at, e.seq) <') ? lines.slice(1) : lines;
      },
      $transaction: async (all: Promise<unknown>[]) => Promise.all(all),
    };
    const cash = of(OfficeCashService, { prisma, staff });
    const page = await cash.entries('CTL', await q(OfficeCashEntriesQueryDto, { ...NOV, limit: 1 }));
    assert.deepStrictEqual(page.items.map((r) => r.balance), [400], 'stored less what came later');
    assert.match(sql[0], /e\.at >= \?::timestamptz AND e\.at < \?::timestamptz/);
    const next = await cash.entries('CTL', await q(OfficeCashEntriesQueryDto, { ...NOV, limit: 1, cursor: page.nextCursor! }));
    assert.strictEqual(next.items[0].balance, 340, 'the next line counts on from its cursor');
    assert.strictEqual(await code(async () => cash.entries('CTL', await q(OfficeCashEntriesQueryDto, { to: '2026-10-01', cursor: page.nextCursor! }))), 'INVALID_CURSOR');
  }
  // Credit notes by issue date
  {
    const { asked, prisma } = db();
    const notes = of(CreditNotesService, { prisma, views: async () => [] });
    const list = async (query: object) => notes.list('CTL', await q(ListCreditNotesQueryDto, query));
    await list({ issuedFrom: '2026-11-01', issuedTo: '2026-11-02', status: 'ISSUED,REVERSED', customerId: 'c1' });
    assert.deepStrictEqual(asked[0].args.where, { companyId: 'CTL', status: { in: ['ISSUED', 'REVERSED'] }, customerId: 'c1', issuedAt: { gte: START, lt: END } });
    assert.deepStrictEqual(asked[0].args.orderBy, [{ issuedAt: 'desc' }, { id: 'desc' }]);
    for (const bad of [{ sortBy: 'createdAt' }, { sortBy: 'total' }, { flag: 'OPEN' }]) assert.strictEqual(await code(() => list({ issuedFrom: '2026-11-01', ...bad })), 'SORT_NOT_SUPPORTED');
    assert.strictEqual(await code(() => list({ issuedFrom: '2026-11-02', issuedTo: '2026-11-01' })), 'INVALID_DATE_RANGE');
    await assert.rejects(q(ListCreditNotesQueryDto, { issuedFrom: 'soon' }));
  }
  // Receipts: the numbers, then each matching customer's other receipts
  {
    let customers = ['c1', 'c2'];
    const { asked, prisma } = db((model) => (model === 'customer' ? customers.map((id) => ({ id })) : []));
    const receipts = of(ReceivablesService, { prisma, receiptRows: async () => [] });
    const list = async (query: object) => receipts.listReceipts('CTL', await q(ListReceiptsQueryDto, query));
    await list({ search: 'ab_' });
    const no = { receiptNo: { contains: 'ab\\_', mode: 'insensitive' } };
    const branches = asked.filter((a) => a.model === 'receipt' && a.method === 'findMany').map((a) => a.args.where.AND[1]);
    assert.deepStrictEqual(branches, [{ OR: [no] }, { customerId: 'c1', NOT: [no] }, { customerId: 'c2', NOT: [no] }]);
    customers = Array.from({ length: 21 }, (_, i) => `c${i}`);
    assert.strictEqual(await code(() => list({ search: 'a' })), 'SEARCH_TOO_BROAD');
    await list({ search: 'a', from: '2026-11-01' });
    await list({ search: 'a', customerId: 'c1' });
    assert.strictEqual(await code(() => list({ search: 'a', sortBy: 'receiptNo' })), 'SORT_NOT_SUPPORTED');
  }
  // Invoices that can take a note
  {
    const said: [string, unknown[]][] = [];
    const orders = of(OrderReaderService, { query: async (sql: string, params: unknown[]) => (said.push([sql, params]), []) });
    const none = { findMany: async () => [], groupBy: async () => [] };
    const notes = of(CreditNotesService, { orders, prisma: { creditNote: none, receipt: none, customerBill: none, customer: none } });
    await notes.invoices('CTL', await q(CreditableInvoicesQueryDto, { ...NOV, customerId: 'c1', search: 'x' }));
    assert.match(said[0][0], /ILIKE \$2\) AND customer_id = \$3 AND invoiced_at >= \$4::timestamptz AND invoiced_at < \$5::timestamptz ORDER BY invoiced_at DESC NULLS LAST, order_id DESC LIMIT \$6 OFFSET \$7/);
    assert.deepStrictEqual(said[0][1].slice(0, 3), ['CTL', '%x%', 'c1']);
    assert.strictEqual(await code(async () => notes.invoices('CTL', await q(CreditableInvoicesQueryDto, { from: '2026-11-02', to: '2026-11-01' }))), 'INVALID_DATE_RANGE');
  }
  // A customer's price history
  {
    const { asked, prisma } = db();
    const prices = of(CustomerPricesService, { prisma, staff, findCustomer: async () => ({}), inventory: { findCatalogItems: async () => new Map() } });
    await prices.history('CTL', 'c1', await q(PriceHistoryQueryDto, NOV));
    assert.deepStrictEqual(asked[0].args.where, { companyId: 'CTL', customerId: 'c1', changedAt: { gte: START, lt: END } });
  }
  console.log('list-filters: all passed');
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
