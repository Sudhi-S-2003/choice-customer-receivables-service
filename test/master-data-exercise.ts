/**
 * P6 wave 1 (choice-doc plans/0.1.0/P6-BUILD-CONTRACT.md sections 2 and 3): the parts of the collection owner master (M1), the
 * customer loose ends and sister mark (M3) and a new customer's channel that run without a database: the routes and their
 * permissions, the request bodies, the name key, the CSV's active and sister_company columns, the contract view and the init.
 * What needs rows, locks and indexes is on PostgreSQL in test/index-plans-db.ts.
 *
 *   npx ts-node test/master-data-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { ValidationPipe } from '@nestjs/common';
import { CustomerChannel, CustomerType } from '@prisma/client';
import { CUSTOMER_AUDIT_ACTIONS, ERROR_CODES } from '../src/common/constants/business.constants';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { nameKeyOf, tallyGroupKeyOf } from '../src/common/utils/name-key.util';
import { CustomersController } from '../src/modules/customers/customers.controller';
import { OwnersController } from '../src/modules/customers/owners.controller';
import { OwnersService } from '../src/modules/customers/owners.service';
import { CUSTOMER_CSV_COLUMNS, csvRowOf, readActiveCell, readCustomerRow } from '../src/modules/customers/customer-master.rules';
import { CreateCustomerDto, CreateOwnerDto, ListOwnersQueryDto, OwnerStatusDto, SisterCompanyDto, UpdateCustomerDto, UpdateOwnerDto } from '../src/modules/customers/dto/customer.dto';

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => unknown | Promise<unknown>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.message ?? String(err)]);
  }
}

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const body = (metatype: any, value: unknown) => pipe.transform(value, { type: 'body', metatype });
const refused = (metatype: any, value: unknown) => assert.rejects(body(metatype, value), (e: any) => e.getStatus() === 400);

const ROOT = process.cwd();
const sql = () => readFileSync(join(ROOT, 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r/g, '');
const views = () => readFileSync(join(ROOT, 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
const source = (...path: string[]) => readFileSync(join(ROOT, 'src', ...path), 'utf8');

async function main() {
  await check('Routes: the owner master and the sister mark need admin:settings:manage, the staff link admin:users:manage as before, the list customer:read; the body of each is checked', () => {
    const owner = (m: string) => Reflect.getMetadata(PERMISSIONS_KEY, (OwnersController.prototype as any)[m]);
    for (const m of ['createOwner', 'updateOwner', 'deactivateOwner', 'reactivateOwner']) assert.deepStrictEqual(owner(m), [PERMISSIONS.SETTINGS_MANAGE], m);
    assert.deepStrictEqual(owner('linkStaff'), [PERMISSIONS.ADMIN_USERS_MANAGE]);
    assert.deepStrictEqual(owner('listOwners'), [PERMISSIONS.CUSTOMER_READ]);
    assert.deepStrictEqual(owner('exportOwners'), [PERMISSIONS.CUSTOMER_READ]);
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, (CustomersController.prototype as any).setSisterCompany), [PERMISSIONS.SETTINGS_MANAGE]);
    assert.strictEqual(PERMISSIONS.SETTINGS_MANAGE, 'admin:settings:manage');
  });

  await check('Owners CSV (0.2.0 9c): every page of the list, inactive owners marked, then Unassigned, with the list\'s own totals; past 10 pages refused, not cut', async () => {
    const totals = (n: number) => ({ customerCount: n, totals: { customers: n, outstanding: n * 1000, overdue: n * 100, buckets: [1, 2, 3, 4, n] } });
    const pages: number[] = [];
    const service = new OwnersService({} as any, {} as any);
    (service as any).listOwners = async (_companyId: string, q: ListOwnersQueryDto) => {
      pages.push(q.page);
      assert.strictEqual(q.includeInactive, true, 'inactive owners are in the file');
      const items = q.page === 1 ? [{ name: 'North', title: 'Sales', active: true, ...totals(2) }] : [{ name: '=Past', title: null, active: false, ...totals(0) }];
      return { items, unassigned: totals(1), pagination: { hasNextPage: q.page === 1 } };
    };
    const file = await service.exportCsv('CTL');
    assert.deepStrictEqual(pages, [1, 2]);
    const lines = file.csv.replace(/^﻿/, '').trim().split('\r\n');
    assert.strictEqual(lines[0], 'Collection owner,Active,Customers with dues,Outstanding,Overdue,Not yet due,0-7 days past due,8-15 days past due,16-30 days past due,30+ days past due');
    assert.deepStrictEqual(lines.slice(1), ['North · Sales,Yes,2,2000.00,200.00,1.00,2.00,3.00,4.00,2.00', "'=Past,No,0,0.00,0.00,1.00,2.00,3.00,4.00,0.00", 'Unassigned,Yes,1,1000.00,100.00,1.00,2.00,3.00,4.00,1.00']);
    assert.match(file.fileName, /^receivables-by-collection-owner_CTL_\d{4}-\d{2}-\d{2}\.csv$/);
    (service as any).listOwners = async () => ({ items: [], unassigned: totals(0), pagination: { hasNextPage: true } });
    await assert.rejects(service.exportCsv('CTL'), (e: any) => e?.getResponse?.().error === ERROR_CODES.RANGE_TOO_LARGE);
  });

  await check('Owner bodies: a name of 2 to 80 characters with its spaces collapsed, an optional title and Tally group (never blank); an edit takes any of the three, title null clears it; a reason of at least 3 characters, 500 at most', async () => {
    const made = await body(CreateOwnerDto, { name: '  Lekha   K ', title: 'Sales', tallyGroup: ' LEKHA  K ' });
    assert.deepStrictEqual({ ...made }, { name: 'Lekha K', title: 'Sales', tallyGroup: 'LEKHA K' });
    await refused(CreateOwnerDto, { name: 'L' });
    await refused(CreateOwnerDto, { name: 'x'.repeat(81) });
    await refused(CreateOwnerDto, { name: 'Lekha', tallyGroup: '   ' });
    await refused(CreateOwnerDto, {});
    await refused(CreateOwnerDto, { name: 'Lekha', active: false });
    assert.deepStrictEqual({ ...(await body(UpdateOwnerDto, { title: null })) }, { title: null });
    assert.deepStrictEqual({ ...(await body(UpdateOwnerDto, {})) }, {});
    await refused(UpdateOwnerDto, { name: null });
    await refused(UpdateOwnerDto, { tallyGroup: '' });
    assert.strictEqual((await body(OwnerStatusDto, { reason: '  Left  ' })).reason, 'Left');
    await refused(OwnerStatusDto, { reason: 'ab' });
    await refused(OwnerStatusDto, { reason: 'x'.repeat(501) });
    assert.strictEqual((await pipe.transform({ includeInactive: 'true' }, { type: 'query', metatype: ListOwnersQueryDto })).includeInactive, true);
    // 0.2.0 9d: withDues (the active owners and the inactive ones still owed money) and one owner by its id
    assert.strictEqual((await pipe.transform({ withDues: 'true' }, { type: 'query', metatype: ListOwnersQueryDto })).withDues, true);
    assert.strictEqual((await pipe.transform({ withDues: 'false' }, { type: 'query', metatype: ListOwnersQueryDto })).withDues, false);
    const ownerId = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    assert.strictEqual((await pipe.transform({ id: ownerId }, { type: 'query', metatype: ListOwnersQueryDto })).id, ownerId);
    await assert.rejects(pipe.transform({ id: 'own-1' }, { type: 'query', metatype: ListOwnersQueryDto }), (e: any) => e.getStatus() === 400);
    // Its inactive owners are probed on a partial index whose condition the raw statement writes out
    assert.match(sql(), /CREATE INDEX "customers_companyId_ownerId_dues_idx" ON "customers"\("companyId", "ownerId"\) WHERE "sisterCompany" IS NULL AND "currentOutstanding" <> 0;/);
    assert.match(source('modules', 'customers', 'owners.service.ts'), /c\."sisterCompany" IS NULL AND c\."currentOutstanding" <> 0\)/);
  });

  await check('The sister mark body: CTL or FS from the shared company list, or null to take it off, with a reason; another value or no reason is 400', async () => {
    assert.deepStrictEqual({ ...(await body(SisterCompanyDto, { sisterCompany: 'FS', reason: 'Our sister' })) }, { sisterCompany: 'FS', reason: 'Our sister' });
    assert.strictEqual((await body(SisterCompanyDto, { sisterCompany: null, reason: 'Not any more' })).sisterCompany, null);
    await refused(SisterCompanyDto, { sisterCompany: 'XX', reason: 'Nobody' });
    await refused(SisterCompanyDto, { sisterCompany: 'FS' });
    await refused(SisterCompanyDto, { reason: 'no company sent' });
  });

  await check('The name key: trimmed, single spaces, lower case; a Tally group compares the same way', () => {
    assert.deepStrictEqual(['  Lekha   K ', 'lekha k', 'LEKHA K', 'Le\tkha\nK'].map(nameKeyOf), ['lekha k', 'lekha k', 'lekha k', 'le kha k']);
    assert.strictEqual(tallyGroupKeyOf(' Sundry  DEBTORS '), tallyGroupKeyOf('Sundry Debtors'));
  });

  await check('A new customer chooses its channel (Institutional by default, checked against the enum); an edit does not take one; the customers service never reads a name to guess one', async () => {
    const form = { code: 'C-1', name: 'Lulu Hypermarket', customerType: CustomerType.RETAIL, address: 'a', area: 'b', pincode: '682001', distanceKm: 1, phone: '9847012345', stateCode: '32' };
    assert.strictEqual((await body(CreateCustomerDto, form)).channel, undefined);
    assert.strictEqual((await body(CreateCustomerDto, { ...form, channel: CustomerChannel.LULU })).channel, CustomerChannel.LULU);
    await refused(CreateCustomerDto, { ...form, channel: 'GUESS' });
    await refused(UpdateCustomerDto, { channel: CustomerChannel.RETAIL });
    const service = source('modules', 'customers', 'customers.service.ts');
    assert.doesNotMatch(service, /inferChannel|lulu\\b|\/\\blulu/i);
    assert.match(service, /const channel = chosen \?\? CustomerChannel\.INSTITUTIONAL;/);
  });

  await check('The customer CSV carries active and sister_company as its last two columns, an export row reads back unchanged, and the active cell is yes, no or blank', () => {
    assert.deepStrictEqual(CUSTOMER_CSV_COLUMNS.slice(-2), ['active', 'sister_company']);
    const f = { name: 'Hotel Sea Pearl', tallyName: null, customerType: CustomerType.HORECA, gstin: null, address: 'Beach Rd', area: 'Kovalam', pincode: '695527', stateCode: '32', distanceKm: 12, phone: '+91 98470 12345', email: null, creditLimit: 50000, creditDays: 15, priceLevelId: null, priceLevelCode: null };
    const row = csvRowOf('C-9', f, { active: false, sisterCompany: 'FS' });
    assert.deepStrictEqual(row.slice(-2), ['no', 'FS']);
    assert.deepStrictEqual(csvRowOf('C-9', f).slice(-2), ['yes', ''], 'active and unmarked unless told');
    const back = readCustomerRow((column) => String(row[CUSTOMER_CSV_COLUMNS.indexOf(column as never)] ?? ''), f, []);
    assert.ok(back.ok && JSON.stringify(back.fields) === JSON.stringify(f));
    assert.deepStrictEqual(['', ' yes ', 'Y', 'TRUE', 'no', 'N', 'false', 'maybe', '1'].map(readActiveCell), [null, true, true, true, false, false, false, undefined, undefined]);
  });

  await check('Codes and audit lines of P6 wave 1', () => {
    for (const code of ['NAME_TAKEN', 'TALLY_GROUP_TAKEN', 'TALLY_GROUP_RESERVED', 'OWNER_IN_USE', 'OWNER_INACTIVE', 'CUSTOMER_INACTIVE', 'SISTER_CUSTOMER_TAKEN', 'SISTER_SELF'] as const) {
      assert.strictEqual(ERROR_CODES[code], code);
    }
    assert.deepStrictEqual(
      [CUSTOMER_AUDIT_ACTIONS.OWNER_CREATED, CUSTOMER_AUDIT_ACTIONS.OWNER_UPDATED, CUSTOMER_AUDIT_ACTIONS.OWNER_DEACTIVATED, CUSTOMER_AUDIT_ACTIONS.OWNER_REACTIVATED, CUSTOMER_AUDIT_ACTIONS.SISTER_COMPANY_CHANGED],
      ['OWNER_CREATED', 'OWNER_UPDATED', 'OWNER_DEACTIVATED', 'OWNER_REACTIVATED', 'CUSTOMER_SISTER_COMPANY_CHANGED'],
    );
  });

  await check('v_customer_contact appends active and then customer_type_key, the raw enum; the init is one folder and holds the owner columns, their unique keys, one sister ledger per book, and notification\'s partial index with its comment', () => {
    const contact = /CREATE OR REPLACE VIEW v_customer_contact AS\nSELECT\n([\s\S]*?)\nFROM customers c;/.exec(views())![1];
    assert.match(contact, /c\.active\s+AS active,\n\s+c\."customerType"\s+AS customer_type_key$/);
    assert.match(contact, /c\."customerType"::text AS customer_type,/, 'the text column stays for its readers');
    const migrations = join(ROOT, 'prisma', 'migrations');
    assert.strictEqual(readdirSync(migrations).filter((name) => statSync(join(migrations, name)).isDirectory()).length, 1);
    const init = sql();
    const table = (name: string) => new RegExp(`CREATE TABLE "${name}" \\(([\\s\\S]*?)\\n\\);`).exec(init)![1];
    for (const column of ['"nameKey" TEXT NOT NULL,', '"active" BOOLEAN NOT NULL DEFAULT true,', '"deactivatedAt" TIMESTAMPTZ(3),', '"deactivatedBy" TEXT,', '"deactivateReason" TEXT,']) assert.ok(table('collection_owners').includes(column), column);
    for (const index of [
      'CREATE UNIQUE INDEX "collection_owners_companyId_nameKey_key" ON "collection_owners"("companyId", "nameKey");',
      'CREATE INDEX "collection_owners_companyId_active_name_id_idx" ON "collection_owners"("companyId", "active", "name", "id");',
      'CREATE UNIQUE INDEX "collection_owners_companyId_tallyGroup_ci" ON "collection_owners" ("companyId", upper("tallyGroup"));',
      'CREATE UNIQUE INDEX "customers_companyId_sisterCompany_key" ON "customers"("companyId", "sisterCompany");',
      `CREATE INDEX "customers_companyId_customerType_id_active_idx" ON "customers"("companyId", "customerType", "id") WHERE active AND "sisterCompany" IS NULL;`,
      `CREATE INDEX "customers_companyId_id_idx" ON "customers"("companyId", "id");`,
      `CREATE INDEX "customers_companyId_id_credit_idx" ON "customers"("companyId", "id") WHERE "creditLimit" > 0;`,
      `CREATE INDEX "customer_bills_companyId_dueDate_id_open_idx" ON "customer_bills"("companyId", "dueDate", "id") WHERE "pending" > 0;`,
      `CREATE INDEX "customers_companyId_id_no_email_idx" ON "customers"("companyId", "id") WHERE active AND "sisterCompany" IS NULL AND ("email" IS NULL OR btrim("email") = '');`,
    ]) assert.ok(init.includes(index), index);
    assert.match(init, /notification's fan-out page by customer type[^\n]*\(pageCustomers\)[^\n]*\n[^\n]*\n[^\n]*\nCREATE INDEX "customers_companyId_customerType_id_active_idx"/);
    assert.match(init, /notification's "customers without e-mail"[^\n]*\n[^\n]*\nCREATE INDEX "customers_companyId_id_no_email_idx"/);
  });

  await check('Every path that makes an owner or a customer active, or gives a customer to an owner, goes through the owner lock; the price routes refuse a deactivated customer', () => {
    const service = source('modules', 'customers', 'customers.service.ts');
    const importer = source('modules', 'customers', 'customer-import.service.ts');
    const prices = source('modules', 'customers', 'customer-prices.service.ts');
    assert.match(service, /owner = dto\.ownerId \? await lockOwnerForAssignment\(tx, companyId, dto\.ownerId\) : null;/);
    assert.match(service, /if \(active && current\.ownerId\) await lockOwnerForAssignment\(tx, companyId, current\.ownerId\);/);
    assert.match(importer, /for \(const ownerId of owners\) await lockOwnerForAssignment\(tx, companyId, ownerId\);/);
    // A save (one row or many: a removal is a row since 0.2.0 step 5-13) and a file
    assert.strictEqual((prices.match(/this\.assertActive\(customer\);/g) ?? []).length, 2);
    assert.match(prices, /error: ERROR_CODES\.CUSTOMER_INACTIVE/);
  });

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();
