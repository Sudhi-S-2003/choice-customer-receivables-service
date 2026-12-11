/**
 * 0.2.0 step 5-11 on a real PostgreSQL, small (1 to 10 rows): customer groups (GROUPS.md section 3), through the real
 * CustomerGroupsService.
 *  - Make, rename, describe, deactivate and bring back: the name tidied and unique in its book in any spelling (409
 *    CUSTOMER_GROUP_TAKEN, also for a deactivated one), the same name free in the other book, a name with no letter or number 400
 *    NAME_REQUIRED, a stale version 409 VERSION_CONFLICT, asking for what it is already changes nothing, and one audit row each.
 *  - The list: ACTIVE (default), INACTIVE, ALL, a search on the name, every group once by cursor; the other book's group is 404.
 *  - Members one by one: added, already in it, UNKNOWN (no customer of this book), INACTIVE, SISTER_COMPANY; taken off; the member
 *    count and one audit row naming them each time; the members list newest first by cursor (page 2 by number is 400 USE_CURSOR).
 *  - From the customer list's filters (area, owner, type, unassigned): pages of `limit` by name with nextCursor, never the sister
 *    company's ledger or a deactivated customer, those in the group already counted, no filter 400 NO_FILTER.
 *  - 8 workers at once (each its own connection) adding and taking off overlapping customers: the member count is the rows.
 *  - The views as choice_customer_reader: v_customer_group_members (active is the group's and the customer's, e-mail, sister marked)
 *    and v_customer_groups; the member count never below nought (CHECK).
 *
 *   CUSTOMER_GROUPS_TEST_DATABASE_URL=<throwaway url> npm run test:customer-groups-db   (run-db-suite.sh applies the init and the views)
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { CUSTOMER_AUDIT_ACTIONS, UNASSIGNED_OWNER } from '../src/common/constants/business.constants';
import { CustomerGroupsService } from '../src/modules/customers/customer-groups.service';
import {
  CustomerGroupFromFiltersDto,
  ListCustomerGroupMembersQueryDto,
  ListCustomerGroupsQueryDto,
} from '../src/modules/customers/dto/customer-group.dto';
import { seedId } from '../prisma/seed-ids';

Logger.overrideLogger(false);
const tid = (name: string): string => seedId(`test:customer-groups:${name}`);
const url = process.env.CUSTOMER_GROUPS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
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
const WORKERS = 8;
const person = (id: string): RequestUser => ({ id, code: id, name: id, email: `${id}@x`, roleId: 'R', roleCode: 'SUPERVISOR', roleName: 'R', permissions: [], sessionId: 's', companies: [] }) as any;
const ACTOR = person(tid('usr-supervisor'));
const OWNER = tid('owner-a');

/** Customers of the suite: 6 active of CTL (areas, types, owners), one deactivated, the sister ledger, one of FS. */
const C = {
  a: tid('c-a'), b: tid('c-b'), c: tid('c-c'), d: tid('c-d'), e: tid('c-e'), f: tid('c-f'),
  inactive: tid('c-inactive'), sister: tid('c-sister'), other: tid('c-other'),
};
const CUSTOMERS: { id: string; companyId: string; code: string; name: string; area: string; type: string; owner?: string; active?: boolean; sister?: string; email?: string }[] = [
  { id: C.a, companyId: BOOK, code: 'CG-A', name: 'Alpha Stores', area: 'North Fort', type: 'HORECA', owner: OWNER, email: 'a@example.test' },
  { id: C.b, companyId: BOOK, code: 'CG-B', name: 'Beta Traders', area: 'north gate', type: 'HORECA', email: 'b@example.test' },
  { id: C.c, companyId: BOOK, code: 'CG-C', name: 'Gamma Mart', area: 'NORTH Fort', type: 'RETAIL', owner: OWNER },
  { id: C.d, companyId: BOOK, code: 'CG-D', name: 'Delta Hotel', area: 'South Beach', type: 'HORECA', owner: OWNER, email: 'd@example.test' },
  { id: C.e, companyId: BOOK, code: 'CG-E', name: 'Epsilon Cafe', area: 'South Beach', type: 'RETAIL' },
  { id: C.f, companyId: BOOK, code: 'CG-F', name: 'Zeta 100%_Fresh', area: '50%_off Lane', type: 'SUPERMARKET' },
  { id: C.inactive, companyId: BOOK, code: 'CG-I', name: 'Iota Closed', area: 'North Fort', type: 'HORECA', active: false },
  { id: C.sister, companyId: BOOK, code: 'CG-S', name: 'Sister Company Ledger', area: 'North Fort', type: 'HORECA', sister: 'FS' },
  { id: C.other, companyId: OTHER, code: 'CG-O', name: 'Omega Other Book', area: 'North Fort', type: 'HORECA' },
];

async function main() {
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const clients = Array.from({ length: WORKERS }, () => new PrismaClient({ datasources: { db: { url } } }));
  const staff: any = { namesOf: async (ids: string[]) => new Map(ids.map((id) => [id, `Name of ${id.slice(0, 4)}`])) };
  const groups = new CustomerGroupsService(prisma as any, staff);
  const workers = clients.map((c) => new CustomerGroupsService(c as any, staff));

  const status = async (run: () => Promise<unknown>): Promise<{ status: number; error: string }> => {
    try {
      await run();
    } catch (err: any) {
      return { status: err?.getStatus?.() ?? 500, error: err?.getResponse?.()?.error ?? err?.message };
    }
    assert.fail('expected a refusal');
  };
  const listQuery = (o: Record<string, unknown>) => Object.assign(new ListCustomerGroupsQueryDto(), o);
  const membersQuery = (o: Record<string, unknown>) => Object.assign(new ListCustomerGroupMembersQueryDto(), o);
  const filters = (o: Record<string, unknown>) => Object.assign(new CustomerGroupFromFiltersDto(), o);
  const auditOf = (groupId: string) =>
    prisma.customerAuditLog.findMany({ where: { refs: { path: ['groupId'], equals: groupId } }, orderBy: { createdAt: 'asc' }, take: 50 });
  const rowsOf = (groupId: string) => prisma.customerGroupMember.count({ where: { groupId } });
  const countOf = async (groupId: string) => (await prisma.customerGroup.findUniqueOrThrow({ where: { id: groupId } })).memberCount;

  const wipe = async () => {
    const mine = await prisma.customerGroup.findMany({ where: { createdBy: ACTOR.id }, select: { id: true }, take: 100 });
    await prisma.customerGroupMember.deleteMany({ where: { groupId: { in: mine.map((g) => g.id) } } });
    await prisma.customerAuditLog.deleteMany({ where: { actorId: ACTOR.id } });
    await prisma.customerGroup.deleteMany({ where: { id: { in: mine.map((g) => g.id) } } });
    await prisma.customer.deleteMany({ where: { id: { in: Object.values(C) } } });
    await prisma.collectionOwner.deleteMany({ where: { id: OWNER } });
  };

  try {
    await wipe();
    await prisma.collectionOwner.create({ data: { id: OWNER, companyId: BOOK, name: 'Owner A', nameKey: 'owner a', tallyGroup: 'OWNER A' } });
    for (const c of CUSTOMERS) {
      await prisma.customer.create({
        data: {
          id: c.id, companyId: c.companyId, code: c.code, name: c.name, customerType: c.type as any, address: 'Addr', area: c.area, pincode: '695001',
          distanceKm: 1, phone: '9000000000', stateCode: '32', creditLimit: 0, currentOutstanding: 0, creditDays: 0,
          ownerId: c.owner ?? null, active: c.active ?? true, sisterCompany: c.sister ?? null, email: c.email ?? null,
        } as any,
      });
    }

    let north = '';
    let south = '';
    await check('make: the name tidied, unique in its book in any spelling, free in the other book; no letter or number is NAME_REQUIRED; one audit row', async () => {
      const made = await groups.create(ACTOR, BOOK, { name: 'North  route', description: 'Weekly notices' } as any);
      north = made.id;
      assert.strictEqual(made.name, 'North  route', 'the DTO tidies the spaces; the service keeps what it is given');
      const row = await prisma.customerGroup.findUniqueOrThrow({ where: { id: north } });
      assert.strictEqual(row.nameKey, 'north route');
      assert.deepStrictEqual([made.active, made.memberCount, made.version], [true, 0, 1]);
      assert.deepStrictEqual(await status(() => groups.create(ACTOR, BOOK, { name: 'NORTH ROUTE' } as any)), { status: 409, error: 'CUSTOMER_GROUP_TAKEN' });
      const fs = await groups.create(ACTOR, OTHER, { name: 'North route' } as any);
      assert.ok(fs.id && fs.companyId === OTHER);
      assert.deepStrictEqual(await status(() => groups.create(ACTOR, BOOK, { name: '--' } as any)), { status: 400, error: 'NAME_REQUIRED' });
      south = (await groups.create(ACTOR, BOOK, { name: 'South route' } as any)).id;
      const audit = await auditOf(north);
      assert.deepStrictEqual(audit.map((a) => a.action), [CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_CREATED]);
      assert.strictEqual(audit[0].companyId, BOOK);
      assert.match(audit[0].detail, /North {2}route' made/);
    });

    await check('rename and describe: the version moves, a stale one is 409 VERSION_CONFLICT, another group\'s name is 409, the same values change nothing', async () => {
      const renamed = await groups.update(ACTOR, BOOK, north, { version: 1, name: 'North route', description: 'Notices, weekly' } as any);
      assert.deepStrictEqual([renamed.name, renamed.description, renamed.version], ['North route', 'Notices, weekly', 2]);
      assert.deepStrictEqual(await status(() => groups.update(ACTOR, BOOK, north, { version: 1, name: 'Northern' } as any)), { status: 409, error: 'VERSION_CONFLICT' });
      assert.deepStrictEqual(await status(() => groups.update(ACTOR, BOOK, north, { version: 2, name: 'south ROUTE' } as any)), { status: 409, error: 'CUSTOMER_GROUP_TAKEN' });
      const same = await groups.update(ACTOR, BOOK, north, { version: 2, name: 'North route' } as any);
      assert.strictEqual(same.version, 2, 'nothing changed');
      assert.deepStrictEqual(await status(() => groups.update(ACTOR, BOOK, north, { version: 2 } as any)), { status: 400, error: 'NOTHING_TO_CHANGE' });
      assert.deepStrictEqual((await auditOf(north)).map((a) => a.action), [CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_CREATED, CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_UPDATED]);
      const one = await groups.get(BOOK, north);
      assert.strictEqual(one.createdByName, `Name of ${ACTOR.id.slice(0, 4)}`);
      assert.deepStrictEqual(await status(() => groups.get(OTHER, north)), { status: 404, error: 'CUSTOMER_GROUP_NOT_FOUND' });
      assert.deepStrictEqual(await status(() => groups.update(ACTOR, OTHER, north, { version: 2, name: 'X route' } as any)), { status: 404, error: 'CUSTOMER_GROUP_NOT_FOUND' });
    });

    await check('deactivate and bring back: the version moves, asking twice changes nothing, the deactivated name is still taken; the list by status, search and cursor', async () => {
      const off = await groups.setActive(ACTOR, BOOK, south, false, { version: 1 });
      assert.deepStrictEqual([off.active, off.version], [false, 2]);
      const again = await groups.setActive(ACTOR, BOOK, south, false, { version: 2 });
      assert.strictEqual(again.version, 2);
      const taken = await status(() => groups.create(ACTOR, BOOK, { name: 'South Route' } as any));
      assert.deepStrictEqual(taken, { status: 409, error: 'CUSTOMER_GROUP_TAKEN' });
      const names = async (o: Record<string, unknown>) => (await groups.list(BOOK, listQuery(o))).items.map((g) => g.name);
      assert.deepStrictEqual(await names({}), ['North route']);
      assert.deepStrictEqual(await names({ status: 'INACTIVE' }), ['South route']);
      assert.deepStrictEqual(await names({ status: 'ALL' }), ['North route', 'South route']);
      assert.deepStrictEqual(await names({ status: 'ALL', search: 'SOUTH' }), ['South route']);
      assert.deepStrictEqual(await names({ status: 'ALL', search: '%' }), [], 'a wildcard is a letter');
      const first = await groups.list(BOOK, listQuery({ status: 'ALL', limit: 1 }));
      assert.strictEqual(first.pagination.totalItems, 2);
      const second = await groups.list(BOOK, listQuery({ status: 'ALL', limit: 1, cursor: first.nextCursor }));
      assert.deepStrictEqual([first.items[0].name, second.items[0].name, second.nextCursor], ['North route', 'South route', null]);
      const back = await groups.setActive(ACTOR, BOOK, south, true, { version: 2 });
      assert.deepStrictEqual([back.active, back.version], [true, 3]);
      assert.deepStrictEqual((await auditOf(south)).map((a) => a.action), [
        CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_CREATED,
        CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_DEACTIVATED,
        CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_REACTIVATED,
      ]);
    });

    await check('members one by one: added, already in it, UNKNOWN, INACTIVE, SISTER_COMPANY; taken off; the count and one audit row naming them', async () => {
      const stranger = tid('not-a-customer');
      const first = await groups.addMembers(ACTOR, BOOK, north, [C.a, C.b, C.inactive, C.sister, C.other, stranger]);
      assert.strictEqual(first.added, 2);
      assert.deepStrictEqual(first.alreadyMembers, []);
      assert.deepStrictEqual(
        [...first.notAdded].sort((x, y) => x.customerId.localeCompare(y.customerId)),
        [
          { customerId: C.inactive, reason: 'INACTIVE' },
          { customerId: C.sister, reason: 'SISTER_COMPANY' },
          { customerId: C.other, reason: 'UNKNOWN' },
          { customerId: stranger, reason: 'UNKNOWN' },
        ].sort((x, y) => x.customerId.localeCompare(y.customerId)),
      );
      assert.strictEqual(first.memberCount, 2);
      const second = await groups.addMembers(ACTOR, BOOK, north, [C.a, C.c]);
      assert.deepStrictEqual([second.added, second.alreadyMembers, second.memberCount], [1, [C.a], 3]);
      const none = await groups.addMembers(ACTOR, BOOK, north, [C.a]);
      assert.deepStrictEqual([none.added, none.memberCount], [0, 3]);
      const removed = await groups.removeMembers(ACTOR, BOOK, north, [C.c, C.d]);
      assert.deepStrictEqual(removed, { removed: 1, memberCount: 2 });
      assert.strictEqual(await rowsOf(north), 2);
      const audit = (await auditOf(north)).filter((a) => a.action.startsWith('CUSTOMER_GROUP_MEMBERS'));
      assert.deepStrictEqual(audit.map((a) => a.action), [
        CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_MEMBERS_ADDED,
        CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_MEMBERS_ADDED,
        CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_MEMBERS_REMOVED,
      ]);
      assert.match(audit[0].detail, /2 customers added \((Alpha Stores, Beta Traders|Beta Traders, Alpha Stores)\)/);
      assert.match(audit[2].detail, /1 customer taken off \(Gamma Mart\)/);
      assert.deepStrictEqual(await status(() => groups.addMembers(ACTOR, OTHER, north, [C.a])), { status: 404, error: 'CUSTOMER_GROUP_NOT_FOUND' });
    });

    await check('the members list: newest first, every member once by cursor (pages of 1), the first page counted, page 2 by number is 400 USE_CURSOR, search on name or code', async () => {
      await groups.addMembers(ACTOR, BOOK, north, [C.d]);
      const seen: string[] = [];
      let cursor: string | undefined;
      let firstTotal: number | null = null;
      for (let i = 0; i < 10; i += 1) {
        const page = await groups.members(BOOK, north, membersQuery({ limit: 1, ...(cursor ? { cursor } : {}) }));
        if (i === 0) firstTotal = page.pagination.totalItems;
        seen.push(...page.items.map((m) => m.customerId));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      assert.strictEqual(firstTotal, 3);
      assert.strictEqual(seen[0], C.d, 'the newest first');
      assert.deepStrictEqual([...seen].sort(), [C.a, C.b, C.d].sort());
      const page = await groups.members(BOOK, north, membersQuery({ search: 'cg-d' }));
      assert.deepStrictEqual(page.items.map((m) => [m.code, m.hasEmail, m.sisterCompany]), [['CG-D', true, false]]);
      assert.deepStrictEqual(await status(() => groups.members(BOOK, north, membersQuery({ page: 2 }))), { status: 400, error: 'USE_CURSOR' });
      assert.deepStrictEqual(await status(() => groups.members(OTHER, north, membersQuery({}))), { status: 404, error: 'CUSTOMER_GROUP_NOT_FOUND' });
    });

    await check('from the filters: pages of limit by name with nextCursor; never the sister ledger, a deactivated customer or another book; those in it counted; no filter is 400', async () => {
      const g = (await groups.create(ACTOR, BOOK, { name: 'Northern area' } as any)).id;
      const p1 = await groups.addFromFilters(ACTOR, BOOK, g, filters({ area: 'north', limit: 2 }));
      assert.deepStrictEqual([p1.scanned, p1.added, p1.alreadyMembers, p1.memberCount], [2, 2, 0, 2]);
      assert.ok(p1.nextCursor);
      const p2 = await groups.addFromFilters(ACTOR, BOOK, g, filters({ area: 'north', limit: 2, cursor: p1.nextCursor }));
      assert.deepStrictEqual([p2.scanned, p2.added, p2.nextCursor, p2.memberCount], [1, 1, null, 3], 'Alpha, Beta, Gamma: never Iota (deactivated), the sister ledger or Omega (FS)');
      const members = await prisma.customerGroupMember.findMany({ where: { groupId: g }, select: { customerId: true }, take: 10 });
      assert.deepStrictEqual(members.map((m) => m.customerId).sort(), [C.a, C.b, C.c].sort());
      const again = await groups.addFromFilters(ACTOR, BOOK, g, filters({ area: 'NORTH' }));
      assert.deepStrictEqual([again.scanned, again.added, again.alreadyMembers, again.nextCursor], [3, 0, 3, null]);
      const owner = await groups.addFromFilters(ACTOR, BOOK, g, filters({ ownerId: OWNER, customerType: 'HORECA' }));
      assert.deepStrictEqual([owner.scanned, owner.added, owner.memberCount], [2, 1, 4], 'Alpha (in it) and Delta');
      const unassigned = await groups.addFromFilters(ACTOR, BOOK, g, filters({ ownerId: UNASSIGNED_OWNER }));
      assert.deepStrictEqual([unassigned.scanned, unassigned.added, unassigned.memberCount], [3, 2, 6], 'Beta (in it), Epsilon, Zeta: never the sister ledger');
      const wild = await groups.addFromFilters(ACTOR, BOOK, south, filters({ area: '%_' }));
      assert.deepStrictEqual([wild.scanned, wild.added], [1, 1], 'a wildcard is a letter: only "50%_off Lane"');
      assert.strictEqual(await countOf(g), await rowsOf(g));
      assert.deepStrictEqual(await status(() => groups.addFromFilters(ACTOR, BOOK, g, filters({}))), { status: 400, error: 'NO_FILTER' });
      const audit = (await auditOf(g)).filter((a) => a.action === CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_MEMBERS_ADDED);
      assert.strictEqual(audit.length, 4, 'one row per page that added someone');
      assert.match(audit[0].detail, /from the customer list \(area like 'north'\)/);
      assert.match(audit[2].detail, /owner Owner A/);
    });

    await check(`${WORKERS} workers at once adding and taking off overlapping customers: the member count is the rows`, async () => {
      const g = (await groups.create(ACTOR, BOOK, { name: 'Busy group' } as any)).id;
      const sets = [[C.a, C.b], [C.b, C.c], [C.c, C.d], [C.d, C.e], [C.e, C.f], [C.f, C.a], [C.a, C.c], [C.b, C.d]];
      const added = await Promise.all(workers.map((w, i) => w.addMembers(ACTOR, BOOK, g, sets[i])));
      assert.strictEqual(added.reduce((n, r) => n + r.added, 0), 6, 'each customer added once');
      assert.deepStrictEqual([await countOf(g), await rowsOf(g)], [6, 6]);
      const removed = await Promise.all(workers.map((w, i) => w.removeMembers(ACTOR, BOOK, g, sets[i])));
      assert.strictEqual(removed.reduce((n, r) => n + r.removed, 0), 6, 'each taken off once');
      assert.deepStrictEqual([await countOf(g), await rowsOf(g)], [0, 0]);
      const pages = await Promise.all(workers.map((w) => w.addFromFilters(ACTOR, BOOK, g, filters({ customerType: 'HORECA' }))));
      assert.strictEqual(pages.reduce((n, r) => n + r.added, 0), 3, 'Alpha, Beta, Delta once');
      assert.deepStrictEqual([await countOf(g), await rowsOf(g)], [3, 3]);
    });

    await check('the views as choice_customer_reader: members with active (group and customer), e-mail and the sister mark; the group; never below nought', async () => {
      const asReader = async <T>(sql: string, ...params: unknown[]): Promise<T[]> =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('SET LOCAL ROLE choice_customer_reader');
          return tx.$queryRawUnsafe<T[]>(sql, ...params);
        });
      const chunk = (groupId: string) =>
        asReader<{ customer_id: string; email: string | null; active: boolean; sister_company: string | null; customer_type: string }>(
          `SELECT customer_id, email, active, sister_company, customer_type FROM v_customer_group_members WHERE group_id = $1::uuid AND company_id = $2 AND customer_id > $3::uuid ORDER BY customer_id LIMIT 100`,
          groupId, BOOK, '00000000-0000-0000-0000-000000000000',
        );
      const rows = await chunk(north);
      assert.deepStrictEqual(rows.map((r) => r.customer_id), [C.a, C.b, C.d].sort());
      assert.ok(rows.every((r) => r.active && r.sister_company === null));
      assert.strictEqual(rows.find((r) => r.customer_id === C.a)?.email, 'a@example.test');
      assert.strictEqual(rows.find((r) => r.customer_id === C.a)?.customer_type, 'HORECA');
      await prisma.customer.update({ where: { id: C.b }, data: { active: false } });
      assert.strictEqual((await chunk(north)).find((r) => r.customer_id === C.b)?.active, false, 'a deactivated customer is inactive');
      await prisma.customer.update({ where: { id: C.b }, data: { active: true } });
      const version = (await groups.get(BOOK, north)).version;
      await groups.setActive(ACTOR, BOOK, north, false, { version });
      assert.ok((await chunk(north)).every((r) => !r.active), 'a deactivated group reaches nobody');
      await groups.setActive(ACTOR, BOOK, north, true, { version: version + 1 });
      const g = await asReader<{ name: string; active: boolean; member_count: number; company_id: string }>(`SELECT name, active, member_count, company_id FROM v_customer_groups WHERE group_id = $1::uuid`, north);
      assert.deepStrictEqual(g, [{ name: 'North route', active: true, member_count: 3, company_id: BOOK }]);
      await assert.rejects(() => prisma.$executeRawUnsafe(`UPDATE customer_groups SET "memberCount" = -1 WHERE id = $1::uuid`, north), /customer_groups_member_count_check/);
    });
  } finally {
    await wipe();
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
