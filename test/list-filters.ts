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
import { CustomersService } from '../src/modules/customers/customers.service';
import { SearchCustomersQueryDto } from '../src/modules/customers/dto/customer.dto';
import { OfficeCashEntriesQueryDto } from '../src/modules/office-cash/dto/office-cash.dto';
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
  // Office cash: GET /office-cash/petty, /cash-to-md and /contra are removed (0.2.0 step 5-13, API-CLEANUP section 4, D2-51); the
  // badge's waiting count stays, for whoever can read office cash
  {
    for (const m of ['pettyVouchers', 'mdVouchers', 'contraVouchers']) {
      assert.strictEqual((OfficeCashController.prototype as any)[m], undefined, m);
      assert.strictEqual((OfficeCashService.prototype as any)[m], undefined, m);
    }
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, OfficeCashController.prototype.pettyWaitingCount), [PERMISSIONS.OFFICE_CASH_VIEW]);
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
    // A matching customer's other receipts keep the unnumbered ones (waiting for Tally's number, 0.2.0 step 4-3): NOT alone would drop a null
    assert.deepStrictEqual(branches, [{ OR: [no] }, { customerId: 'c1', OR: [{ receiptNo: null }, { NOT: [no] }] }, { customerId: 'c2', OR: [{ receiptNo: null }, { NOT: [no] }] }]);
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
  // 0.2.0 B2: GET /customers?ids= — 1 to 100 uuids, comma separated or repeated, with the other filters, deactivated ones included
  {
    const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const { asked, prisma } = db();
    const customers = of(CustomersService, { prisma, creditStanding: { loadOpenBills: async () => new Map(), displayRules: async () => ({}) } });
    const search = async (query: object) => customers.searchCustomers('CTL', await q(SearchCustomersQueryDto, query));
    await search({ ids: `${U(1)},${U(2).toUpperCase()}`, customerType: 'HORECA', sortBy: 'currentOutstanding' });
    assert.deepStrictEqual(asked[0].args.where, { companyId: 'CTL', customerType: 'HORECA', id: { in: [U(1), U(2)] } }, 'by id: with the filters, no active filter, any order');
    const repeated = await q(SearchCustomersQueryDto, { ids: [U(3), `${U(3)},${U(4)}`] });
    assert.deepStrictEqual(repeated.ids, [U(3), U(4)], 'repeated and comma separated, without repeats');
    for (const ids of ['', 'cust-002', `${U(1)},x`, Array.from({ length: 101 }, (_, i) => U(i)).join(',')]) {
      assert.strictEqual(await code(() => q(SearchCustomersQueryDto, { ids })), 'INVALID_ID', JSON.stringify(ids).slice(0, 40));
    }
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
