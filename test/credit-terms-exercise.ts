/**
 * Release 0.1.0, S2 and M3 (choice-doc plans/0.1.0/S2-BUILD-CONTRACT.md sections 1 and 2): credit cycles and the one due-date
 * function (every case of test/fixtures/due-dates.golden.json), the credit terms route, the guard on the edit and the import
 * (D-C2), customer deactivation, and due dates as DATEs (overdue, ageing, the stored bill date). In process, on a small fake
 * Prisma that models the rows these services touch; the SQL itself is proved on PostgreSQL in test/credit-notes-exercise.ts.
 * Run it with the process time zone set to UTC and to one behind UTC: nothing may depend on the machine's clock.
 *
 *   npx ts-node test/credit-terms-exercise.ts
 *   TZ=America/Los_Angeles npx ts-node test/credit-terms-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ForbiddenException, HttpException, Logger, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { dec, ZERO } from '../src/common/utils/money.util';
import { addDays, businessToday, toDbDate } from '../src/common/utils/date.util';
import { ERROR_CODES } from '../src/common/constants/business.constants';
import { holdsPermission, PERMISSIONS } from '../src/common/constants/permissions.constant';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { PermissionsGuard } from '../src/common/guards/permissions.guard';
import { CustomersController } from '../src/modules/customers/customers.controller';
import { CustomersService } from '../src/modules/customers/customers.service';
import { CustomerImportService } from '../src/modules/customers/customer-import.service';
import { ageBills, assessCredit, BillFacts, CreditStandingService } from '../src/modules/customers/credit-standing.service';
import { ageBucket, daysOverdue } from '../src/modules/customers/ageing.util';
import { CreditCycle, creditCycleProblem, dueDateFor, termsLabel } from '../src/modules/customers/credit-terms.rules';
import { CreateCustomerDto, CustomerStatusDto, SearchCustomersQueryDto, UpdateCreditTermsDto, UpdateCustomerDto, UpdateShelfLifeDto } from '../src/modules/customers/dto/customer.dto';
import { ReceivablesOverviewQueryDto } from '../src/modules/receivables/dto/receivables.dto';
import { ReceivablesService } from '../src/modules/receivables/receivables.service';
import { OpeningService } from '../src/modules/opening/opening.service';

Logger.overrideLogger(false);

const results: { name: string; ok: boolean; error?: string }[] = [];

async function check(name: string, run: () => unknown | Promise<unknown>) {
  try {
    await run();
    results.push({ name, ok: true });
  } catch (err: any) {
    results.push({ name, ok: false, error: err?.message ?? String(err) });
  }
}

/** The zones the date checks run in, one after another in this process: Node reads process.env.TZ again when it is set. */
const ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Kiritimati'];
function inEachZone(run: (zone: string) => void) {
  const start = process.env.TZ;
  try {
    for (const zone of ZONES) {
      process.env.TZ = zone;
      run(zone);
    }
  } finally {
    if (start === undefined) delete process.env.TZ;
    else process.env.TZ = start;
  }
}

// ---------------------------------------------------------------------------
// A small fake Prisma: customers, their bills, owners and audit lines; rollback on a throw
// ---------------------------------------------------------------------------

type Row = Record<string, any>;

const isDecimal = (v: unknown) => Prisma.Decimal.isDecimal(v);
const isPlain = (v: unknown) => !!v && typeof v === 'object' && !(v instanceof Date) && !isDecimal(v) && !Array.isArray(v);
const same = (a: any, b: any) =>
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : isDecimal(a) || isDecimal(b) ? dec(a).equals(dec(b)) : (a ?? null) === (b ?? null);
const compare = (a: any, b: any) => (a instanceof Date ? a.getTime() - b.getTime() : isDecimal(a) || isDecimal(b) ? dec(a).comparedTo(dec(b)) : a < b ? -1 : a > b ? 1 : 0);

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as Row[]).some((w) => matches(row, w));
    if (key === 'AND') return (want as Row[]).every((w) => matches(row, w));
    if (key.includes('_') && isPlain(want)) return matches(row, want as Row);
    if (!isPlain(want)) return same(row[key], want);
    return Object.entries(want as Row).every(([op, value]) => {
      if (op === 'not') return !same(row[key], value);
      if (op === 'in') return (value as any[]).some((x) => same(row[key], x));
      if (op === 'mode') return true;
      if (op === 'contains') return String(row[key] ?? '').toLowerCase().includes(String(value).toLowerCase());
      if (row[key] === null || row[key] === undefined) return false;
      if (op === 'gt') return compare(row[key], value) > 0;
      if (op === 'gte') return compare(row[key], value) >= 0;
      if (op === 'lt') return compare(row[key], value) < 0;
      throw new Error(`fake where: ${op}`);
    });
  });
}

function sorted(rows: Row[], orderBy?: Row | Row[]) {
  const orders = orderBy ? (Array.isArray(orderBy) ? orderBy : [orderBy]) : [];
  return [...rows].sort((a, b) => {
    for (const order of orders) {
      const [field, dir] = Object.entries(order)[0] as [string, string];
      const c = compare(a[field], b[field]);
      if (c) return dir === 'asc' ? c : -c;
    }
    return 0;
  });
}

const DECIMAL_COLUMNS = ['creditLimit', 'currentOutstanding', 'distanceKm', 'amount', 'pending'];

/** What Prisma writes for a value: DbNull is the database NULL, { increment } adds, a Decimal column reads back as a Decimal. */
function write(row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (v === Prisma.DbNull) row[k] = null;
    else if (isPlain(v) && 'increment' in v) row[k] = dec(row[k]).plus(dec(v.increment));
    else if (DECIMAL_COLUMNS.includes(k) && v !== null) row[k] = dec(v);
    else row[k] = v;
  }
  row.updatedAt = new Date();
}

function fakePrisma() {
  const db: Record<string, Row[]> = { customer: [], customerBill: [], customerAuditLog: [], collectionOwner: [] };
  let ids = 0;
  const withOwner = (row: Row | undefined, include?: Row) =>
    row ? (include?.owner ? { ...row, owner: db.collectionOwner.find((o) => o.id === row.ownerId) ?? null } : { ...row }) : null;
  const table = (name: string) => ({
    findFirst: async ({ where, include }: Row) => withOwner(db[name].find((r) => matches(r, where)), include),
    findUnique: async ({ where, include }: Row) => withOwner(db[name].find((r) => matches(r, where)), include),
    findUniqueOrThrow: async ({ where }: Row) => {
      const row = db[name].find((r) => matches(r, where));
      if (!row) throw new Error(`${name} not found`);
      return { ...row };
    },
    findMany: async ({ where, include, skip, take, orderBy }: Row = {}) =>
      sorted(db[name].filter((r) => matches(r, where)), orderBy)
        .slice(skip ?? 0, take !== undefined ? (skip ?? 0) + take : undefined)
        .map((r) => withOwner(r, include)!),
    count: async ({ where }: Row = {}) => db[name].filter((r) => matches(r, where)).length,
    create: async ({ data }: Row) => {
      // The columns' defaults, as the migration declares them
      const defaults: Row = name === 'customer' ? { active: true, creditCycle: null, ownerId: null, sisterCompany: null } : {};
      const row: Row = { id: `${name}-${++ids}`, createdAt: new Date(), updatedAt: new Date(), ...defaults };
      write(row, data);
      db[name].push(row);
      return { ...row };
    },
    createMany: async ({ data }: Row) => {
      for (const d of data) db[name].push({ id: `${name}-${++ids}`, createdAt: new Date(), ...d });
      return { count: data.length };
    },
    update: async ({ where, data, include }: Row) => {
      const row = db[name].find((r) => matches(r, where));
      if (!row) throw new Error(`${name} not found`);
      write(row, data);
      return withOwner(row, include);
    },
    updateMany: async ({ where, data }: Row) => {
      const rows = db[name].filter((r) => matches(r, where));
      rows.forEach((r) => write(r, data));
      return { count: rows.length };
    },
  });
  const sql: string[] = [];
  const raw = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join('?');
    sql.push(text);
    if (text.includes('FOR UPDATE')) return [];
    if (text.includes('AS open FROM customer_bills')) return [{ open: db.customerBill.filter((b) => b.customerId === values[0] && dec(b.pending).gt(0)).length }];
    if (text.includes('FROM collection_owners')) return db.collectionOwner.filter((o) => o.id === values[0]).map((o) => ({ id: o.id }));
    if (text.includes('pg_advisory_xact_lock')) return 1;
    if (text.includes('INSERT INTO price_refreshes')) return 1;
    // The opening import's reads: the customers a file names, invoices already billed, collections taken
    if (text.includes('SELECT id FROM customers')) return db.customer.filter((c) => c.companyId === values[0]).map((c) => ({ id: c.id }));
    if (text.includes('NOT opening')) return [];
    if (text.includes('AS touched')) return [{ touched: false }];
    throw new Error(`fake SQL: ${text.slice(0, 80)}`);
  };
  const prisma: any = {
    db,
    sql,
    $queryRaw: raw,
    $executeRaw: raw,
    $transaction: async (arg: any) => {
      const saved = Object.fromEntries(Object.entries(db).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]));
      try {
        return await arg(prisma);
      } catch (err) {
        for (const k of Object.keys(db)) db[k] = saved[k];
        throw err;
      }
    },
    openingBalanceState: { findUnique: async () => null },
  };
  for (const name of Object.keys(db)) prisma[name] = table(name);
  return prisma;
}

const SETTINGS = { warnPct: 80, overdueGraceDays: 30 } as any;

const customer = (id: string, over: Row = {}): Row => ({
  id,
  companyId: 'CTL',
  code: id.toUpperCase(),
  name: `Customer ${id}`,
  tallyName: null,
  customerType: 'HORECA',
  channel: 'INSTITUTIONAL',
  channelSource: 'DEFAULT',
  seriesPrefix: 'CW',
  sisterCompany: null,
  gstin: null,
  address: 'Beach Road',
  area: 'Kovalam',
  pincode: '695527',
  distanceKm: dec(12),
  phone: '+91 98470 12345',
  stateCode: '32',
  creditLimit: dec(50000),
  currentOutstanding: ZERO,
  creditDays: 15,
  creditCycle: null,
  active: true,
  minShelfLifeDays: 0,
  priceLevelId: null,
  priceLevelCode: null,
  email: null,
  ownerId: null,
  tallyGroup: 'Sundry Debtors',
  tallyGroupPending: null,
  createdAt: new Date('2026-11-01T04:00:00Z'),
  updatedAt: new Date('2026-11-01T04:00:00Z'),
  ...over,
});

const person = (id: string, roleCode: string, permissions: string[]): RequestUser => ({ id, code: id, name: id, email: `${id}@x`, roleId: roleCode, roleCode, roleName: roleCode, permissions, sessionId: 's', companies: ['CTL', 'FS'] });
const BILLING = person('usr-anjali', 'BILLING', [PERMISSIONS.CUSTOMER_READ, PERMISSIONS.CUSTOMER_MANAGE]);
const SUPERVISOR = person('usr-arun', 'ADMIN', ['*']);
// A role an admin made at run time: the code decides, never the role
const TERMS_CLERK = person('usr-terms', 'CUSTOM_ROLE', [PERMISSIONS.CUSTOMER_MANAGE, PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE]);

function world() {
  const prisma = fakePrisma();
  const db = prisma.db as Record<string, Row[]>;
  db.customer.push(customer('cust-1', { name: 'Hotel Sea Pearl' }), customer('cust-2', { name: 'Fresh Mart', creditDays: 7 }), customer('cust-sister', { name: 'Food Solutions', sisterCompany: 'FS', creditLimit: dec(100000) }));
  const creditStanding: any = {
    rules: async () => SETTINGS,
    displayRules: async () => SETTINGS,
    loadOpenBills: async (ids: string[]) => {
      const out = new Map<string, BillFacts[]>();
      for (const b of db.customerBill.filter((x) => ids.includes(x.customerId) && dec(x.pending).gt(0))) out.set(b.customerId, [...(out.get(b.customerId) ?? []), b as BillFacts]);
      return out;
    },
  };
  const service = new CustomersService(prisma, creditStanding, {} as any, { priceLevels: async () => new Map() } as any);
  const importer = new CustomerImportService(prisma, service);
  const audits = (action?: string) => db.customerAuditLog.filter((a) => !action || a.action === action);
  const row = (id: string) => db.customer.find((c) => c.id === id)!;
  return { prisma, db, service, importer, creditStanding, audits, row };
}

async function refuses(run: () => unknown, status: number, code: string, message?: RegExp) {
  try {
    await run();
  } catch (err: any) {
    assert.ok(err instanceof HttpException, `expected an HTTP refusal, got ${err?.message}`);
    assert.strictEqual(err.getStatus(), status, `status ${err.getStatus()}: ${JSON.stringify(err.getResponse())}`);
    const body = err.getResponse() as Row;
    assert.strictEqual(body.error, code);
    if (message) assert.match(String(body.message), message);
    return body;
  }
  throw new Error(`expected ${status} ${code}, but it went through`);
}

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const validates = (dto: any, value: Row, type: 'body' | 'query' = 'body') => pipe.transform(value, { type, metatype: dto });
async function invalid(dto: any, value: Row, message?: RegExp) {
  try {
    await validates(dto, value);
  } catch (err: any) {
    if (message) assert.match(JSON.stringify(err.getResponse?.() ?? err.message), message);
    return;
  }
  throw new Error(`expected ${JSON.stringify(value)} to be refused`);
}

const allowed = (method: keyof CustomersController, user: RequestUser) => {
  const guard = new PermissionsGuard(new Reflector());
  const context: any = { getHandler: () => CustomersController.prototype[method], getClass: () => CustomersController, switchToHttp: () => ({ getRequest: () => ({ user }) }) };
  try {
    return guard.canActivate(context);
  } catch (err) {
    if (err instanceof ForbiddenException) return false;
    throw err;
  }
};

const MONTHLY_5: CreditCycle = { kind: 'MONTHLY', payDay: 5 };

async function main() {
  console.log(`Process time zone: ${process.env.TZ ?? '(not set)'}, offset ${new Date().getTimezoneOffset()} minutes`);

  // ---------------------------------------------------------------- the one due-date function
  await check('due dates: every case of test/fixtures/due-dates.golden.json, the byte-identical file, in four time zones', () => {
    const bytes = readFileSync(join(process.cwd(), 'test', 'fixtures', 'due-dates.golden.json'));
    assert.ok(createHash('sha256').update(bytes).digest('hex').startsWith('c213ff2b13bf'), 'the golden file is the one order-sales-service runs');
    const golden = JSON.parse(bytes.toString('utf8')) as { cases: { name: string; creditDays: number; creditCycle: CreditCycle | null; billDate: string; dueDate: string }[] };
    assert.ok(golden.cases.length >= 18, `${golden.cases.length} cases`);
    const kinds = new Set(golden.cases.map((c) => c.creditCycle?.kind ?? 'DAYS'));
    assert.deepStrictEqual([...kinds].sort(), ['CUSTOM', 'DAYS', 'HALF_MONTHLY', 'MONTHLY', 'WEEKLY']);
    inEachZone((zone) => {
      for (const c of golden.cases) {
        assert.strictEqual(dueDateFor(c.creditDays, c.creditCycle, c.billDate), c.dueDate, `${zone}: ${c.name}`);
        // Every cycle in the file is one the route accepts (on the day the file was made)
        if (c.creditCycle) assert.strictEqual(creditCycleProblem(c.creditCycle, '2026-11-22'), null, c.name);
      }
    });
  });

  // ---------------------------------------------------------------- the cycle's shape (contract section 1)
  await check('a credit cycle is exactly one of the four kinds, each field a whole number in its range; null is Days', () => {
    const today = '2026-11-22';
    const ok: CreditCycle[] = [
      { kind: 'MONTHLY', payDay: 1 },
      { kind: 'MONTHLY', payDay: 31 },
      { kind: 'HALF_MONTHLY', firstPayDay: 16, secondPayDay: 1 },
      { kind: 'HALF_MONTHLY', firstPayDay: 31, secondPayDay: 15 },
      { kind: 'WEEKLY', periodEndDay: 0, payDay: 6 },
      { kind: 'CUSTOM', periodDays: 1, payAfterDays: 0, startDate: '2020-01-01' },
      { kind: 'CUSTOM', periodDays: 92, payAfterDays: 120, startDate: '2026-11-22' },
    ];
    for (const c of ok) assert.strictEqual(creditCycleProblem(c, today), null, JSON.stringify(c));
    const bad: [unknown, RegExp][] = [
      [{ kind: 'MONTHLY', payDay: 0 }, /payDay must be a whole number from 1 to 31/],
      [{ kind: 'MONTHLY', payDay: 32 }, /from 1 to 31/],
      [{ kind: 'MONTHLY', payDay: 5.5 }, /whole number/],
      [{ kind: 'MONTHLY', payDay: '5' }, /whole number/],
      [{ kind: 'HALF_MONTHLY', firstPayDay: 15, secondPayDay: 1 }, /firstPayDay must be a whole number from 16 to 31/],
      [{ kind: 'HALF_MONTHLY', firstPayDay: 20, secondPayDay: 16 }, /secondPayDay must be a whole number from 1 to 15/],
      [{ kind: 'WEEKLY', periodEndDay: 7, payDay: 1 }, /periodEndDay must be a whole number from 0 to 6 \(0 is Sunday\)/],
      [{ kind: 'WEEKLY', periodEndDay: 6, payDay: -1 }, /payDay must be a whole number from 0 to 6/],
      [{ kind: 'CUSTOM', periodDays: 0, payAfterDays: 0, startDate: '2026-11-01' }, /periodDays must be a whole number from 1 to 92/],
      [{ kind: 'CUSTOM', periodDays: 93, payAfterDays: 0, startDate: '2026-11-01' }, /from 1 to 92/],
      [{ kind: 'CUSTOM', periodDays: 14, payAfterDays: 121, startDate: '2026-11-01' }, /payAfterDays must be a whole number from 0 to 120/],
      [{ kind: 'CUSTOM', periodDays: 14, payAfterDays: 3, startDate: '2026-02-30' }, /startDate must be a real date, YYYY-MM-DD/],
      [{ kind: 'CUSTOM', periodDays: 14, payAfterDays: 3, startDate: '01/11/2026' }, /startDate must be a real date/],
      [{ kind: 'CUSTOM', periodDays: 14, payAfterDays: 3 }, /A CUSTOM cycle takes exactly periodDays, payAfterDays, startDate; missing startDate/],
      [{ kind: 'MONTHLY', payDay: 5, days: 21 }, /A MONTHLY cycle takes exactly payDay; not known: days/],
      [{ kind: 'DAYS', days: 21 }, /kind must be MONTHLY, HALF_MONTHLY, WEEKLY or CUSTOM/],
      [{ payDay: 5 }, /kind must be/],
      ['MONTHLY', /must be null \(Days\) or an object/],
      [[MONTHLY_5], /must be null \(Days\) or an object/],
    ];
    for (const [value, message] of bad) {
      const problem = creditCycleProblem(value, today);
      assert.ok(problem && message.test(problem), `${JSON.stringify(value)}: ${problem}`);
    }
  });

  await check('a Custom cycle may start at most one period after today (D-C7); any start in the past is fine', () => {
    const today = '2026-11-22';
    const custom = (startDate: string): CreditCycle => ({ kind: 'CUSTOM', periodDays: 14, payAfterDays: 3, startDate });
    assert.strictEqual(creditCycleProblem(custom('2026-12-06'), today), null, 'exactly one period ahead');
    assert.strictEqual(creditCycleProblem(custom('2025-01-01'), today), null, 'long ago');
    assert.strictEqual(creditCycleProblem(custom('2026-12-07'), today), 'creditCycle.startDate may be at most one period (14 days) after today: 06 Dec 2026 at the latest');
    // Today is the Indian business date, whatever the machine's zone
    inEachZone(() => assert.strictEqual(creditCycleProblem(custom(addDays(businessToday(), 14))), null));
  });

  // ---------------------------------------------------------------- routes and the DTOs
  await check('PUT /customers/:id/credit-terms needs customer:credit_terms_manage; deactivate and reactivate need customer:manage', () => {
    const meta = (name: keyof CustomersController) => Reflect.getMetadata(PERMISSIONS_KEY, CustomersController.prototype[name]);
    assert.deepStrictEqual(meta('updateCreditTerms'), [PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE]);
    assert.deepStrictEqual(meta('deactivateCustomer'), [PERMISSIONS.CUSTOMER_MANAGE]);
    assert.deepStrictEqual(meta('reactivateCustomer'), [PERMISSIONS.CUSTOMER_MANAGE]);
    assert.strictEqual(Reflect.getMetadata('path', CustomersController.prototype.updateCreditTerms), ':id/credit-terms');
    assert.strictEqual(Reflect.getMetadata('path', CustomersController.prototype.deactivateCustomer), ':id/deactivate');
    assert.strictEqual(Reflect.getMetadata('path', CustomersController.prototype.reactivateCustomer), ':id/reactivate');
    assert.strictEqual(PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE, 'customer:credit_terms_manage');
    // Billing (customer:manage) is refused the terms route; the supervisor's * and any role holding the code pass
    assert.strictEqual(allowed('updateCreditTerms', BILLING), false);
    assert.strictEqual(allowed('updateCreditTerms', SUPERVISOR), true);
    assert.strictEqual(allowed('updateCreditTerms', TERMS_CLERK), true);
    assert.strictEqual(allowed('deactivateCustomer', BILLING), true);
    assert.strictEqual(allowed('deactivateCustomer', person('usr-godown', 'INVENTORY', [PERMISSIONS.CUSTOMER_READ])), false);
    assert.deepStrictEqual([holdsPermission(BILLING, PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE), holdsPermission(SUPERVISOR, PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE)], [false, true]);
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'customers', 'customers.service.ts'), 'utf8');
    assert.doesNotMatch(source, /roleCode\s*===|role\s*===/, 'permissions, never roles');
  });

  await check('the terms DTO needs a reason and refuses a bad cycle or a null count; deactivation needs a reason', async () => {
    const dto = (await validates(UpdateCreditTermsDto, { creditCycle: MONTHLY_5, reason: '  Pays on the 5th  ' })) as UpdateCreditTermsDto;
    assert.deepStrictEqual([dto.creditCycle, dto.reason], [MONTHLY_5, 'Pays on the 5th']);
    const back = (await validates(UpdateCreditTermsDto, { creditCycle: null, creditDays: 21, creditLimit: 75000.5, reason: 'Back to days' })) as UpdateCreditTermsDto;
    assert.deepStrictEqual([back.creditCycle, back.creditDays, back.creditLimit], [null, 21, 75000.5]);
    await invalid(UpdateCreditTermsDto, { creditCycle: MONTHLY_5 }, /reason must be at least 3 characters/);
    await invalid(UpdateCreditTermsDto, { creditCycle: MONTHLY_5, reason: '  ab ' }, /reason must be at least 3 characters/);
    await invalid(UpdateCreditTermsDto, { creditCycle: { kind: 'MONTHLY', payDay: 40 }, reason: 'Pays late' }, /payDay must be a whole number from 1 to 31/);
    await invalid(UpdateCreditTermsDto, { creditDays: null, reason: 'Clear it' }, /creditDays/);
    await invalid(UpdateCreditTermsDto, { creditLimit: null, reason: 'Clear it' }, /creditLimit/);
    await invalid(UpdateCreditTermsDto, { creditDays: 400, reason: 'A year and more' }, /creditDays/);
    await invalid(UpdateCreditTermsDto, { creditLimit: 10.555, reason: 'Paise' }, /creditLimit/);
    await invalid(UpdateCreditTermsDto, { creditDays: 21, reason: 'Who', actorId: 'usr-arun' }, /actorId should not exist/);
    // The edit takes a cycle too, and null (Days)
    assert.deepStrictEqual(((await validates(UpdateCustomerDto, { creditCycle: null })) as Row).creditCycle, null);
    await invalid(UpdateCustomerDto, { creditCycle: { kind: 'WEEKLY', periodEndDay: 6 } }, /missing payDay/);
    await invalid(CustomerStatusDto, {}, /reason must be at least 3 characters/);
    assert.strictEqual(((await validates(CustomerStatusDto, { reason: ' Closed the hotel ' })) as Row).reason, 'Closed the hotel');
    // includeInactive arrives as text
    assert.strictEqual(((await validates(SearchCustomersQueryDto, { includeInactive: 'true' }, 'query')) as Row).includeInactive, true);
    assert.strictEqual(((await validates(ReceivablesOverviewQueryDto, { includeInactive: 'false' }, 'query')) as Row).includeInactive, false);
    await invalid(SearchCustomersQueryDto, { includeInactive: 'yes' });
  });

  // ---------------------------------------------------------------- the terms route
  await check('a terms change is saved with its reason on one CUSTOMER_CREDIT_TERMS_CHANGED line; open bills keep their due dates', async () => {
    const w = world();
    const due = toDbDate('2026-12-07');
    w.db.customerBill.push({ id: 'bill-1', companyId: 'CTL', customerId: 'cust-1', ref: 'CW-00001/26-27', opening: false, billDate: toDbDate('2026-11-22'), billedAt: new Date('2026-11-22T05:00:00Z'), dueDate: due, amount: dec(1000), pending: dec(1000), orderId: 'ord-1' });
    const view: any = await w.service.updateCreditTerms(TERMS_CLERK, 'CTL', 'cust-1', { creditCycle: MONTHLY_5, creditLimit: 124500, reason: 'Pays on the 5th, as agreed' } as UpdateCreditTermsDto);
    assert.deepStrictEqual([view.creditCycle, view.creditLimit, view.creditDays, view.active], [MONTHLY_5, 124500, 15, true]);
    assert.deepStrictEqual(w.row('cust-1').creditCycle, MONTHLY_5);
    const [line] = w.audits();
    assert.strictEqual(w.audits().length, 1);
    assert.strictEqual(line.action, 'CUSTOMER_CREDIT_TERMS_CHANGED');
    assert.strictEqual(line.reason, 'Pays on the 5th, as agreed');
    assert.deepStrictEqual([line.actorId, line.actorRole, line.customerId, line.companyId], ['usr-terms', 'CUSTOM_ROLE', 'cust-1', 'CTL']);
    assert.strictEqual(line.detail, 'Hotel Sea Pearl (CUST-1): Credit limit ₹50,000.00 → ₹1,24,500.00; Credit cycle Days → Monthly, due 5th (1 open bill keeps its due date): Pays on the 5th, as agreed');
    assert.ok(w.db.customerBill[0].dueDate.getTime() === due.getTime(), 'the open bill keeps its due date');
    // Back to Days: the column is the database NULL, and credit days may change in the same request
    const days: any = await w.service.updateCreditTerms(SUPERVISOR, 'CTL', 'cust-1', { creditCycle: null, creditDays: 21, reason: 'Back to 21 days' } as UpdateCreditTermsDto);
    assert.deepStrictEqual([days.creditCycle, days.creditDays, w.row('cust-1').creditCycle], [null, 21, null]);
    assert.match(w.audits()[1].detail, /Credit days 15 → 21; Credit cycle Monthly, due 5th → Days \(1 open bill keeps its due date\): Back to 21 days$/);
    assert.strictEqual(termsLabel({ creditDays: days.creditDays, creditCycle: days.creditCycle }), '21 days');
    // Custom terms in the words analytics and the web use: a padded day and "1 day", never "1 days"
    assert.strictEqual(
      termsLabel({ creditDays: 0, creditCycle: { kind: 'CUSTOM', periodDays: 1, payAfterDays: 1, startDate: '2026-11-01' } }),
      'Every 1 day from 01 Nov 2026, due 1 day after',
    );
    assert.strictEqual(
      termsLabel({ creditDays: 0, creditCycle: { kind: 'CUSTOM', periodDays: 14, payAfterDays: 3, startDate: '2026-11-21' } }),
      'Every 14 days from 21 Nov 2026, due 3 days after',
    );
    // Row lock first, then the open-bill count with the literal pending > 0 (the partial index)
    assert.ok(w.prisma.sql.some((s: string) => /SELECT id FROM customers WHERE id = \?::uuid AND "companyId" = \? FOR UPDATE/.test(s)));
    assert.ok(w.prisma.sql.some((s: string) => /FROM customer_bills WHERE "customerId" = \?::uuid AND pending > 0/.test(s)));
  });

  await check('a terms change refuses the sister company\'s ledger and saves nothing; nothing sent is 400; the same terms audit nothing', async () => {
    const w = world();
    await refuses(() => w.service.updateCreditTerms(SUPERVISOR, 'CTL', 'cust-sister', { creditDays: 30, reason: 'Inter-company' } as UpdateCreditTermsDto), 400, ERROR_CODES.SISTER_TERMS, /Food Solutions is the sister company's own ledger: it keeps its own credit terms/);
    assert.deepStrictEqual([w.row('cust-sister').creditDays, w.audits().length], [15, 0]);
    await refuses(() => w.service.updateCreditTerms(SUPERVISOR, 'CTL', 'cust-1', { reason: 'Nothing' } as UpdateCreditTermsDto), 400, ERROR_CODES.NO_CHANGES);
    await w.service.updateCreditTerms(SUPERVISOR, 'CTL', 'cust-1', { creditDays: 15, creditLimit: 50000, creditCycle: null, reason: 'Same again' } as UpdateCreditTermsDto);
    assert.strictEqual(w.audits().length, 0, 'no change, no line');
    // Another company's customer is the same 404 as none
    w.db.customer.push(customer('cust-fs', { companyId: 'FS' }));
    await refuses(() => w.service.updateCreditTerms(SUPERVISOR, 'CTL', 'cust-fs', { creditDays: 30, reason: 'Wrong book' } as UpdateCreditTermsDto), 404, ERROR_CODES.CUSTOMER_NOT_FOUND);
  });

  // ---------------------------------------------------------------- D-C2: the edit and the import
  await check('PATCH /customers/:id: billing cannot change credit limit, days or cycle (403), may send them back unchanged; holders still can', async () => {
    const w = world();
    const patch = async (user: RequestUser, body: Row) => w.service.updateCustomer(user, 'CTL', 'cust-1', (await validates(UpdateCustomerDto, body)) as UpdateCustomerDto);
    const body = await refuses(() => patch(BILLING, { creditLimit: 80000, phone: '+91 90000 11111' }), 403, ERROR_CODES.CREDIT_TERMS_NOT_ALLOWED, /Only someone allowed to manage credit terms \(customer:credit_terms_manage\) can change the credit limit\. Send the other changes without it, or ask the supervisor\./);
    assert.deepStrictEqual(body.details, { fields: ['creditLimit'] });
    await refuses(() => patch(BILLING, { creditDays: 30 }), 403, ERROR_CODES.CREDIT_TERMS_NOT_ALLOWED, /credit days/);
    await refuses(() => patch(BILLING, { creditCycle: MONTHLY_5 }), 403, ERROR_CODES.CREDIT_TERMS_NOT_ALLOWED, /credit cycle/);
    assert.deepStrictEqual([w.row('cust-1').phone, Number(w.row('cust-1').creditLimit), w.audits().length], ['+91 98470 12345', 50000, 0], 'nothing saved');
    // The whole form posted back with the terms as they are: only the phone changes, on CUSTOMER_EDITED
    const saved: any = await patch(BILLING, { creditLimit: 50000, creditDays: 15, creditCycle: null, phone: '+91 90000 11111' });
    assert.strictEqual(saved.phone, '+91 90000 11111');
    assert.deepStrictEqual(w.audits().map((a) => a.action), ['CUSTOMER_EDITED']);
    // A holder still sets them on the edit (D-C2), on the terms line
    const held: any = await patch(TERMS_CLERK, { creditDays: 30, creditCycle: { kind: 'WEEKLY', periodEndDay: 6, payDay: 1 } });
    assert.deepStrictEqual([held.creditDays, held.creditCycle], [30, { kind: 'WEEKLY', periodEndDay: 6, payDay: 1 }]);
    assert.strictEqual(w.audits('CUSTOMER_CREDIT_TERMS_CHANGED')[0].detail, 'Hotel Sea Pearl (CUST-1): Credit days 15 → 30; Credit cycle Days → Weekly to Saturday, due Monday');
    // Not even a holder changes the sister company's terms through the edit
    await refuses(() => w.service.updateCustomer(SUPERVISOR, 'CTL', 'cust-sister', { creditLimit: 1 } as UpdateCustomerDto), 400, ERROR_CODES.SISTER_TERMS);
  });

  await check('the customer import refuses a row changing credit terms without the permission; a holder\'s import applies and audits it', async () => {
    const w = world();
    const header = 'code,name,credit_limit,credit_days,phone';
    const changed = `${header}\nCUST-1,,80000,,+91 90000 22222\nCUST-2,,,,+91 90000 33333\n`;
    const preview: any = await w.importer.previewImport(BILLING, 'CTL', changed, { page: 1, limit: 25, skip: 0 } as any);
    assert.deepStrictEqual([preview.valid, preview.invalid, preview.updates], [1, 1, 1]);
    assert.strictEqual(preview.items[0].line, 2);
    assert.match(preview.items[0].error, /^Credit limit ₹50,000\.00 → ₹80,000\.00: only someone allowed to manage credit terms \(customer:credit_terms_manage\) can change them\. Leave credit_limit and credit_days as exported, or blank, or ask the supervisor\.$/);
    await refuses(() => w.importer.importCsv(BILLING, 'CTL', changed), 400, ERROR_CODES.ROWS_REFUSED, /first: line 2, Credit limit/);
    assert.strictEqual(Number(w.row('cust-1').creditLimit), 50000, 'nothing applied');
    // The cells as exported are no change: billing's file applies
    const asExported = `${header}\nCUST-1,,50000.00,15,+91 90000 22222\n`;
    assert.deepStrictEqual(await w.importer.importCsv(BILLING, 'CTL', asExported), { created: 0, updated: 1 });
    // The supervisor's file changes the terms, on their own audit line
    assert.deepStrictEqual(await w.importer.importCsv(SUPERVISOR, 'CTL', changed), { created: 0, updated: 2 });
    assert.strictEqual(Number(w.row('cust-1').creditLimit), 80000);
    assert.match(w.audits('CUSTOMER_CREDIT_TERMS_CHANGED')[0].detail, /Credit limit ₹50,000\.00 → ₹80,000\.00 \(customer CSV, line 2\)/);
  });

  await check('POST /customers: without the permission a new customer is a cash customer, and credit sent is refused (403), not dropped', async () => {
    const w = world();
    const base = { code: 'C-NEW', name: 'Hotel Blue Moon', customerType: 'HORECA', address: 'Beach Road', area: 'Kovalam', pincode: '695527', distanceKm: 5, phone: '+91 98470 55555', stateCode: '32' };
    const create = async (user: RequestUser, extra: Row = {}) => w.service.createCustomer(user, 'CTL', (await validates(CreateCustomerDto, { ...base, ...extra })) as CreateCustomerDto);
    for (const [extra, field] of [[{ creditLimit: 50000 }, 'credit limit'], [{ creditDays: 15 }, 'credit days'], [{ creditCycle: MONTHLY_5 }, 'credit cycle']] as const) {
      const body = await refuses(() => create(BILLING, extra), 403, ERROR_CODES.CREDIT_TERMS_NOT_ALLOWED, new RegExp(`can give a new customer credit \\(${field}\\)\\. Leave them out to add a cash customer, or ask the supervisor\\.`));
      assert.strictEqual(body.details.fields.length, 1);
    }
    assert.deepStrictEqual([w.db.customer.length, w.audits().length], [3, 0], 'nothing created');
    // Left out: a cash customer. The cash terms written out pass too
    const cash: any = await create(BILLING);
    assert.deepStrictEqual([cash.creditLimit, cash.creditDays, cash.creditCycle, cash.active], [0, 0, null, true]);
    assert.match(w.audits('CUSTOMER_CREATED')[0].detail, /credit 0\.00 for 0 days/);
    const zeros: any = await create(BILLING, { code: 'C-ZERO', creditLimit: 0, creditDays: 0, creditCycle: null });
    assert.deepStrictEqual([zeros.creditLimit, zeros.creditDays, zeros.creditCycle], [0, 0, null]);
    // A holder gives credit, a cycle included, on the created line
    const credit: any = await create(TERMS_CLERK, { code: 'C-CREDIT', creditLimit: 124500, creditDays: 21, creditCycle: MONTHLY_5 });
    assert.deepStrictEqual([credit.creditLimit, credit.creditDays, credit.creditCycle], [124500, 21, MONTHLY_5]);
    assert.deepStrictEqual(w.db.customer.find((c) => c.code === 'C-CREDIT')!.creditCycle, MONTHLY_5);
    assert.match(w.audits('CUSTOMER_CREATED')[2].detail, /credit 124500\.00 for 21 days, cycle Monthly, due 5th/);
    // The create DTO: credit fields optional, never null
    await invalid(CreateCustomerDto, { ...base, creditLimit: null }, /creditLimit/);
    await invalid(CreateCustomerDto, { ...base, creditDays: null }, /creditDays/);
    await invalid(CreateCustomerDto, { ...base, creditCycle: { kind: 'MONTHLY', payDay: 0 } }, /payDay/);
  });

  await check('a new customer in the import: blank credit cells make a cash customer; credit is a refused row without the permission', async () => {
    const w = world();
    const header = 'code,name,customer_type,address,area,pincode,state_code,phone,credit_limit,credit_days';
    const row = (code: string, limit = '', days = '') => `${code},Hotel ${code},HORECA,Beach Road,Kovalam,695527,32,+91 98470 12345,${limit},${days}`;
    const file = `${header}\n${row('N-1')}\n${row('N-2', '50000', '15')}\n${row('N-3', '0', '0')}\n`;
    const preview: any = await w.importer.previewImport(BILLING, 'CTL', file, { page: 1, limit: 25, skip: 0 } as any);
    assert.deepStrictEqual([preview.valid, preview.invalid, preview.creates], [2, 1, 2]);
    assert.strictEqual(preview.items[0].error, 'Credit limit ₹50,000.00; Credit days 15: only someone allowed to manage credit terms (customer:credit_terms_manage) can give a new customer credit. Leave credit_limit and credit_days blank for a cash customer, or ask the supervisor.');
    await refuses(() => w.importer.importCsv(BILLING, 'CTL', file), 400, ERROR_CODES.ROWS_REFUSED, /first: line 3, Credit limit/);
    assert.strictEqual(w.db.customer.length, 3, 'nothing added');
    assert.deepStrictEqual(await w.importer.importCsv(BILLING, 'CTL', `${header}\n${row('N-1')}\n${row('N-3', '0', '0')}\n`), { created: 2, updated: 0 });
    assert.deepStrictEqual(w.db.customer.filter((c) => c.code.startsWith('N-')).map((c) => [c.code, Number(c.creditLimit), c.creditDays, c.creditCycle]), [['N-1', 0, 0, null], ['N-3', 0, 0, null]]);
    // The supervisor's file gives the new customer credit
    assert.deepStrictEqual(await w.importer.importCsv(SUPERVISOR, 'CTL', `${header}\n${row('N-2', '50000', '15')}\n`), { created: 1, updated: 0 });
    const n2 = w.db.customer.find((c) => c.code === 'N-2')!;
    assert.deepStrictEqual([Number(n2.creditLimit), n2.creditDays], [50000, 15]);
  });

  await check('tally_group in the import: the owner of the group Tally holds the ledger in, added once when the book has none, with nothing pending for Tally', async () => {
    const w = world();
    // Read anew each time: a refused import puts the tables back
    const owners = () => w.db.collectionOwner;
    owners().push({ id: 'own-b', companyId: 'CTL', name: 'Billing counter', nameKey: 'billing counter', title: null, tallyGroup: 'BILLING', staffUserId: null, active: true });
    const header = 'code,name,customer_type,address,area,pincode,state_code,phone,tally_group';
    const fresh = (code: string, group: string) => `${code},Hotel ${code},HORECA,Beach Road,Kovalam,695527,32,+91 98470 12345,${group}`;
    const file = `${header}\nCUST-1,,,,,,,,ROUTE ONE\nCUST-2,,,,,,,,Billing\n${fresh('N-1', 'Route One')}\n${fresh('N-2', 'Sundry Debtors')}\n`;
    // Assigning needs customer:owner_assign, a new owner settings:manage
    await refuses(() => w.importer.importCsv(BILLING, 'CTL', file), 400, ERROR_CODES.ROWS_REFUSED, /customer:owner_assign/);
    const assigner = person('usr-assign', 'CUSTOM_ROLE', [PERMISSIONS.CUSTOMER_MANAGE, PERMISSIONS.CUSTOMER_OWNER_ASSIGN]);
    await refuses(() => w.importer.importCsv(assigner, 'CTL', file), 400, ERROR_CODES.ROWS_REFUSED, /ROUTE ONE has no collection owner yet.*settings:manage/);
    assert.strictEqual(owners().length, 1, 'nothing added');
    assert.deepStrictEqual(await w.importer.importCsv(SUPERVISOR, 'CTL', file), { created: 2, updated: 2 });
    const route = owners().find((o) => o.tallyGroup === 'ROUTE ONE')!;
    assert.deepStrictEqual([owners().length, route.name], [2, 'ROUTE ONE'], 'one owner for both rows');
    const placed = (code: string) => { const c = w.db.customer.find((x) => x.code === code)!; return [c.ownerId, c.tallyGroup, c.tallyGroupPending ?? null]; };
    assert.deepStrictEqual([placed('CUST-1'), placed('CUST-2'), placed('N-1'), placed('N-2')], [[route.id, 'ROUTE ONE', null], ['own-b', 'BILLING', null], [route.id, 'ROUTE ONE', null], [null, null, null]]);
    assert.deepStrictEqual([w.audits('OWNER_CREATED').length, w.audits('CUSTOMER_OWNER_CHANGED').length], [1, 2]);
  });

  // ---------------------------------------------------------------- M3: deactivate and reactivate
  await check('deactivate and reactivate: audited with the reason, once; lists leave inactive customers out unless includeInactive=true', async () => {
    const w = world();
    const list = async (query: Row = {}) => ((await w.service.searchCustomers('CTL', (await validates(SearchCustomersQueryDto, query, 'query')) as SearchCustomersQueryDto)) as any).items.map((c: any) => c.id);
    assert.deepStrictEqual((await list()).sort(), ['cust-1', 'cust-2', 'cust-sister']);
    w.row('cust-1').currentOutstanding = dec(124500);
    const off: any = await w.service.setActive(BILLING, 'CTL', 'cust-1', false, { reason: 'Hotel closed' });
    assert.strictEqual(off.active, false);
    await w.service.setActive(BILLING, 'CTL', 'cust-1', false, { reason: 'Clicked twice' });
    assert.deepStrictEqual(w.audits().map((a) => [a.action, a.reason]), [['CUSTOMER_DEACTIVATED', 'Hotel closed']], 'one line');
    assert.strictEqual(w.audits()[0].detail, 'Hotel Sea Pearl (CUST-1) deactivated: left out of lists and new orders, history kept; ₹1,24,500.00 still outstanding: Hotel closed');
    assert.deepStrictEqual((await list()).sort(), ['cust-2', 'cust-sister']);
    assert.deepStrictEqual((await list({ includeInactive: 'true' })).sort(), ['cust-1', 'cust-2', 'cust-sister']);
    assert.deepStrictEqual(await list({ search: 'pearl' }), [], 'a search leaves it out too');
    // History: one customer by id still reads, inactive
    assert.strictEqual(((await w.service.getCustomer('CTL', 'cust-1')) as any).active, false);
    const on: any = await w.service.setActive(SUPERVISOR, 'CTL', 'cust-1', true, { reason: 'Reopened under new management' });
    assert.strictEqual(on.active, true);
    assert.deepStrictEqual(w.audits().map((a) => a.action), ['CUSTOMER_DEACTIVATED', 'CUSTOMER_REACTIVATED']);
    assert.strictEqual(w.audits()[1].detail, 'Hotel Sea Pearl (CUST-1) reactivated: back in lists and open to new orders: Reopened under new management');
    assert.deepStrictEqual((await list()).sort(), ['cust-1', 'cust-2', 'cust-sister']);
    await refuses(() => w.service.setActive(BILLING, 'FS', 'cust-1', false, { reason: 'Wrong book' }), 404, ERROR_CODES.CUSTOMER_NOT_FOUND);
  });

  await check('the receivables overview keeps an inactive customer that owes money; one owing nothing only with includeInactive', () => {
    const svc = Object.create(ReceivablesService.prototype) as any;
    const sqlOf = (query: Row) => (svc.overviewFilter('CTL', query, '2026-11-22') as Prisma.Sql).sql;
    assert.match(sqlOf({}), /\(c\.active OR c\."currentOutstanding" > 0\)/);
    assert.doesNotMatch(sqlOf({ includeInactive: true }), /c\.active/);
    // The row says so, for the screen to mark it (proved with rows on PostgreSQL in test/credit-notes-exercise.ts)
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'receivables', 'receivables.service.ts'), 'utf8');
    assert.match(source, /customerType: c\.customerType,\s+\/\/[^\n]*\n\s+active: c\.active,/);
    // Overdue in the overview: a DATE before today's business date, bound as a date
    assert.match(sqlOf({ overdue: true }), /b\."dueDate" < \?::date/);
    const bounds = (svc.overviewFilter('CTL', { bucket: ['D0_7'] }, '2026-11-22') as Prisma.Sql).values;
    assert.deepStrictEqual(bounds.slice(1), ['2026-11-15', '2026-11-22'], 'the bucket bounds are business dates');
    const schema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8');
    assert.match(schema, /@@index\(\[companyId, active, name, id\]\)/);
    assert.match(schema, /@@index\(\[companyId, active, currentOutstanding\(sort: Desc\), id\(sort: Desc\)\]\)/);
  });

  // ---------------------------------------------------------------- due dates as DATEs
  await check('overdue and ageing on DATE due dates: due today is not overdue, due yesterday is 1 day, at the IST midnight boundary, in four zones', () => {
    const bill = (ref: string, due: string, pending = 100): BillFacts => ({ id: ref, customerId: 'c', ref, billDate: toDbDate(addDays(due, -15)), dueDate: toDbDate(due), amount: dec(pending), pending: dec(pending), orderId: null });
    inEachZone((zone) => {
      // 23:59:59 IST on 22 Nov 2026, then midnight IST on 23 Nov
      const late = new Date('2026-11-22T18:29:59Z');
      const midnight = new Date('2026-11-22T18:30:00Z');
      assert.deepStrictEqual([daysOverdue(toDbDate('2026-11-22'), late), daysOverdue(toDbDate('2026-11-22'), midnight)], [0, 1], zone);
      assert.deepStrictEqual([daysOverdue('2026-11-21', late), daysOverdue('2026-11-23', midnight)], [1, 0], zone);
      // As loadOpenBills reads them: oldest bill first (PostgreSQL orders them; ageBills keeps that order)
      const aged = ageBills([bill('MONTH', '2026-10-22'), bill('YESTERDAY', '2026-11-21', 250), bill('TODAY', '2026-11-22')], late);
      assert.deepStrictEqual(aged.map((b) => [b.ref, b.dueDate, b.overdueDays, ageBucket(b.overdueDays)]), [
        ['MONTH', '2026-10-22', 31, 'D30_PLUS'],
        ['YESTERDAY', '2026-11-21', 1, 'D0_7'],
        ['TODAY', '2026-11-22', 0, 'CURRENT'],
      ], zone);
      const standing = assessCredit({ creditLimit: dec(100000), currentOutstanding: dec(450) }, [bill('TODAY', '2026-11-22'), bill('YESTERDAY', '2026-11-21', 250)], SETTINGS, ZERO, 'CREDIT', late);
      assert.deepStrictEqual([standing.overdueAmount, standing.oldestOverdueDays], [250, 1], `${zone}: only yesterday's bill is overdue`);
      const dueToday = assessCredit({ creditLimit: dec(100000), currentOutstanding: dec(100) }, [bill('TODAY', '2026-11-22')], SETTINGS, ZERO, 'CREDIT', late);
      assert.deepStrictEqual([dueToday.overdueAmount, dueToday.stage], [0, 'GOOD'], `${zone}: due today is not overdue`);
    });
  });

  await check('charged_to_account stores the event\'s due date as that DATE, whatever the process time zone', async () => {
    const created: Row[] = [];
    const prisma: any = {
      customer: { findUnique: async () => ({ ...customer('cust-1') }), update: async () => ({ ...customer('cust-1'), currentOutstanding: dec(1000) }) },
      customerBill: { findUnique: async () => null, create: async ({ data }: Row) => created.push(data) },
      $transaction: async (fn: any) => fn(prisma),
    };
    const creditStanding: any = { rules: async () => SETTINGS, displayRules: async () => SETTINGS, loadOpenBills: async () => new Map(), emitBreach: async () => undefined };
    const svc = new ReceivablesService(prisma, {} as any, creditStanding, {} as any, {} as any, {} as any);
    const start = process.env.TZ;
    try {
      for (const zone of ZONES) {
        process.env.TZ = zone;
        await svc.handleChargedToAccount({ orderId: 'ord-1', companyId: 'CTL', customerId: 'cust-1', invoiceNo: 'CW-00001/26-27', amount: 1000, billedAt: '2026-11-22T17:00:00.000Z', dueDate: '2026-12-13' });
        // 19:00 UTC is 00:30 IST the next day: with no invoiceDate the bill takes billedAt's business date in the business zone
        await svc.handleChargedToAccount({ orderId: 'ord-2', companyId: 'CTL', customerId: 'cust-1', invoiceNo: 'CW-00002/26-27', amount: 1000, billedAt: '2026-11-22T19:00:00.000Z', dueDate: '2026-12-14' });
        // The event's invoiceDate, when it carries one, is the bill's date as it came
        await svc.handleChargedToAccount({ orderId: 'ord-3', companyId: 'CTL', customerId: 'cust-1', invoiceNo: 'CW-00003/26-27', amount: 1000, billedAt: '2026-11-22T19:00:00.000Z', invoiceDate: '2026-11-22', dueDate: '2026-12-13' });
      }
    } finally {
      if (start === undefined) delete process.env.TZ;
      else process.env.TZ = start;
    }
    // UTC midnight of the date: Prisma writes that DATE as 2026-12-13 (the old code wrote IST midnight, 18:30 the day before)
    const each = (rows: string[][]) => ZONES.flatMap(() => rows);
    assert.deepStrictEqual(
      created.map((d) => [d.ref, (d.billDate as Date).toISOString(), (d.billedAt as Date).toISOString(), (d.dueDate as Date).toISOString()]),
      each([
        ['CW-00001/26-27', '2026-11-22T00:00:00.000Z', '2026-11-22T17:00:00.000Z', '2026-12-13T00:00:00.000Z'],
        ['CW-00002/26-27', '2026-11-23T00:00:00.000Z', '2026-11-22T19:00:00.000Z', '2026-12-14T00:00:00.000Z'],
        ['CW-00003/26-27', '2026-11-22T00:00:00.000Z', '2026-11-22T19:00:00.000Z', '2026-12-13T00:00:00.000Z'],
      ]),
    );
  });

  await check('Only a bill that takes the customer past the limit alerts: a credit check never does, nor a bill of one inside the limit with an old bill', async () => {
    const alerts: Row[] = [];
    const outbox: any = { add: async (_tx: unknown, event: Row) => void alerts.push(event.value) };
    const settings: any = { getSettings: async () => SETTINGS, creditRulesForDisplay: async () => SETTINGS };
    const old = { customerId: 'cust-1', bills: 1, overdue: 100, oldest_days: 400, oldest_ref: 'OLD', risk: 40000, a0: 0, n0: 0, a1: 0, n1: 0, a2: 0, n2: 0, a3: 0, n3: 0, a4: 100, n4: 1 };
    const post = async (creditLimit: number, owedAfter: number) => {
      const row = { ...customer('cust-1'), creditLimit: dec(creditLimit), currentOutstanding: dec(owedAfter) };
      const prisma: any = {
        customer: { findUnique: async () => row, findFirst: async () => row, update: async () => row },
        customerBill: { findUnique: async () => null, create: async () => undefined },
        $queryRaw: async (sql: TemplateStringsArray) => (sql.join('').includes('oldest_days') ? [old] : []),
        $transaction: async (fn: any) => fn(prisma),
      };
      const standing = new CreditStandingService(prisma, outbox, settings);
      alerts.length = 0;
      const checked = await standing.checkCredit('CTL', 'cust-1', 100);
      assert.deepStrictEqual([checked.allowed, alerts.length], [false, 0], 'a blocked credit check only answers');
      const svc = new ReceivablesService(prisma, {} as any, standing, {} as any, {} as any, {} as any);
      await svc.handleChargedToAccount({ orderId: 'ord-1', companyId: 'CTL', customerId: 'cust-1', invoiceNo: 'CW-00001/26-27', amount: 100, billedAt: '2026-11-22T17:00:00.000Z', dueDate: '2026-12-13' });
      return alerts.map((a) => [a.trigger, a.currentOutstanding, a.creditLimit]);
    };
    assert.deepStrictEqual(await post(1000, 1000), [], 'at the limit, with a bill long overdue');
    assert.deepStrictEqual(await post(1000, 1001), [['BILL_POSTED', 1001, 1000]], 'past the limit');
    assert.deepStrictEqual(await post(0, 100), [['BILL_POSTED', 100, 0]], 'on account with no limit');
  });

  await check('P9 contract: the init has every instant as timestamptz, billDate and chequeDate as dates, and runs the database in UTC; the views read the zone from business_time_zone()', () => {
    const migration = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r/g, '');
    assert.doesNotMatch(migration, /TIMESTAMP\(3\)/, 'no timestamp without time zone');
    assert.match(migration, /"billDate" DATE NOT NULL,\n\s+"billedAt" TIMESTAMPTZ\(3\),/);
    assert.match(migration, /"chequeDate" DATE,/);
    const handKept = migration.slice(migration.indexOf('-- Hand-kept'));
    assert.ok(handKept.includes(`DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC'); END $$;`), 'the database runs in UTC');
    assert.doesNotMatch(migration, /Asia\/Kolkata|business_time_zone/, 'no zone is written in the migration');
    const schema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8').replace(/\r/g, '');
    const plain = schema.split('\n').filter((l) => /\bDateTime\b/.test(l) && !/@db\.(Timestamptz\(3\)|Date\b)/.test(l));
    assert.deepStrictEqual(plain, [], 'every DateTime is an instant (Timestamptz(3)) or a business date (Date)');
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
    assert.doesNotMatch(views, /Asia\/Kolkata|[+-]05:30|AT TIME ZONE 'UTC'\) AT TIME ZONE|current_setting/, 'no zone written in the views');
    assert.match(views, /IF to_regprocedure\('business_time_zone\(\)'\) IS NULL THEN\n\s+CREATE FUNCTION business_time_zone\(\) RETURNS text LANGUAGE plpgsql STABLE AS \$stub\$/);
    assert.match(views, /RAISE EXCEPTION 'The business time zone is not set in this database: run scripts\/set-business-zone\.js'/);
    assert.match(views, /GRANT EXECUTE ON FUNCTION business_time_zone\(\) TO choice_customer_reader;/);
    // The function is created before the first view that calls it, and granted after the reader role exists
    assert.ok(views.indexOf('CREATE FUNCTION business_time_zone()') < views.indexOf('CREATE OR REPLACE VIEW'));
    assert.ok(views.indexOf('CREATE ROLE choice_customer_reader') < views.indexOf('GRANT EXECUTE ON FUNCTION business_time_zone()'));
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    assert.match(pkg.scripts['db:views'], /contract-views\.sql .*&& node scripts\/set-business-zone\.js$/);
    const docker = readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8').replace(/\r/g, '');
    assert.strictEqual((docker.match(/^ENV TZ=UTC$/gm) ?? []).length, 2, 'TZ=UTC in the builder and the runner');
    const env = readFileSync(join(process.cwd(), '.env.example'), 'utf8');
    assert.match(env, /^BUSINESS_TIME_ZONE=Asia\/Kolkata\r?$/m);
    assert.doesNotMatch(env, /BUSINESS_TIMEZONE_OFFSET_MINUTES/);
  });

  await check('the opening import gives a blank due date by the customer\'s terms (dueDateFor), a Monthly cycle included', async () => {
    const w = world();
    w.row('cust-2').creditCycle = { kind: 'MONTHLY', payDay: 31 };
    const opening = new OpeningService(w.prisma, {} as any);
    const csv = 'customer,bill_ref,bill_date,due_date,amount\nCUST-1,OB-1,2026-11-01,,1000\nCUST-2,OB-2,2026-01-15,,2000\nCUST-2,OB-3,2026-01-15,2026-01-20,500\n';
    const preview: any = await opening.previewBills('CTL', csv, { page: 1, limit: 25, skip: 0 } as any);
    assert.strictEqual(preview.invalid, 0, JSON.stringify(preview.items.filter((r: any) => !r.ok)));
    assert.deepStrictEqual(preview.items.map((r: any) => r.cells[3]), ['2026-11-16', '2026-02-28', '2026-01-20']);
  });

  await check('contract: the views append credit_cycle, active and staff_user_id last, the Tally key carries the terms, "dueDate" is a DATE', () => {
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
    const body = (view: string) => new RegExp(`CREATE OR REPLACE VIEW ${view} AS([\\s\\S]*?);\\n`).exec(views)![1];
    const lastColumns = (view: string, n: number) => {
      const select = body(view).split(/\nFROM /)[0];
      return select.split(',\n').map((c) => c.trim().split(/\s+AS\s+/).pop()!.trim()).slice(-n);
    };
    assert.deepStrictEqual(lastColumns('v_customer_credit_snapshot', 6), ['oldest_overdue_ref', 'credit_cycle', 'active', 'min_shelf_life_days', 'price_level_id', 'price_level_code']);
    assert.deepStrictEqual(lastColumns('v_analytics_customers', 3), ['on_account', 'credit_cycle', 'channel_key']);
    assert.deepStrictEqual(lastColumns('v_analytics_collection_owners', 2), ['title', 'staff_user_id']);
    assert.deepStrictEqual(lastColumns('v_tally_customers', 3), ['ready', 'credit_cycle', 'price_level_code']);
    assert.match(body('v_tally_customers'), /COALESCE\(c\."tallyGroupPending", c\."tallyGroup", ''\)\s+\|\| '\|' \|\| c\."creditDays"::text\s+\|\| '\|' \|\| COALESCE\(c\."creditCycle"::text, ''\) AS key/);
    assert.match(body('v_customer_credit_snapshot'), /b\."dueDate" < \(now\(\) AT TIME ZONE business_time_zone\(\)\)::date/);
    // No IST-midnight-in-UTC arithmetic on the due date anywhere
    assert.doesNotMatch(views, /"dueDate" AT TIME ZONE/);
    assert.doesNotMatch(views, /date_trunc\('day', now\(\) AT TIME ZONE/);
    for (const v of ['v_customer_credit_snapshot', 'v_analytics_customers', 'v_analytics_collection_owners', 'v_tally_customers']) {
      assert.match(views, new RegExp(`GRANT SELECT ON [^;]*\\b${v}\\b[^;]*TO choice_customer_reader;`), `${v} granted to the reader`);
    }
    const migration = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    assert.match(migration, /"dueDate" DATE NOT NULL,/);
    assert.match(migration, /"creditCycle" JSONB,\r?\n\s+"active" BOOLEAN NOT NULL DEFAULT true,/);
    assert.match(migration, /CREATE INDEX "customer_bills_companyId_dueDate_id_open_idx" ON "customer_bills"\("companyId", "dueDate", "id"\) WHERE "pending" > 0;/);
    assert.match(migration, /CREATE INDEX "customer_bills_companyId_open_idx" ON "customer_bills"\("companyId"\) WHERE "pending" > 0;/);
    // No code compares a due date with the start of the business day as an instant any more
    for (const file of ['customers/customers.service.ts', 'customers/owners.service.ts', 'receivables/receivables.service.ts', 'customers/credit-standing.service.ts']) {
      const text = readFileSync(join(process.cwd(), 'src', 'modules', file), 'utf8');
      assert.doesNotMatch(text, /startOfBusinessToday|businessDayRange\(event\.dueDate\)|"dueDate"[^\n]*::timestamp/, file);
    }
  });

  // ---------------------------------------------------------------- minimum shelf life (release 0.1.0 A7, D-B7)
  // Billing holds customer:shelf_life_manage by default (auth-staff-service); here the code decides, never the role
  const SHELF_CLERK = person('usr-billing', 'BILLING', [PERMISSIONS.CUSTOMER_READ, PERMISSIONS.CUSTOMER_MANAGE, PERMISSIONS.CUSTOMER_SHELF_LIFE_MANAGE]);

  await check('A7: PUT /customers/:id/shelf-life needs customer:shelf_life_manage; billing without the code, or the godown, is refused', () => {
    const meta = (name: keyof CustomersController) => Reflect.getMetadata(PERMISSIONS_KEY, CustomersController.prototype[name]);
    assert.strictEqual(PERMISSIONS.CUSTOMER_SHELF_LIFE_MANAGE, 'customer:shelf_life_manage');
    assert.deepStrictEqual(meta('updateShelfLife'), [PERMISSIONS.CUSTOMER_SHELF_LIFE_MANAGE]);
    assert.strictEqual(Reflect.getMetadata('path', CustomersController.prototype.updateShelfLife), ':id/shelf-life');
    assert.strictEqual(Reflect.getMetadata('method', CustomersController.prototype.updateShelfLife), 2, 'PUT');
    assert.strictEqual(allowed('updateShelfLife', SHELF_CLERK), true);
    assert.strictEqual(allowed('updateShelfLife', SUPERVISOR), true);
    assert.strictEqual(allowed('updateShelfLife', BILLING), false, 'customer:manage alone does not set it');
    assert.strictEqual(allowed('updateShelfLife', TERMS_CLERK), false, 'nor credit terms');
    assert.strictEqual(allowed('updateShelfLife', person('usr-godown', 'INVENTORY', [PERMISSIONS.CUSTOMER_READ])), false);
  });

  await check('A7: the shelf-life DTO takes whole days from 0 to 365 and a reason of at least 3 characters, nothing else', async () => {
    const dto = (await validates(UpdateShelfLifeDto, { minShelfLifeDays: '30', reason: '  Lulu takes 30 days at least  ' })) as UpdateShelfLifeDto;
    assert.deepStrictEqual([dto.minShelfLifeDays, dto.reason], [30, 'Lulu takes 30 days at least']);
    assert.strictEqual(((await validates(UpdateShelfLifeDto, { minShelfLifeDays: 0, reason: 'No minimum' })) as UpdateShelfLifeDto).minShelfLifeDays, 0);
    assert.strictEqual(((await validates(UpdateShelfLifeDto, { minShelfLifeDays: 365, reason: 'A year' })) as UpdateShelfLifeDto).minShelfLifeDays, 365);
    await invalid(UpdateShelfLifeDto, { minShelfLifeDays: 366, reason: 'Too long' }, /from 0 to 365 days/);
    await invalid(UpdateShelfLifeDto, { minShelfLifeDays: -1, reason: 'Negative' }, /from 0 to 365 days/);
    await invalid(UpdateShelfLifeDto, { minShelfLifeDays: 7.5, reason: 'Half a day' }, /whole number of days/);
    await invalid(UpdateShelfLifeDto, { reason: 'No number' }, /minShelfLifeDays/);
    await invalid(UpdateShelfLifeDto, { minShelfLifeDays: 30 }, /reason must be at least 3 characters/);
    await invalid(UpdateShelfLifeDto, { minShelfLifeDays: 30, reason: ' ab ' }, /reason must be at least 3 characters/);
    await invalid(UpdateShelfLifeDto, { minShelfLifeDays: 30, reason: 'Who', actorId: 'usr-arun' }, /actorId should not exist/);
    // Only this route sets it: the customer edit refuses the field
    await invalid(UpdateCustomerDto, { minShelfLifeDays: 30 }, /minShelfLifeDays should not exist/);
  });

  await check('A7: a shelf-life change is saved with its reason on one CUSTOMER_SHELF_LIFE_CHANGED line, under the row lock; the view carries it', async () => {
    const w = world();
    const view: any = await w.service.updateShelfLife(SHELF_CLERK, 'CTL', 'cust-1', { minShelfLifeDays: 30, reason: 'Hotel buys for a month' } as UpdateShelfLifeDto);
    assert.strictEqual(view.minShelfLifeDays, 30);
    assert.strictEqual(w.row('cust-1').minShelfLifeDays, 30);
    const lines = w.audits();
    assert.strictEqual(lines.length, 1);
    assert.deepStrictEqual(
      [lines[0].action, lines[0].reason, lines[0].actorId, lines[0].actorRole, lines[0].customerId, lines[0].companyId],
      ['CUSTOMER_SHELF_LIFE_CHANGED', 'Hotel buys for a month', 'usr-billing', 'BILLING', 'cust-1', 'CTL'],
    );
    assert.strictEqual(lines[0].detail, 'Hotel Sea Pearl (CUST-1): minimum shelf life none → 30 days: Hotel buys for a month');
    assert.ok(w.prisma.sql.some((s: string) => /SELECT id FROM customers WHERE id = \?::uuid AND "companyId" = \? FOR UPDATE/.test(s)), 'row lock first');
    // Back to none, and one day in the words the line uses
    await w.service.updateShelfLife(SUPERVISOR, 'CTL', 'cust-1', { minShelfLifeDays: 1, reason: 'Anything not expired' } as UpdateShelfLifeDto);
    await w.service.updateShelfLife(SUPERVISOR, 'CTL', 'cust-1', { minShelfLifeDays: 0, reason: 'No minimum now' } as UpdateShelfLifeDto);
    assert.deepStrictEqual(w.audits().map((a) => a.detail.split(': ')[1]), ['minimum shelf life none → 30 days', 'minimum shelf life 30 days → 1 day', 'minimum shelf life 1 day → none']);
    assert.strictEqual(w.row('cust-1').minShelfLifeDays, 0);
    // Every customer view carries it (the list and one customer)
    assert.strictEqual(((await w.service.getCustomer('CTL', 'cust-2')) as any).minShelfLifeDays, 0);
  });

  await check('A7: the same minimum again audits nothing; the sister company\'s ledger is refused (400 SISTER_SHELF_LIFE); another book\'s customer is 404', async () => {
    const w = world();
    w.row('cust-1').minShelfLifeDays = 30;
    await w.service.updateShelfLife(SHELF_CLERK, 'CTL', 'cust-1', { minShelfLifeDays: 30, reason: 'Same again' } as UpdateShelfLifeDto);
    assert.strictEqual(w.audits().length, 0, 'no change, no line');
    await refuses(
      () => w.service.updateShelfLife(SUPERVISOR, 'CTL', 'cust-sister', { minShelfLifeDays: 30, reason: 'Inter-company' } as UpdateShelfLifeDto),
      400,
      ERROR_CODES.SISTER_SHELF_LIFE,
      /Food Solutions is the sister company's own ledger: it takes no minimum shelf life/,
    );
    assert.deepStrictEqual([w.row('cust-sister').minShelfLifeDays, w.audits().length], [0, 0]);
    w.db.customer.push(customer('cust-fs', { companyId: 'FS' }));
    await refuses(() => w.service.updateShelfLife(SUPERVISOR, 'CTL', 'cust-fs', { minShelfLifeDays: 30, reason: 'Wrong book' } as UpdateShelfLifeDto), 404, ERROR_CODES.CUSTOMER_NOT_FOUND);
  });

  await check('A7 contract: v_customer_credit_snapshot ends with min_shelf_life_days; the one init declares the column, default 0, with its 0-to-365 CHECK', () => {
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
    const snapshot = /CREATE OR REPLACE VIEW v_customer_credit_snapshot AS([\s\S]*?)\nFROM customers c/.exec(views)![1];
    assert.match(snapshot, /c\.active\s+AS active,\n(\s+--[^\n]*\n)*\s+c\."minShelfLifeDays"\s+AS min_shelf_life_days,\n(\s+--[^\n]*\n)*\s+c\."priceLevelId"\s+AS price_level_id,\n\s+c\."priceLevelCode"\s+AS price_level_code$/);
    const migration = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r/g, '');
    assert.match(migration, /"active" BOOLEAN NOT NULL DEFAULT true,\n\s+"minShelfLifeDays" INTEGER NOT NULL DEFAULT 0,/);
    const handKept = migration.slice(migration.indexOf('-- Hand-kept'));
    assert.ok(handKept.includes('ALTER TABLE "customers" ADD CONSTRAINT "customers_min_shelf_life_days_range" CHECK ("minShelfLifeDays" BETWEEN 0 AND 365);'));
  });

  // ----------------------------------------------------------------
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? `\n      ${r.error}` : ''}`);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main();
