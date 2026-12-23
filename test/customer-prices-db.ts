/**
 * A customer's prices, its wider rules and the price jobs (P6e) on a real PostgreSQL, a handful of rows each: prices typed one at a
 * time, many at once with their versions, by a file; a percentage; a rule's prices written by the jobs; a base price change (the rows
 * follow, a typed one does not); a rule's start and end; a new item; a level's fallback; two workers. Inventory is a fake reader.
 *
 * Throwaway databases only: this applies the migration and deletes every row.
 *
 *   PRICES_TEST_DATABASE_URL=<url> npx ts-node test/customer-prices-db.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger, ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { KAFKA_EVENTS } from '../src/common/constants/business.constants';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { addDays, businessToday, toDbDate } from '../src/common/utils/date.util';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { CustomerPriceEventsConsumer } from '../src/modules/customers/customer-price-events.consumer';
import { CustomerPriceJobsService } from '../src/modules/customers/customer-price-jobs.service';
import { CustomerPriceRulesService } from '../src/modules/customers/customer-price-rules.service';
import { CustomerPricesService } from '../src/modules/customers/customer-prices.service';
import { CustomersService } from '../src/modules/customers/customers.service';
import { CustomerProductsQueryDto, ListCustomerPricesQueryDto, PriceHistoryQueryDto, PriceRefreshesQueryDto, SaveCustomerPricesDto } from '../src/modules/customers/dto/customer-price.dto';
import { seedId } from '../prisma/seed-ids';
/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:${name}`);

Logger.overrideLogger(false);

const url = process.env.PRICES_TEST_DATABASE_URL ?? '';
const D = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n);
const today = businessToday();
const results: [string, boolean][] = [];
const user = (id: string) => ({ id, roleCode: 'SUPERVISOR', permissions: ['*'] }) as unknown as RequestUser;
const ARUN = user('usr-arun');
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

async function refused(run: () => Promise<unknown>, status: number, code: string): Promise<any> {
  let body: any;
  await assert.rejects(run, (e: any) => {
    body = e.getResponse?.();
    assert.strictEqual(e.getStatus?.(), status, JSON.stringify(body ?? e.message));
    assert.strictEqual(body.error, code, JSON.stringify(body));
    return true;
  });
  return body;
}

/** Inventory as its readers see it: three items in two brands, four levels, changed by the tests. */
function inventoryFake() {
  const item = (key: string, name: string, brandId: string) => ({ id: tid(key), sku: key.toUpperCase(), name, primaryUom: 'Nos', mrp: D(150), brandId, categoryId: tid('cat-1'), dormant: false });
  const state = {
    items: new Map([item('it-a', 'Butter', tid('br-1')), item('it-b', 'Cheese', tid('br-1')), item('it-c', 'Oil', tid('br-2'))].map((i) => [i.id, i])),
    prices: new Map<string, Record<string, Prisma.Decimal>>([
      [tid('it-a'), { INSTITUTIONAL: D(100), CASH_AND_CARRY: D(110) }],
      [tid('it-b'), { INSTITUTIONAL: D(200), CASH_AND_CARRY: D(220) }],
      [tid('it-c'), { INSTITUTIONAL: D(300) }],
    ]),
    levels: new Map(
      [
        ['INSTITUTIONAL', 'Institutional', null],
        ['CASH_AND_CARRY', 'Cash & Carry', null],
        ['LULU', 'Lulu (S)', null],
      ].map(([code, name, fallbackCode]) => [code as string, { levelId: tid(`lvl-${code}`), code: code as string, name: name as string, kind: 'LIST' as const, fallbackCode: fallbackCode as string | null, active: true }]),
    ),
    starts: [] as { date: string; itemId: string; levelCodes: string[] }[],
    reads: 0,
  };
  const byName = () => [...state.items.values()].filter((i) => !i.dormant).sort((a, b) => (a.name < b.name ? -1 : 1));
  const reader: any = {
    priceLevels: async () => (state.reads++, state.levels),
    findCatalogItems: async (ids: string[]) => new Map([...state.items].filter(([id]) => ids.includes(id))),
    itemPrices: async (_c: string, ids: string[]) => new Map([...state.prices].filter(([id]) => ids.includes(id))),
    itemsBySku: async (skus: string[]) => [...state.items.values()].filter((i) => skus.includes(i.sku)),
    productPage: async (words: string[], after: any, limit: number) => byName().filter((i) => words.every((w) => i.name.toLowerCase().includes(w.toLowerCase())) && (!after || i.name > after.name)).slice(0, limit),
    itemIdsAfter: async (after: string, limit: number) => [...state.items.keys()].sort().filter((id) => id > after).slice(0, limit),
    itemCount: async () => state.items.size,
    taxa: async (ids: string[]) => new Map(ids.filter((id) => [tid('br-1'), tid('br-2'), tid('cat-1')].includes(id)).map((id) => [id, { id, kind: id === tid('cat-1') ? 'CATEGORY' : 'BRAND', name: id, active: true, mergedInto: null }])),
    aliasesOf: async (ids: string[]) => (ids.includes(tid('br-1')) ? [tid('br-0')] : []),
    priceStarts: async (companyId: string) => (companyId === 'CTL' ? state.starts : []),
  };
  return { state, reader };
}

async function main() {
  const target = url ? new URL(url) : null;
  const database = target?.pathname.replace(/^\//, '') ?? '';
  if (!target || !/(scratch|throwaway|tmp|temp|test)/i.test(database) || (target.port || '5432') === '5432') {
    console.error('Set PRICES_TEST_DATABASE_URL to a throwaway database, off port 5432.');
    process.exitCode = 2;
    return;
  }
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const { rows: made } = await pg.query(`SELECT to_regclass('public.customers') AS t`);
  if (made[0].t === null) await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));

  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const second = new PrismaClient({ datasources: { db: { url } } });
  const staff: any = { namesOf: async (ids: string[]) => new Map(ids.map((id) => [id, `Staff ${id}`])) };
  let world = inventoryFake();
  const outbox = new OutboxService();
  const build = (db: PrismaClient, worker: string) => {
    const prices = new CustomerPricesService(db as any, world.reader, staff);
    const rules = new CustomerPriceRulesService(db as any, world.reader, prices);
    const config: any = { get: (key: string, fallback?: string) => (key === 'JOB_WORKER_NAME' ? worker : fallback) };
    const jobs = new CustomerPriceJobsService(config, db as any, world.reader, { rateAlertPct: async () => 10 } as any, outbox);
    return { prices, rules, jobs, events: new CustomerPriceEventsConsumer(config, {} as any, db as any, world.reader) };
  };
  let app = build(prisma, 'w1');
  const save = async (customerId: string, rows: object[], reason = 'Agreed by phone') =>
    app.prices.save(ARUN, 'CTL', customerId, await pipe.transform({ reason, rows }, { type: 'body', metatype: SaveCustomerPricesDto }));
  // One item's price through the bulk save, as the web sets and removes one (0.2.0 step 5-13: PUT and DELETE /customers/:id/prices/:itemId
  // are removed)
  const setOne = async (itemId: string, { reason, ...row }: { reason: string; [k: string]: unknown }) => (await save(tid('c-1'), [{ ...row, itemId, action: 'SET' }], reason)).items[0];
  const removeOne = (itemId: string, { reason }: { reason: string }) => save(tid('c-1'), [{ itemId, action: 'REMOVE' }], reason);
  const q = async <T extends object>(type: new () => T, over: object) => (await pipe.transform(over, { type: 'query', metatype: type })) as T;
  // In the items' own order (it-a, it-b, …): their ids are uuids now (D2-22b), so the database's id order is no longer theirs
  const ITEM_ORDER = ['it-a', 'it-b', 'it-c', 'it-d'].map(tid);
  const rowsOf = async (customerId: string) =>
    (await prisma.customerPrice.findMany({ where: { customerId } }))
      .sort((a, b) => ITEM_ORDER.indexOf(a.itemId) - ITEM_ORDER.indexOf(b.itemId))
      .map((r) => [r.itemId, r.kind, r.unitPrice?.toFixed(2) ?? null, r.basePrice?.toFixed(2) ?? null]);
  const drain = async (jobs = app.jobs) => {
    // A level's refresh asks for its customers, which the next tick takes
    for (let i = 0; i < 3; i++) await jobs.tick();
    const left = await prisma.priceRefresh.findMany({ where: { state: { not: 'DONE' } }, select: { kind: true, state: true, phase: true, errorCode: true, checks: true } });
    assert.strictEqual(left.length, 0, `no refresh is open: ${JSON.stringify(left)}`);
  };
  // In the order of their readable keys (c-1, it-a, a level's code), as the keys sorted when the ids were those names (D2-22b)
  const NAMED = new Map(['c-1', 'c-2', 'c-3', 'it-a', 'it-b', 'it-c', 'it-d'].map((k) => [tid(k), k]));
  const named = (key: string) => NAMED.get(key) ?? key;
  const open = async () =>
    (await prisma.priceRefresh.findMany({ where: { state: { not: 'DONE' } } }))
      .sort((a, b) => (named(a.key) < named(b.key) ? -1 : named(a.key) > named(b.key) ? 1 : 0))
      .map((r) => [r.kind, r.key, r.cause, r.state]);
  const events = async (type: string) => (await prisma.outboxEvent.findMany({ orderBy: { seq: 'asc' } })).map((e) => e.value as any).filter((v) => v.eventType === type);

  async function check(name: string, run: () => Promise<void>) {
    try {
      await pg.query('TRUNCATE customer_prices, customer_price_changes, customer_price_rules, price_refreshes, customer_audit_logs, outbox_events, job_runs, customers CASCADE');
      world = inventoryFake();
      app = build(prisma, 'w1');
      for (const [code, channel, level] of [['c-1', 'INSTITUTIONAL', null], ['c-2', 'LULU', null], ['c-3', 'RETAIL', 'INSTITUTIONAL']] as const) {
        await prisma.customer.create({
          data: { id: tid(code), companyId: 'CTL', code, name: `Customer ${code}`, customerType: 'HORECA', channel, address: 'a', area: 'b', pincode: '695001', distanceKm: 1, phone: '9847012345', stateCode: '32', creditLimit: 0, currentOutstanding: 0, creditDays: 0, priceLevelId: level && tid(`lvl-${level}`), priceLevelCode: level },
        });
      }
      await run();
      results.push([name, true]);
      console.log(`PASS  ${name}`);
    } catch (err: any) {
      results.push([name, false]);
      console.log(`FAIL  ${name}\n      ${err?.message ?? err}`);
    }
  }

  await check('A price typed, changed and removed: history, trail and event of each, with its source; removing a price not there changes and sends nothing; inventory down removes all the same (the bulk save)', async () => {
    await setOne(tid('it-a'), { price: 90, reason: 'Contract rate' });
    const changed = await setOne(tid('it-a'), { price: 92.5, reason: 'Diesel' });
    assert.deepStrictEqual([changed.price, changed.source, changed.version, changed.otherwise?.price], [92.5, 'CUSTOMER', 2, 100]);
    await removeOne(tid('it-a'), { reason: 'Back to the level' });
    const sent = await events(KAFKA_EVENTS.CUSTOMER_PRICE_CHANGED);
    assert.deepStrictEqual(sent.map((e) => [e.oldRate, e.newRate, e.reason, e.by, e.itemName, e.effectiveFrom]), [[null, 90, 'Contract rate', 'usr-arun', 'Butter', today], [90, 92.5, 'Diesel', 'usr-arun', 'Butter', today], [92.5, null, 'Back to the level', 'usr-arun', 'Butter', today]]);
    const history = await app.prices.history('CTL', tid('c-1'), await q(PriceHistoryQueryDto, { itemId: tid('it-a') }));
    assert.deepStrictEqual(history.items.map((h) => [h.oldPrice, h.newPrice, h.source, h.byName]), [[92.5, null, 'MANUAL', 'Staff usr-arun'], [90, 92.5, 'MANUAL', 'Staff usr-arun'], [null, 90, 'MANUAL', 'Staff usr-arun']]);
    assert.strictEqual(await prisma.customerAuditLog.count({ where: { action: { in: ['CUSTOMER_PRICE_SET', 'CUSTOMER_PRICE_REMOVED'] } } }), 3);
    // Taking off a price that is not there changes nothing and sends nothing (the one-item 404 went with its route)
    const again = await removeOne(tid('it-a'), { reason: 'Again' });
    assert.strictEqual(again.changed, 0);
    assert.strictEqual((await events(KAFKA_EVENTS.CUSTOMER_PRICE_CHANGED)).length, 3);
    await refused(() => setOne(tid('it-none'), { price: 1, reason: 'Nothing' }), 404, 'ITEM_NOT_FOUND');
    await setOne(tid('it-a'), { price: 99, reason: 'Trial' });
    world.reader.priceLevels = async () => { throw new Error('inventory down'); };
    await removeOne(tid('it-a'), { reason: 'Trial over' });
    assert.deepStrictEqual(await rowsOf(tid('c-1')), []);
  });

  await check('Many rows in one save, all or nothing: the rows somebody changed meanwhile are named, and nothing is saved', async () => {
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 90, version: null }, { itemId: tid('it-b'), price: 190, version: null }]);
    const body = await refused(() => save(tid('c-1'), [{ itemId: tid('it-a'), price: 95, version: 1 }, { itemId: tid('it-b'), price: 195, version: 7 }, { itemId: tid('it-c'), price: 1, version: 1 }]), 409, 'PRICES_CHANGED');
    assert.deepStrictEqual(body.details.rows.map((r: any) => [r.itemId, r.version, r.unitPrice]), [[tid('it-b'), 1, 190], [tid('it-c'), null, null]]);
    const done = await save(tid('c-1'), [{ itemId: tid('it-a'), price: 95, version: 1 }, { itemId: tid('it-b'), action: 'REMOVE', version: 1 }, { itemId: tid('it-c'), price: 250, version: null }]);
    assert.strictEqual(done.changed, 3);
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [[tid('it-a'), 'FIXED', '95.00', null], [tid('it-c'), 'FIXED', '250.00', null]]);
    await refused(() => save(tid('c-1'), [{ itemId: tid('it-a'), price: 1 }, { itemId: tid('it-a'), price: 2 }]), 400, 'INVALID_ROWS');
    // Up to 4 decimals, kept in the row, its history and its event
    const fine = await save(tid('c-1'), [{ itemId: tid('it-a'), price: 98.1234 }]);
    assert.deepStrictEqual([fine.items[0].price, fine.items[0].own!.unitPrice], [98.1234, 98.1234]);
    const [last] = await prisma.customerPriceChange.findMany({ orderBy: { id: 'desc' }, take: 1 });
    assert.deepStrictEqual([last.newPrice?.toString(), (await events(KAFKA_EVENTS.CUSTOMER_PRICE_CHANGED)).pop().newRate], ['98.1234', 98.1234]);
    assert.match((await app.prices.exportCsv('CTL', tid('c-1'))).csv, /IT-A,Butter,FIXED,98\.1234,/);
    // Not finer than 4 decimals, nor above what a line can bill, typed or worked out
    await assert.rejects(save(tid('c-1'), [{ itemId: tid('it-a'), price: 1.00001 }]), (e: any) => e.getStatus() === 400);
    await assert.rejects(save(tid('c-1'), [{ itemId: tid('it-a'), price: 100_000_000 }]), (e: any) => e.getStatus() === 400);
    world.state.prices.get(tid('it-a'))!.LULU = D(50_000_000);
    await refused(() => save(tid('c-1'), [{ itemId: tid('it-a'), kind: 'PERCENT', baseLevelCode: 'LULU', percent: 100 }]), 400, 'INVALID_PRICE');
    await save(tid('c-1'), [{ itemId: tid('it-a'), kind: 'PERCENT', baseLevelCode: 'CASH_AND_CARRY', percent: 33.3333 }]);
    assert.deepStrictEqual((await prisma.customerPrice.findFirstOrThrow({ where: { customerId: tid('c-1'), itemId: tid('it-a') } })).unitPrice?.toString(), '146.6666');
  });

  await check('A percentage becomes a typed price and back, each with its words; a base with no price is refused', async () => {
    await save(tid('c-1'), [{ itemId: tid('it-a'), kind: 'PERCENT', baseLevelCode: 'CASH_AND_CARRY', percent: 10 }]);
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [[tid('it-a'), 'PERCENT', '121.00', '110.00']]);
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 120 }]);
    await save(tid('c-1'), [{ itemId: tid('it-a'), kind: 'PERCENT', baseLevelCode: 'CUSTOMER_LEVEL', percent: -5 }]);
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [[tid('it-a'), 'PERCENT', '95.00', '100.00']]);
    const changes = await prisma.customerPriceChange.findMany({ orderBy: { id: 'asc' } });
    assert.deepStrictEqual(changes.map((c) => [c.oldKind, c.newKind, c.detail]), [[null, 'PERCENT', 'Cash & Carry + 10%'], ['PERCENT', 'FIXED', 'Cash & Carry + 10% → typed'], ['FIXED', 'PERCENT', 'typed → Institutional - 5%']]);
    await refused(() => save(tid('c-1'), [{ itemId: tid('it-c'), kind: 'PERCENT', baseLevelCode: 'CASH_AND_CARRY', percent: 10 }]), 409, 'BASE_HAS_NO_PRICE');
    await refused(() => save(tid('c-1'), [{ itemId: tid('it-c'), kind: 'PERCENT', baseLevelCode: 'NONE_SUCH', percent: 10 }]), 404, 'PRICE_LEVEL_NOT_FOUND');
  });

  await check('The products list: own price, else rule, else level, with where it comes from; search, own only, cursor', async () => {
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 90 }]);
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'BRAND', scopeId: tid('br-1'), baseLevelCode: 'INSTITUTIONAL', percent: 5, reason: 'Agreed' } as any);
    const page = await app.prices.products('CTL', tid('c-1'), await q(CustomerProductsQueryDto, { limit: 2 }));
    assert.deepStrictEqual(page.items.map((i) => [i.item.name, i.price, i.source, i.label, i.version]), [['Butter', 90, 'CUSTOMER', null, 1], ['Cheese', 210, 'CUSTOMER_RULE', 'Institutional + 5%', null]]);
    assert.ok(page.nextCursor, 'another page');
    assert.deepStrictEqual([page.items.map((i) => i.priceState), page.refresh?.cause], [['CURRENT', 'UPDATING'], 'RULE'], 'the rule is being written; a typed price is current');
    const next = await app.prices.products('CTL', tid('c-1'), await q(CustomerProductsQueryDto, { limit: 2, cursor: page.nextCursor }));
    assert.deepStrictEqual([next.items.map((i) => [i.item.name, i.price, i.source, i.label]), next.nextCursor], [[['Oil', 300, 'LEVEL', 'Institutional']], null]);
    const own = await app.prices.products('CTL', tid('c-1'), await q(CustomerProductsQueryDto, { ownOnly: 'true', search: 'utt' }));
    assert.deepStrictEqual(own.items.map((i) => i.itemId), [tid('it-a')]);
    const listed: any = await app.prices.list('CTL', tid('c-1'), await q(ListCustomerPricesQueryDto, {}));
    assert.deepStrictEqual(listed.items.map((i: any) => [i.itemId, i.own.unitPrice]), [[tid('it-a'), 90]]);
  });

  await check('The file: exported as it stands it changes nothing; unknown SKUs and bad values are refused by their rows; a blank removes only when asked', async () => {
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 90 }, { itemId: tid('it-b'), kind: 'PERCENT', baseLevelCode: 'INSTITUTIONAL', percent: 5 }]);
    const file = await app.prices.exportCsv('CTL', tid('c-1'));
    const same = await app.prices.previewImport('CTL', tid('c-1'), { csv: file.csv }, { page: 1, limit: 25, skip: 0 } as any);
    assert.deepStrictEqual([same.valid, same.invalid, same.unchanged], [2, 0, 2]);
    const bad = await app.prices.previewImport('CTL', tid('c-1'), { csv: 'sku,price\nNOPE,5\nIT-A,abc\nIT-C,\n' }, { page: 1, limit: 25, skip: 0 } as any);
    assert.deepStrictEqual(bad.items.map((r: any) => [r.line, r.ok, r.action]), [[2, false, null], [3, false, null], [4, true, 'UNCHANGED']]);
    const body = await refused(() => app.prices.importCsv(ARUN, 'CTL', tid('c-1'), { csv: 'sku,price\nNOPE,5\n', reason: 'Yearly' }), 400, 'ROWS_REFUSED');
    assert.match(body.message, /line 2, Unknown SKU "NOPE"/);
    await refused(() => app.prices.importCsv(ARUN, 'CTL', tid('c-1'), { csv: 'sku,price\nIT-A,\n', reason: 'Yearly' }), 400, 'NO_CHANGES');
    const done = await app.prices.importCsv(ARUN, 'CTL', tid('c-1'), { csv: 'sku,price\nIT-A,\nIT-C,260\n', reason: 'Yearly', removeBlank: true });
    assert.deepStrictEqual([done.set, done.removed], [1, 1]);
    assert.deepStrictEqual((await rowsOf(tid('c-1'))).map((r) => r.slice(0, 3)), [[tid('it-b'), 'PERCENT', '210.00'], [tid('it-c'), 'FIXED', '260.00']]);
    assert.deepStrictEqual((await prisma.customerPriceChange.findMany({ where: { source: 'IMPORT' }, orderBy: { itemId: 'asc' } })).map((c) => [c.itemId, c.newPrice?.toFixed(2) ?? null]), [[tid('it-a'), null], [tid('it-c'), '260.00']]);
    assert.strictEqual(await prisma.customerAuditLog.count({ where: { action: 'CUSTOMER_PRICES_IMPORTED' } }), 1);
  });

  await check('A rule writes its prices where there is a base and no own price; a base change moves them and a percentage, not a typed price; one line, one note', async () => {
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 90 }]);
    await save(tid('c-2'), [{ itemId: tid('it-a'), kind: 'PERCENT', baseLevelCode: 'CASH_AND_CARRY', percent: 10 }]);
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'CASH_AND_CARRY', percent: 5, reason: 'Agreed' } as any);
    await app.rules.create(ARUN, 'CTL', tid('c-3'), { scope: 'BRAND', scopeId: tid('br-1'), baseLevelCode: 'CUSTOMER_LEVEL', percent: 2, reason: 'Agreed' } as any);
    await drain();
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [[tid('it-a'), 'FIXED', '90.00', null], [tid('it-b'), 'RULE', '231.00', '220.00']], 'no Cash & Carry price for Oil, so none');
    assert.deepStrictEqual(await rowsOf(tid('c-3')), [[tid('it-a'), 'RULE', '102.00', '100.00'], [tid('it-b'), 'RULE', '204.00', '200.00']]);
    const versions = await prisma.customerPrice.findMany({ where: { customerId: tid('c-2') }, select: { version: true, updatedAt: true } });

    world.state.prices.set(tid('it-a'), { INSTITUTIONAL: D(100), CASH_AND_CARRY: D(132) });
    world.state.prices.set(tid('it-b'), { INSTITUTIONAL: D(200), CASH_AND_CARRY: D(242) });
    const event = { companyId: 'CTL', by: 'usr-anjali', changes: [{ itemId: tid('it-a'), levelCode: 'CASH_AND_CARRY', oldRate: 110, newRate: 132, effectiveFrom: today }, { itemId: tid('it-b'), levelCode: 'CASH_AND_CARRY', oldRate: 220, newRate: 242, effectiveFrom: today }, { itemId: tid('it-c'), levelCode: 'LULU', oldRate: 1, newRate: 2, effectiveFrom: addDays(today, 3) }] };
    // Delivered twice, it is one piece of work an item; a price that starts later is the daily run's
    await app.events.handle(KAFKA_EVENTS.LIST_PRICE_CHANGED, event);
    await app.events.handle(KAFKA_EVENTS.LIST_PRICE_CHANGED, event);
    assert.deepStrictEqual(await open(), [['ITEM', tid('it-a'), 'BASE', 'UPDATING'], ['ITEM', tid('it-b'), 'BASE', 'UPDATING']]);
    const states = async (id: string) => (await app.prices.products('CTL', id, await q(CustomerProductsQueryDto, {}))).items.map((i) => [i.itemId, i.price, i.priceState]);
    assert.deepStrictEqual((await states(tid('c-1'))).slice(0, 2), [[tid('it-a'), 90, 'CURRENT'], [tid('it-b'), 254.1, 'UPDATING']], 'the page shows the new price, updating; a typed one is current');
    assert.deepStrictEqual((await states(tid('c-2')))[0], [tid('it-a'), 145.2, 'UPDATING']);
    const sheet = await app.prices.exportCsv('CTL', tid('c-2'));
    assert.match(sheet.csv, /IT-A,Butter,PERCENT,145\.20,10\.00,CASH_AND_CARRY,[\d-]+,,UPDATING/);
    await drain();
    assert.deepStrictEqual((await states(tid('c-1'))).slice(0, 2), [[tid('it-a'), 90, 'CURRENT'], [tid('it-b'), 254.1, 'CURRENT']]);
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [[tid('it-a'), 'FIXED', '90.00', null], [tid('it-b'), 'RULE', '254.10', '242.00']]);
    assert.deepStrictEqual(await rowsOf(tid('c-2')), [[tid('it-a'), 'PERCENT', '145.20', '132.00']]);
    assert.deepStrictEqual(await prisma.customerPrice.findMany({ where: { customerId: tid('c-2') }, select: { version: true, updatedAt: true } }), versions, 'a job is no person\x27s change');
    const told = await prisma.customerPriceChange.findMany({ where: { source: 'RULE' } });
    assert.deepStrictEqual(told.map((h) => [h.customerId, h.oldPrice?.toString(), h.newPrice?.toString(), h.reason, h.changedBy, h.detail]), [[tid('c-2'), '121', '145.2', 'base price changed', 'usr-anjali', 'Cash & Carry + 10%']], 'a percentage that moved has its line; a rule\'s prices have the one summary');
    const moved = await events(KAFKA_EVENTS.CUSTOMER_PRICES_MOVED);
    assert.deepStrictEqual(moved.map((m) => [m.itemName, m.customers, m.oldRate, m.newRate, m.maxPct]).sort(), [['Butter', 1, 110, 132, 20], ['Cheese', 1, 220, 242, 10]]);
    assert.strictEqual(await prisma.customerAuditLog.count({ where: { action: 'CUSTOMER_PRICES_RECALCULATED' } }), 4, 'one line a piece of work');
  });

  await check('A price list that touches no customer price: one tick takes every item, not five', async () => {
    const changes = Array.from({ length: 12 }, (_, i) => ({ itemId: tid(`it-list-${i}`), levelCode: 'INSTITUTIONAL', oldRate: 1, newRate: 2, effectiveFrom: today }));
    await app.events.handle(KAFKA_EVENTS.LIST_PRICE_CHANGED, { companyId: 'CTL', by: 'usr-anjali', changes });
    assert.strictEqual((await open()).length, 12);
    await app.jobs.tick();
    assert.strictEqual((await open()).length, 0);
  });

  await check('An order that found a saved price behind: the row is put right; a typed one stays', async () => {
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 90 }, { itemId: tid('it-b'), kind: 'PERCENT', baseLevelCode: 'CASH_AND_CARRY', percent: 10 }]);
    world.state.prices.set(tid('it-b'), { CASH_AND_CARRY: D(300) });
    const before = await app.prices.products('CTL', tid('c-1'), await q(CustomerProductsQueryDto, { search: 'Cheese' }));
    assert.deepStrictEqual([before.items[0].own!.unitPrice, before.items[0].price], [242, 330], 'the saved price is behind, what a bill takes is not');
    await app.events.handle(KAFKA_EVENTS.CUSTOMER_PRICE_STALE, { companyId: 'CTL', customerId: tid('c-1'), itemIds: [tid('it-a'), tid('it-b')] });
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [[tid('it-a'), 'FIXED', '90.00', null], [tid('it-b'), 'PERCENT', '330.00', '300.00']]);
    assert.deepStrictEqual((await prisma.customerPriceChange.findMany({ where: { source: 'RULE' } })).map((h) => [h.oldPrice?.toString(), h.newPrice?.toString(), h.reason]), [['242', '330', 'an order found the price behind']]);
    assert.match((await prisma.customerAuditLog.findMany({ where: { action: 'CUSTOMER_PRICES_RECALCULATED' } })).map((a) => a.detail).join(), /an order found prices behind: 1 customer price worked out again/);
  });

  // ------------------------------------------------------------------ The review of 25 Nov 2026 (P6E-REVIEW-PRICES.md), by finding

  await check('Findings 1, 12: a price dated ahead is refused while one is in force; a row\x27s version is never one an earlier row had', async () => {
    const tomorrow = addDays(today, 1);
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 100 }]);
    const body = await refused(() => save(tid('c-1'), [{ itemId: tid('it-a'), price: 110, effectiveFrom: tomorrow }]), 409, 'FUTURE_PRICE');
    assert.match(body.message, /Butter: Customer c-1 has a price of its own in force/);
    const file = await app.prices.previewImport('CTL', tid('c-1'), { csv: `sku,price,effective_from\nIT-A,110,${tomorrow}\nIT-B,210,${tomorrow}\n` }, { page: 1, limit: 25, skip: 0 } as any);
    assert.deepStrictEqual(file.items.map((r: any) => [r.sku, r.ok]), [['IT-A', false], ['IT-B', true]], 'with none in force it may be dated ahead');
    await save(tid('c-1'), [{ itemId: tid('it-a'), action: 'REMOVE' }]);
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 120 }]);
    await refused(() => save(tid('c-1'), [{ itemId: tid('it-a'), price: 99, version: 1 }]), 409, 'PRICES_CHANGED');
    assert.deepStrictEqual((await rowsOf(tid('c-1')))[0][2], '120.00');
  });

  await check('Findings 2, 3, 4: a file never drops a typed price, an end date or a percent sign without a word; the preview shows kind and days', async () => {
    const end = addDays(today, 5);
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 90, effectiveTo: end }, { itemId: tid('it-b'), kind: 'PERCENT', baseLevelCode: 'INSTITUTIONAL', percent: 5 }]);
    const preview = async (csv: string) => (await app.prices.previewImport('CTL', tid('c-1'), { csv }, { page: 1, limit: 25, skip: 0 } as any)).items as any[];
    const [a] = await preview('sku,price\nIT-A,95\n');
    assert.deepStrictEqual([a.action, a.before, a.after], ['SET', { kind: 'FIXED', effectiveFrom: today, effectiveTo: end }, { kind: 'FIXED', effectiveFrom: today, effectiveTo: end }]);
    assert.strictEqual((await preview('sku,price,effective_to\nIT-A,90,\n'))[0].after.effectiveTo, null, 'a blank cell takes it off');
    const sheet = (await app.prices.exportCsv('CTL', tid('c-1'))).csv;
    assert.deepStrictEqual((await preview(sheet.replace('210.00', '199'))).map((r) => r.ok), [false, true]);
    assert.deepStrictEqual((await preview(sheet.replace('PERCENT,210.00,5.00', 'FIXED,199,'))).map((r) => [r.ok, r.action, r.to]), [[true, 'UNCHANGED', '₹90.00'], [true, 'SET', '₹199.00']]);
    assert.strictEqual((await preview(sheet.replace('210.00,5.00', '210.00,6')))[1].to, '₹212.00', 'another percent, the price column left as it was');
    assert.strictEqual((await preview('sku,price\nIT-C,10%\n'))[0].ok, false);
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 91 }]);
    assert.strictEqual((await prisma.customerPrice.findFirstOrThrow({ where: { customerId: tid('c-1'), itemId: tid('it-a') } })).effectiveTo?.toISOString().slice(0, 10), end, 'left out, the last day stays');
    await save(tid('c-1'), [{ itemId: tid('it-a'), price: 91, effectiveTo: null }]);
    assert.strictEqual((await prisma.customerPrice.findFirstOrThrow({ where: { customerId: tid('c-1'), itemId: tid('it-a') } })).effectiveTo, null);
  });

  await check('Findings 5, 6, 18: no customer or rule comes back on a retired level; an edit writes what it changed; a level needs customer:pricing_manage', async () => {
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'LULU', percent: 5, reason: 'Agreed' } as any);
    const [rule] = await prisma.customerPriceRule.findMany();
    await prisma.customerPriceRule.updateMany({ data: { effectiveFrom: toDbDate(addDays(today, -9)), effectiveTo: toDbDate(addDays(today, -1)) } });
    await prisma.customer.update({ where: { id: tid('c-2') }, data: { priceLevelId: tid('lvl-LULU'), priceLevelCode: 'LULU', active: false } });
    world.state.levels.get('LULU')!.active = false;
    await refused(() => app.rules.update(ARUN, 'CTL', tid('c-1'), rule.id, { effectiveTo: null, reason: 'Again' } as any), 409, 'LEVEL_INACTIVE');
    const customers = new CustomersService(prisma as any, { loadOpenBills: async () => new Map(), rules: async () => ({}), displayRules: async () => ({}) } as any, {} as any, world.reader);
    (customers as any).toCustomerView = (c: any) => c;
    await refused(() => customers.setActive(ARUN, 'CTL', tid('c-2'), true, { reason: 'Back' } as any), 409, 'LEVEL_INACTIVE');
    assert.strictEqual((await prisma.customer.findUniqueOrThrow({ where: { id: tid('c-2') } })).active, false);

    const desk = { id: tid('usr-desk'), roleCode: 'BILLING', permissions: ['customer:manage'] } as unknown as RequestUser;
    await refused(() => customers.updateCustomer(desk, 'CTL', tid('c-1'), { priceLevelId: tid('lvl-INSTITUTIONAL') } as any), 403, 'PRICE_LEVEL_NOT_ALLOWED');
    await customers.updateCustomer(ARUN, 'CTL', tid('c-1'), { priceLevelId: tid('lvl-CASH_AND_CARRY') } as any);
    assert.deepStrictEqual((await prisma.customerAuditLog.findMany({ where: { action: 'CUSTOMER_PRICE_LEVEL_CHANGED' } })).map((l) => l.detail), ["Customer c-1 (c-1): price level the channel's → CASH_AND_CARRY"]);
    // Read by A, changed by B, saved by A: only the phone is written
    const stale = await prisma.customer.findFirst({ where: { id: tid('c-1') }, include: { owner: true } });
    await prisma.customer.update({ where: { id: tid('c-1') }, data: { priceLevelId: tid('lvl-INSTITUTIONAL'), priceLevelCode: 'INSTITUTIONAL' } });
    (customers as any).findOrThrow = async () => stale;
    await customers.updateCustomer(desk, 'CTL', tid('c-1'), { phone: '9847000000' } as any);
    const after = await prisma.customer.findUniqueOrThrow({ where: { id: tid('c-1') } });
    assert.deepStrictEqual([after.phone, after.priceLevelCode], ['9847000000', 'INSTITUTIONAL']);
  });

  await check('Findings 7, 8, 17: a day half done is made up; a refresh that waits is alerted once; the generic resume puts a refresh back to work', async () => {
    const yesterday = addDays(today, -1);
    await prisma.jobRun.createMany({ data: [{ job: 'customer-price-daily', runKey: addDays(today, -2), status: 'DONE' }, { job: 'customer-price-daily', runKey: yesterday, status: 'RUNNING' }] });
    const run = app.jobs.dailyRun(today);
    assert.strictEqual(((await run.initial()) as any)[0].from, addDays(today, -2));
    await prisma.jobRun.deleteMany({});
    await app.jobs.dailyRunner.open([app.jobs.dailyRun(yesterday)]);
    await app.jobs.daily(new Date(Date.now() + 1));
    assert.deepStrictEqual((await prisma.jobRun.findMany({ where: { job: 'customer-price-daily' }, orderBy: { runKey: 'asc' } })).map((r) => [r.runKey, r.status]), [[yesterday, 'DONE'], [today, 'DONE']]);

    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'INSTITUTIONAL', percent: 5, reason: 'Agreed' } as any);
    const ids = world.reader.itemIdsAfter;
    world.reader.itemIdsAfter = async () => { throw new ServiceUnavailableException({ error: 'DOWNSTREAM_UNAVAILABLE' }); };
    await app.jobs.tick();
    assert.strictEqual((await events('choice.system.job_parked')).length, 0);
    await prisma.priceRefresh.updateMany({ data: { requestedAt: new Date(Date.now() - 16 * 60_000) } });
    await app.jobs.tick();
    await app.jobs.tick();
    assert.deepStrictEqual((await events('choice.system.job_parked')).map((e) => e.errorCode), ['PRICE_REFRESH_LATE']);
    const lag = (await app.jobs.status(5)).jobs[0].runs[0].cursors[0].lagSeconds;
    assert.ok(lag !== null && lag !== undefined, 'the status says how long it waits');
    world.reader.itemIdsAfter = async () => { throw Object.assign(new Error('bad'), { code: 'BAD_ITEM' }); };
    for (let i = 0; i < 6; i++) await app.jobs.tick();
    assert.strictEqual((await open())[0][3], 'STOPPED');
    world.reader.itemIdsAfter = ids;
    const parked = await prisma.jobRun.findFirstOrThrow({ where: { job: 'customer-price-refresh' } });
    assert.strictEqual(await app.jobs.resumeCursor(parked.id, 0), true);
    await drain();
    assert.strictEqual((await rowsOf(tid('c-1'))).length, 3);
  });

  await check('Finding 9: a base that moves while a price is saved; a brand merged twice; a customer\x27s own level; a row behind with no refresh is asked for', async () => {
    // The base moves between the reading and the commit: the saved row is brought to the one in force
    let reads = 0;
    const prices = world.reader.itemPrices;
    world.reader.itemPrices = async (c: string, some: string[]) => {
      if (++reads === 2) world.state.prices.set(tid('it-a'), { INSTITUTIONAL: D(100), CASH_AND_CARRY: D(120) });
      return prices(c, some);
    };
    await save(tid('c-1'), [{ itemId: tid('it-a'), kind: 'PERCENT', baseLevelCode: 'CASH_AND_CARRY', percent: 10 }]);
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [[tid('it-a'), 'PERCENT', '132.00', '120.00']]);

    await app.rules.create(ARUN, 'CTL', tid('c-2'), { scope: 'BRAND', scopeId: tid('br-1'), baseLevelCode: 'INSTITUTIONAL', percent: 1, reason: 'Agreed' } as any);
    await drain();
    await prisma.customerPriceRule.updateMany({ data: { scopeId: tid('br-0') } });
    await app.events.handle(KAFKA_EVENTS.ITEMS_CHANGED, { itemIds: [], taxonIds: [tid('br-1'), tid('br-2')] });
    assert.deepStrictEqual((await open()).map((o) => o.slice(0, 2)), [['CUSTOMER', tid('c-2')]], 'its rule is on a brand merged into one that was merged now');
    await prisma.priceRefresh.deleteMany({});

    // On the customer's own level: the last look finds it, and the page asks when nothing is at work
    await save(tid('c-3'), [{ itemId: tid('it-b'), kind: 'PERCENT', baseLevelCode: 'CUSTOMER_LEVEL', percent: 10 }]);
    world.state.prices.set(tid('it-b'), { INSTITUTIONAL: D(250), CASH_AND_CARRY: D(220) });
    const behind = (app.jobs as any).leftBehind.bind(app.jobs);
    assert.strictEqual(await prisma.$transaction((tx) => behind(tx, { kind: 'ITEM', companyId: 'CTL', key: tid('it-b') })), true);
    const page = await app.prices.products('CTL', tid('c-3'), await q(CustomerProductsQueryDto, { search: 'Cheese' }));
    assert.deepStrictEqual([page.items[0].price, page.items[0].priceState], [275, 'UPDATING']);
    assert.deepStrictEqual((await open()).map((o) => o.slice(0, 2)), [['CUSTOMER', tid('c-3')]]);
    await drain();
    assert.deepStrictEqual((await rowsOf(tid('c-3')))[0], [tid('it-b'), 'PERCENT', '275.00', '250.00']);
  });

  await check('Finding 10: a deactivated customer\x27s prices do not say UPDATING', async () => {
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'INSTITUTIONAL', percent: 5, reason: 'Agreed' } as any);
    await drain();
    await prisma.customer.update({ where: { id: tid('c-1') }, data: { active: false } });
    await prisma.customerPrice.deleteMany({});
    assert.deepStrictEqual((await app.prices.products('CTL', tid('c-1'), await q(CustomerProductsQueryDto, {}))).items.map((i) => i.priceState), ['CURRENT', 'CURRENT', 'CURRENT']);
    assert.deepStrictEqual(await open(), []);
  });

  await check('Findings 13, 14, 15, 19: a level\x27s first price looks only at rules that may stand on it; customers first, the place in the queue kept; a huge move is capped', async () => {
    for (const [id, base] of [[tid('c-1'), 'CASH_AND_CARRY'], [tid('c-2'), 'LULU'], [tid('c-3'), 'INSTITUTIONAL']]) await app.rules.create(ARUN, 'CTL', id, { scope: 'ALL', baseLevelCode: base, percent: 5, reason: 'Agreed' } as any);
    await drain();
    const first = (itemId: string, levelCode: string) => app.events.handle(KAFKA_EVENTS.LIST_PRICE_CHANGED, { companyId: 'CTL', by: 'u', changes: [{ itemId, levelCode, oldRate: null, newRate: 9, effectiveFrom: today }] });
    world.state.prices.get(tid('it-c'))!.CASH_AND_CARRY = D(310);
    await first(tid('it-c'), 'CASH_AND_CARRY');
    const [asked] = await prisma.priceRefresh.findMany({ where: { state: 'UPDATING' } });
    assert.deepStrictEqual([asked.wider, asked.levelCodes], [true, ['CASH_AND_CARRY']]);
    await first(tid('it-c'), 'LULU');
    const again = await prisma.priceRefresh.findUniqueOrThrow({ where: { id: asked.id } });
    assert.deepStrictEqual([again.levelCodes, again.requestedAt.getTime()], [['CASH_AND_CARRY', 'LULU'], asked.requestedAt.getTime()]);
    const done: string[] = [];
    const worked = (app.jobs as any).workItem.bind(app.jobs);
    (app.jobs as any).workItem = async (tx: any, r: any, limit: number) => { const s = await worked(tx, r, limit); done.push(`${r.phase}:${s.rows}`); return s; };
    await prisma.priceRefresh.update({ where: { id: asked.id }, data: { levelCodes: ['CASH_AND_CARRY'] } });
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'BRAND', scopeId: tid('br-1'), baseLevelCode: 'INSTITUTIONAL', percent: 1, reason: 'Agreed' } as any);
    const [next] = await (app.jobs as any).nextRefreshes(5);
    assert.notStrictEqual(next.id, asked.id, 'the customer\x27s own first');
    await drain();
    assert.deepStrictEqual(done, ['0:2', '1:1'], 'c-1\x27s new row is there; only c-1 has a rule on the level');
    assert.deepStrictEqual((await rowsOf(tid('c-1')))[2], [tid('it-c'), 'RULE', '325.50', '310.00']);

    await save(tid('c-2'), [{ itemId: tid('it-a'), kind: 'PERCENT', baseLevelCode: 'INSTITUTIONAL', percent: 0 }]);
    await pg.query(`UPDATE customer_prices SET "unitPrice" = 0.0001, "basePrice" = 0.0001 WHERE "customerId" = $1 AND "itemId" = $2`, [tid('c-2'), tid('it-a')]);
    world.state.prices.get(tid('it-a'))!.INSTITUTIONAL = D(90_000_000);
    await app.events.handle(KAFKA_EVENTS.LIST_PRICE_CHANGED, { companyId: 'CTL', by: 'u', changes: [{ itemId: tid('it-a'), levelCode: 'INSTITUTIONAL', oldRate: 1, newRate: 2, effectiveFrom: today }] });
    await drain();
  });

  await check('A rule that starts tomorrow and ends the day after: the daily run, its rows come and go; a day missed is made up; once a day', async () => {
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'INSTITUTIONAL', percent: 5, effectiveFrom: addDays(today, 1), effectiveTo: addDays(today, 1), reason: 'One day' } as any);
    await drain();
    assert.deepStrictEqual(await rowsOf(tid('c-1')), []);
    // As the day it starts, then (a day missed) the third day
    await prisma.customerPriceRule.updateMany({ data: { effectiveFrom: toDbDate(today), effectiveTo: toDbDate(today) } });
    await app.jobs.dailyRunner.tick([app.jobs.dailyRun(today)]);
    await drain();
    assert.deepStrictEqual((await rowsOf(tid('c-1'))).map((r) => r.slice(0, 3)), [[tid('it-a'), 'RULE', '105.00'], [tid('it-b'), 'RULE', '210.00'], [tid('it-c'), 'RULE', '315.00']]);
    await prisma.customerPriceRule.updateMany({ data: { effectiveFrom: toDbDate(addDays(today, -1)), effectiveTo: toDbDate(addDays(today, -1)) } });
    await prisma.jobRun.updateMany({ where: { job: 'customer-price-daily' }, data: { runKey: addDays(today, -1) } });
    await app.jobs.dailyRunner.tick([app.jobs.dailyRun(today)]);
    assert.deepStrictEqual(await open(), [['CUSTOMER', tid('c-1'), 'DAILY', 'UPDATING']]);
    await drain();
    assert.deepStrictEqual(await rowsOf(tid('c-1')), []);
    await app.jobs.dailyRunner.tick([app.jobs.dailyRun(today)]);
    assert.strictEqual(await prisma.jobRun.count({ where: { job: 'customer-price-daily', runKey: today } }), 1);
  });

  await check('A list price that starts today, a new item, an item made dormant, a level\x27s fallback, the customer\x27s own level: the rows follow', async () => {
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'LULU', percent: 10, reason: 'Agreed' } as any);
    await drain();
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [], 'Lulu has no price yet');
    world.state.levels.get('LULU')!.fallbackCode = 'INSTITUTIONAL';
    await app.events.handle(KAFKA_EVENTS.PRICE_LEVEL_CHANGED, { companyId: 'CTL', levelCode: 'LULU', by: 'usr-arun' });
    await drain();
    assert.deepStrictEqual((await rowsOf(tid('c-1'))).map((r) => r[2]), ['110.00', '220.00', '330.00']);
    world.state.items.set(tid('it-d'), { id: tid('it-d'), sku: 'IT-D', name: 'Paneer', primaryUom: 'Nos', mrp: D(50), brandId: tid('br-1'), categoryId: tid('cat-1'), dormant: false });
    world.state.prices.set(tid('it-d'), { INSTITUTIONAL: D(40) });
    world.state.items.get(tid('it-c'))!.dormant = true;
    await app.events.handle(KAFKA_EVENTS.ITEMS_CHANGED, { itemIds: [tid('it-c'), tid('it-d')], taxonIds: [] });
    await drain();
    assert.deepStrictEqual((await rowsOf(tid('c-1'))).map((r) => [r[0], r[2]]), [[tid('it-a'), '110.00'], [tid('it-b'), '220.00'], [tid('it-d'), '44.00']]);
    world.state.prices.get(tid('it-a'))!.LULU = D(80);
    world.state.starts = [{ date: today, itemId: tid('it-a'), levelCodes: ['LULU'] }];
    await app.jobs.dailyRunner.tick([app.jobs.dailyRun(today)]);
    await drain();
    assert.deepStrictEqual((await rowsOf(tid('c-1')))[0], [tid('it-a'), 'RULE', '88.00', '80.00']);
    await refused(() => app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'LULU', percent: 3, reason: 'Again' } as any), 409, 'RULE_OVERLAP');
    const [rule] = await prisma.customerPriceRule.findMany({ where: { customerId: tid('c-1') } });
    await app.rules.setActive(ARUN, 'CTL', tid('c-1'), rule.id, false, { reason: 'Ended' });
    await drain();
    assert.deepStrictEqual(await rowsOf(tid('c-1')), []);
  });

  await check('Two workers at once, the same work: each piece once, one line each, no row twice', async () => {
    for (const id of [tid('c-1'), tid('c-2'), tid('c-3')]) await app.rules.create(ARUN, 'CTL', id, { scope: 'ALL', baseLevelCode: 'INSTITUTIONAL', percent: 5, reason: 'Agreed' } as any);
    const other = build(second, 'w2');
    await Promise.all([app.jobs.tick(), other.jobs.tick(), app.jobs.tick()]);
    await drain();
    assert.strictEqual(await prisma.customerPrice.count(), 9);
    assert.strictEqual(await prisma.customerAuditLog.count({ where: { action: 'CUSTOMER_PRICES_RECALCULATED' } }), 3);
    const status = await app.jobs.status(5);
    assert.deepStrictEqual([status.jobs[0].job, status.jobs[0].runs.map((r) => r.status)], ['customer-price-refresh', ['DONE', 'DONE', 'DONE']]);
  });

  await check('A refresh that cannot go on is STOPPED and seen: on the page, in the list, with the alert; resumed it finishes', async () => {
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'INSTITUTIONAL', percent: 5, reason: 'Agreed' } as any);
    const ids = world.reader.itemIdsAfter;
    world.reader.itemIdsAfter = async () => { throw Object.assign(new Error('bad'), { code: 'BAD_ITEM' }); };
    for (let i = 0; i < 6; i++) await app.jobs.tick();
    world.reader.itemIdsAfter = ids;
    assert.deepStrictEqual(await open(), [['CUSTOMER', tid('c-1'), 'RULE', 'STOPPED']]);
    const page = await app.prices.products('CTL', tid('c-1'), await q(CustomerProductsQueryDto, {}));
    assert.deepStrictEqual([page.items[0].price, page.items[0].priceState, page.refresh?.state], [105, 'STOPPED', 'STOPPED'], 'the price is right all the same');
    assert.strictEqual((await events('choice.system.job_parked')).length, 1);
    const listed = await app.jobs.refreshes('CTL', await q(PriceRefreshesQueryDto, { state: 'STOPPED' }), tid('c-1'));
    assert.deepStrictEqual(listed.items.map((r) => [r.key, r.errorCode]), [[tid('c-1'), 'BAD_ITEM']]);
    await app.jobs.tick();
    assert.deepStrictEqual((await open())[0][3], 'STOPPED', 'until a person resumes it');
    await app.jobs.resumeRefresh('CTL', listed.items[0].id);
    await drain();
    assert.deepStrictEqual((await rowsOf(tid('c-1'))).length, 3);
    assert.strictEqual((await app.prices.products('CTL', tid('c-1'), await q(CustomerProductsQueryDto, {}))).items[0].priceState, 'CURRENT');
  });

  await check('Two base changes during one refresh: one refresh, and the later price is what stays', async () => {
    await save(tid('c-1'), [{ itemId: tid('it-a'), kind: 'PERCENT', baseLevelCode: 'CASH_AND_CARRY', percent: 10 }]);
    const change = async (price: number) => {
      world.state.prices.set(tid('it-a'), { CASH_AND_CARRY: D(price) });
      await app.events.handle(KAFKA_EVENTS.LIST_PRICE_CHANGED, { companyId: 'CTL', by: 'u', changes: [{ itemId: tid('it-a'), levelCode: 'CASH_AND_CARRY', oldRate: 1, newRate: 1, effectiveFrom: today }] });
    };
    await change(120);
    await change(130);
    assert.strictEqual((await open()).length, 1);
    await drain();
    assert.deepStrictEqual(await rowsOf(tid('c-1')), [[tid('it-a'), 'PERCENT', '143.00', '130.00']], 'the base in force, never the event\'s number');
  });

  await check('A person typing a price while the jobs work: the typed price stands', async () => {
    await app.rules.create(ARUN, 'CTL', tid('c-1'), { scope: 'ALL', baseLevelCode: 'INSTITUTIONAL', percent: 5, reason: 'Agreed' } as any);
    await Promise.all([app.jobs.tick(), save(tid('c-1'), [{ itemId: tid('it-a'), price: 77 }])]);
    await app.jobs.tick();
    assert.deepStrictEqual((await rowsOf(tid('c-1'))).map((r) => r.slice(0, 3)), [[tid('it-a'), 'FIXED', '77.00'], [tid('it-b'), 'RULE', '210.00'], [tid('it-c'), 'RULE', '315.00']]);
    await save(tid('c-1'), [{ itemId: tid('it-a'), action: 'REMOVE' }]);
    assert.deepStrictEqual((await rowsOf(tid('c-1')))[0], [tid('it-a'), 'RULE', '105.00', '100.00'], 'its rule\x27s price takes the place at once');
  });

  await check('The indexes the jobs, the own list and the counts use; the shared price file is the same file', async () => {
    const plan = async (sql: string, params: unknown[]) => {
      await pg.query('SET enable_seqscan = off');
      const { rows } = await pg.query(`EXPLAIN ${sql}`, params);
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    };
    const own = `p."companyId" = $1 AND p."customerId" = $2 AND p.kind <> 'RULE'`;
    assert.match(await plan(`SELECT p.id FROM customer_prices p WHERE ${own} ORDER BY p."updatedAt" DESC, p.id DESC LIMIT 26`, ['CTL', tid('c-1')]), /customer_prices_own_list_idx/);
    assert.match(await plan(`SELECT * FROM customer_prices p WHERE ${own} AND p."itemId" > $3 ORDER BY p."itemId" LIMIT 100`, ['CTL', tid('c-1'), '00000000-0000-0000-0000-000000000000']), /customer_prices_own_(item_)?idx/);
    assert.match(await plan(`SELECT p."customerId" FROM customer_prices p WHERE p."companyId" = $1 AND p."itemId" = $2 AND p.kind <> 'FIXED' AND p."customerId" > $3 ORDER BY p."customerId" LIMIT 100`, ['CTL', tid('it-a'), '00000000-0000-0000-0000-000000000000']), /customer_prices_computed_(item|customer)_idx/);
    assert.match(await plan(`SELECT p."itemId" FROM customer_prices p WHERE p."companyId" = $1 AND p."customerId" = $2 AND p.kind <> 'FIXED' AND p."itemId" > $3 ORDER BY p."itemId" LIMIT 100`, ['CTL', tid('c-1'), '00000000-0000-0000-0000-000000000000']), /customer_prices_computed_(item|customer)_idx/);
    assert.match(await plan(`SELECT id FROM customer_price_rules WHERE active AND "effectiveFrom" > $1::date AND "effectiveFrom" <= $2::date ORDER BY "effectiveFrom", id LIMIT 100`, [today, today]), /customer_price_rules_starts_idx/);
    assert.match(await plan(`SELECT DISTINCT r."customerId" FROM customer_price_rules r WHERE r."companyId" = $1 AND r.active AND r."customerId" > $2 ORDER BY 1 LIMIT 100`, ['CTL', '00000000-0000-0000-0000-000000000000']), /customer_price_rules_companyId_(active_)?customerId/);
    const sha = createHash('sha256').update(readFileSync(join(process.cwd(), 'src', 'common', 'utils', 'customer-price.util.ts'), 'utf8').replace(/\r\n/g, '\n')).digest('hex');
    assert.strictEqual(sha, readFileSync(join(process.cwd(), 'test', 'fixtures', 'customer-price.sha256'), 'utf8').trim());
  });

  await prisma.$disconnect();
  await second.$disconnect();
  await pg.end();
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();
