import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { CustomerType, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { boundedList, boundedMeta, boundedTotal, nextBatch } from '../../common/dto/bounded-list';
import { cursorPage, decodeCursor, encodeCursor } from '../../common/dto/cursor';
import { escapeLike, searchAcross } from '../../common/dto/list-query';
import { CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, UNASSIGNED_OWNER } from '../../common/constants/business.constants';
import { nameKeyOf } from '../../common/utils/name-key.util';
import { countOf } from '../../common/utils/plural.util';
import {
  CreateCustomerGroupDto,
  CustomerGroupFromFiltersDto,
  CustomerGroupVersionDto,
  GROUP_MEMBERS_PER_CALL,
  ListCustomerGroupMembersQueryDto,
  ListCustomerGroupsQueryDto,
  UpdateCustomerGroupDto,
} from './dto/customer-group.dto';

type Db = Prisma.TransactionClient;

/** How many names an audit row of a member change spells out; the rest are counted ("and 4 more"). */
export const AUDIT_NAMES_SHOWN = 10;
/** The members list's sort, as its cursor carries it: newest first, ties by the customer's id. */
const MEMBER_SORT = 'addedAt';
/** The add-from-filters walk's sort, as its cursor carries it: by name, ties by id, as the customer list shows them. */
const FILTER_SORT = 'name';

const SELECT = {
  id: true,
  companyId: true,
  name: true,
  description: true,
  active: true,
  memberCount: true,
  version: true,
  createdBy: true,
  createdAt: true,
  updatedBy: true,
  updatedAt: true,
} as const;
type GroupRow = Prisma.CustomerGroupGetPayload<{ select: typeof SELECT }>;

/** A group as the screens and pickers show it. */
export const customerGroupView = (g: GroupRow) => ({
  id: g.id,
  companyId: g.companyId,
  name: g.name,
  description: g.description,
  active: g.active,
  memberCount: g.memberCount,
  version: g.version,
  createdBy: g.createdBy,
  createdAt: g.createdAt.toISOString(),
  updatedBy: g.updatedBy,
  updatedAt: g.updatedAt.toISOString(),
});

/** Why a customer was not added: no customer of this book by that id, deactivated, or the sister company's own ledger. */
export type NotAddedReason = 'UNKNOWN' | 'INACTIVE' | 'SISTER_COMPANY';

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const notFound = () => new NotFoundException({ error: ERROR_CODES.CUSTOMER_GROUP_NOT_FOUND, message: 'There is no such customer group in this book.' });

/** "Trader one, Trader two and 3 more": the names of a member change, at most AUDIT_NAMES_SHOWN of them. */
export function namesOf(names: string[]): string {
  const shown = names.slice(0, AUDIT_NAMES_SHOWN);
  const more = names.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

/** The filters of an add-from-filters page in words, for its audit row: "type HORECA, owner Lekha, area like 'north'". */
function filterWords(dto: CustomerGroupFromFiltersDto, ownerName: string | null): string {
  const parts: string[] = [];
  if (dto.customerType) parts.push(`type ${dto.customerType}`);
  if (dto.ownerId) parts.push(dto.ownerId === UNASSIGNED_OWNER ? 'no collection owner' : `owner ${ownerName ?? dto.ownerId}`);
  if (dto.area) parts.push(`area like '${dto.area}'`);
  return parts.join(', ');
}

/**
 * Customer groups (0.2.0 step 5-11, GROUPS.md section 3; D2-8, D2-27): named sets of one book's customers, who a notice or a
 * statement goes to (notification-email-service reads them through v_customer_group_members). Modelled on auth's staff groups
 * (5-7). Data with its own screen and API ("every piece of data has a home"): made, renamed, described, deactivated and brought
 * back, never deleted (a sent notice names its group); members added one by one or a page of the customer list's filters at a
 * time, and taken off, 1 to 100 a call. Every change is audited in customer_audit_logs (CUSTOMER_GROUP_* actions) in its own
 * transaction. A change of the group names the version it saw (409 VERSION_CONFLICT); member writes take the group's row FOR
 * UPDATE, so two of them on one group queue and the member count stays exact. Every read and write is the caller's book only.
 */
@Injectable()
export class CustomerGroupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly staff: StaffReaderService,
  ) {}

  private get db(): Db {
    return this.prisma as unknown as Db;
  }

  /** Staff names for "made by" and "added by"; none while auth cannot be read, so the screen still opens (the ids stay). */
  private async staffNames(ids: string[]): Promise<Map<string, string>> {
    try {
      return await this.staff.namesOf(ids);
    } catch {
      return new Map();
    }
  }

  /**
   * The book's groups by name, paged on the server (page or cursor on (nameKey, id)): [companyId, active, nameKey, id] for ACTIVE and
   * INACTIVE, the unique (companyId, nameKey) for ALL. A search is lower-cased and matched against nameKey, so no ILIKE.
   */
  async list(companyId: string, query: ListCustomerGroupsQueryDto) {
    const where: Prisma.CustomerGroupWhereInput = {
      companyId,
      ...(query.status === 'ALL' ? {} : { active: query.status !== 'INACTIVE' }),
      ...(query.search ? { nameKey: { contains: escapeLike(query.search.toLowerCase()) } } : {}),
    };
    const { rows, pagination, nextCursor } = await boundedList<GroupRow & { nameKey: string }, Prisma.CustomerGroupWhereInput>(
      query,
      { sortBy: 'nameKey', sortOrder: 'asc' },
      where,
      (args) => this.prisma.customerGroup.findMany({ ...args, select: { ...SELECT, nameKey: true } }),
      (args) => this.prisma.customerGroup.count({ ...args }),
    );
    return { items: rows.map(customerGroupView), pagination, nextCursor };
  }

  /** One group of the book, with the names of who made and last changed it. */
  async get(companyId: string, id: string) {
    const g = await this.find(this.db, companyId, id);
    const names = await this.staffNames([g.createdBy, g.updatedBy]);
    return { ...customerGroupView(g), createdByName: names.get(g.createdBy) ?? null, updatedByName: names.get(g.updatedBy) ?? null };
  }

  private async find(db: Db, companyId: string, id: string): Promise<GroupRow> {
    const g = await db.customerGroup.findUnique({ where: { id }, select: SELECT });
    if (!g || g.companyId !== companyId) throw notFound();
    return g;
  }

  /** The book's group locked for this transaction (FOR UPDATE): a rename, a (de)activation and every member write of one group queue. */
  private async lock(tx: Db, companyId: string, id: string): Promise<GroupRow> {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM customer_groups WHERE id = ${id}::uuid AND "companyId" = ${companyId} LIMIT 1 FOR UPDATE`;
    if (!locked.length) throw notFound();
    return this.find(tx, companyId, id);
  }

  private assertVersion(row: GroupRow, version: number) {
    if (row.version !== version) {
      throw new ConflictException({
        error: ERROR_CODES.VERSION_CONFLICT,
        message: 'This customer group was changed by someone else. Open it again to see the change.',
        details: { currentVersion: row.version },
      });
    }
  }

  private taken(name: string, holder?: { id: string; active: boolean }) {
    return new ConflictException({
      error: ERROR_CODES.CUSTOMER_GROUP_TAKEN,
      message: holder?.active === false ? `A deactivated customer group is already named '${name}'. Bring it back instead.` : `A customer group named '${name}' already exists in this book.`,
      ...(holder ? { details: { id: holder.id, active: holder.active } } : {}),
    });
  }

  private async assertNameFree(db: Db, companyId: string, name: string, exceptId?: string) {
    if (!LETTER_OR_DIGIT.test(name)) throw new BadRequestException({ error: ERROR_CODES.NAME_REQUIRED, message: 'The group name needs a letter or a number.' });
    const holder = await db.customerGroup.findUnique({ where: { companyId_nameKey: { companyId, nameKey: nameKeyOf(name) } }, select: { id: true, active: true } });
    if (holder && holder.id !== exceptId) throw this.taken(name, holder);
  }

  /** A unique-index refusal of two writes at once, answered as the check before it would have been. */
  private writeError(err: unknown, name: string): unknown {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return this.taken(name);
    return err;
  }

  private audit(tx: Db, actor: RequestUser, companyId: string, action: string, groupId: string, detail: string) {
    return tx.customerAuditLog.create({
      data: { companyId, action, detail, actorId: actor.id, actorRole: actor.roleCode ?? 'UNKNOWN', refs: { docKind: 'CUSTOMER_GROUP', groupId } },
    });
  }

  async create(actor: RequestUser, companyId: string, dto: CreateCustomerGroupDto) {
    try {
      const g = await this.prisma.$transaction(async (tx) => {
        await this.assertNameFree(tx, companyId, dto.name);
        const made = await tx.customerGroup.create({
          data: { companyId, name: dto.name, nameKey: nameKeyOf(dto.name), description: dto.description ?? '', createdBy: actor.id, updatedBy: actor.id },
          select: SELECT,
        });
        await this.audit(tx, actor, companyId, CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_CREATED, made.id, `Customer group '${dto.name}' made`);
        return made;
      });
      return customerGroupView(g);
    } catch (err) {
      throw this.writeError(err, dto.name);
    }
  }

  /** A new name, a new description or both, from the version the screen showed. Asking for what it already is changes nothing. */
  async update(actor: RequestUser, companyId: string, id: string, dto: UpdateCustomerGroupDto) {
    if (dto.name === undefined && dto.description === undefined) {
      throw new BadRequestException({ error: ERROR_CODES.NOTHING_TO_CHANGE, message: 'Give a name or a description.' });
    }
    try {
      const g = await this.prisma.$transaction(async (tx) => {
        const current = await this.lock(tx, companyId, id);
        this.assertVersion(current, dto.version);
        const data: Prisma.CustomerGroupUpdateInput = {};
        const changed: string[] = [];
        if (dto.name !== undefined && dto.name !== current.name) {
          await this.assertNameFree(tx, companyId, dto.name, id);
          data.name = dto.name;
          data.nameKey = nameKeyOf(dto.name);
          changed.push(`renamed '${dto.name}'`);
        }
        if (dto.description !== undefined && dto.description !== current.description) {
          data.description = dto.description;
          changed.push(dto.description ? 'description changed' : 'description cleared');
        }
        if (changed.length === 0) return current;
        const saved = await tx.customerGroup.update({ where: { id }, data: { ...data, version: { increment: 1 }, updatedBy: actor.id }, select: SELECT });
        await this.audit(tx, actor, companyId, CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_UPDATED, id, `Customer group '${current.name}': ${changed.join(', ')}`);
        return saved;
      });
      return customerGroupView(g);
    } catch (err) {
      throw this.writeError(err, dto.name ?? '');
    }
  }

  /**
   * Deactivate or bring back, from the version the screen showed. A deactivated group keeps its members and reaches nobody
   * (v_customer_group_members says inactive for each of them); asking for the state it is already in changes nothing.
   */
  async setActive(actor: RequestUser, companyId: string, id: string, active: boolean, dto: CustomerGroupVersionDto) {
    const g = await this.prisma.$transaction(async (tx) => {
      const current = await this.lock(tx, companyId, id);
      this.assertVersion(current, dto.version);
      if (current.active === active) return current;
      const changed = await tx.customerGroup.update({ where: { id }, data: { active, version: { increment: 1 }, updatedBy: actor.id }, select: SELECT });
      await this.audit(
        tx,
        actor,
        companyId,
        active ? CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_REACTIVATED : CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_DEACTIVATED,
        id,
        `Customer group '${current.name}' ${active ? 'brought back' : 'deactivated'} (${countOf(current.memberCount, 'member')})`,
      );
      return changed;
    });
    return customerGroupView(g);
  }

  /**
   * A group's members, newest first, 1 to 100 a page: the first page with its total (counted up to 1,000), then by cursor on
   * (addedAt, customerId), read as two exact ranges of [groupId, addedAt DESC, customerId DESC] (the instant past the customer, then
   * the older instants), as bounded-list.ts reads its lists. A search narrows to customers whose name or code matches.
   */
  async members(companyId: string, id: string, query: ListCustomerGroupMembersQueryDto) {
    await this.find(this.db, companyId, id);
    if (query.page > 1) {
      throw new BadRequestException({ error: ERROR_CODES.USE_CURSOR, message: "A group's members are read by cursor: follow nextCursor from the first page." });
    }
    const or = searchAcross(query.search, ['name', 'code']);
    const where: Prisma.CustomerGroupMemberWhereInput = { groupId: id, ...(or ? { customer: { OR: or } } : {}) };
    const orderBy: Prisma.CustomerGroupMemberOrderByWithRelationInput[] = [{ addedAt: 'desc' }, { customerId: 'desc' }];
    const take = query.limit + 1;
    const find = (extra: Prisma.CustomerGroupMemberWhereInput, n: number) =>
      this.prisma.customerGroupMember.findMany({
        where: { AND: [where, extra] },
        orderBy,
        take: n,
        select: {
          customerId: true,
          addedBy: true,
          addedAt: true,
          customer: { select: { code: true, name: true, customerType: true, area: true, email: true, active: true, sisterCompany: true } },
        },
      });

    let rows: Awaited<ReturnType<typeof find>>;
    let pagination;
    if (query.cursor !== undefined) {
      const at = decodeCursor(query.cursor, MEMBER_SORT, 'desc');
      const when = typeof at.value === 'string' ? new Date(at.value) : null;
      if (!when || Number.isNaN(when.getTime())) throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
      rows = await find({ addedAt: when, customerId: { lt: at.id } }, take);
      if (rows.length < take) rows.push(...(await find({ addedAt: { lt: when } }, take - rows.length)));
      pagination = { limit: query.limit, totalItems: null as number | null };
    } else {
      rows = await find({}, take);
      const total = await boundedTotal(query, rows.length, (n) => this.prisma.customerGroupMember.count({ where, orderBy, take: n }));
      pagination = boundedMeta(query, total);
    }
    const page = cursorPage(
      rows.map((r) => ({ ...r, id: r.customerId })),
      query.limit,
      MEMBER_SORT,
      'desc',
      (r) => r.addedAt.toISOString(),
    );
    const names = await this.staffNames(page.items.map((r) => r.addedBy));
    return {
      items: page.items.map((r) => ({
        customerId: r.customerId,
        code: r.customer.code,
        name: r.customer.name,
        customerType: r.customer.customerType,
        area: r.customer.area,
        hasEmail: !!r.customer.email?.trim(),
        active: r.customer.active,
        sisterCompany: r.customer.sisterCompany !== null,
        addedAt: r.addedAt.toISOString(),
        addedBy: r.addedBy,
        addedByName: names.get(r.addedBy) ?? null,
      })),
      pagination,
      nextCursor: page.nextCursor,
    };
  }

  /**
   * Adds the customers that pass (active customers of this book, never the sister company's ledger) to a locked group, in its
   * transaction: the member count moves by the rows this statement really inserted, and one audit row names them.
   */
  private async insertMembers(tx: Db, actor: RequestUser, g: GroupRow, fresh: { id: string; name: string }[], how: string) {
    const added = fresh.length ? (await tx.customerGroupMember.createMany({ data: fresh.map((c) => ({ groupId: g.id, customerId: c.id, addedBy: actor.id })), skipDuplicates: true })).count : 0;
    let memberCount = g.memberCount;
    if (added > 0) {
      memberCount = (await tx.customerGroup.update({ where: { id: g.id }, data: { memberCount: { increment: added } }, select: { memberCount: true } })).memberCount;
      await this.audit(tx, actor, g.companyId, CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_MEMBERS_ADDED, g.id, `Customer group '${g.name}': ${countOf(added, 'customer')} added${how} (${namesOf(fresh.map((c) => c.name))})`);
    }
    return { added, memberCount };
  }

  /**
   * Adds 1 to 100 customers by id. Idempotent: one already in the group is reported and left as it is; an id that is no customer of
   * this book (UNKNOWN), a deactivated customer (INACTIVE) and the sister company's own ledger (SISTER_COMPANY: notices and
   * statements never go to it) are reported and not added. A deactivated group may be filled too (it reaches nobody until brought back).
   */
  async addMembers(actor: RequestUser, companyId: string, id: string, customerIds: string[]) {
    const asked = [...new Set(customerIds)].slice(0, GROUP_MEMBERS_PER_CALL);
    return this.prisma.$transaction(async (tx) => {
      const g = await this.lock(tx, companyId, id);
      const customers = await tx.customer.findMany({ where: { id: { in: asked }, companyId }, select: { id: true, name: true, active: true, sisterCompany: true }, take: asked.length });
      const notAdded = asked.flatMap((c): { customerId: string; reason: NotAddedReason }[] => {
        const found = customers.find((x) => x.id === c);
        if (!found) return [{ customerId: c, reason: 'UNKNOWN' }];
        if (!found.active) return [{ customerId: c, reason: 'INACTIVE' }];
        return found.sisterCompany ? [{ customerId: c, reason: 'SISTER_COMPANY' }] : [];
      });
      const candidates = customers.filter((c) => c.active && !c.sisterCompany);
      const existing = candidates.length
        ? await tx.customerGroupMember.findMany({ where: { groupId: id, customerId: { in: candidates.map((c) => c.id) } }, select: { customerId: true }, take: candidates.length })
        : [];
      const fresh = candidates.filter((c) => !existing.some((e) => e.customerId === c.id));
      const { added, memberCount } = await this.insertMembers(tx, actor, g, fresh, '');
      return { added, alreadyMembers: existing.map((e) => e.customerId), notAdded, memberCount };
    });
  }

  /**
   * One page of the customer list's filters added (area, collection owner, type; at least one): the next `limit` (at most 100) active
   * customers of this book that match, never the sister company's ledger, by name then id as the list shows them, after the cursor.
   * The filters run in the database on the list's own indexes ([companyId, active, customerType | ownerId, name, id], the unassigned
   * partial index, the area's trigram index), and the page is read as nextBatch's exact ranges. Customers already in the group are
   * counted, not added again. nextCursor is null on the last page; the screen calls again with it until then. Membership is taken as
   * each page is written: a customer renamed past the cursor meanwhile is not reached, which a repeat of the filters puts right.
   */
  async addFromFilters(actor: RequestUser, companyId: string, id: string, dto: CustomerGroupFromFiltersDto) {
    if (!dto.customerType && !dto.ownerId && !dto.area) {
      throw new BadRequestException({ error: ERROR_CODES.NO_FILTER, message: 'Choose an area, a collection owner or a customer type.' });
    }
    const limit = Math.min(GROUP_MEMBERS_PER_CALL, Math.max(1, dto.limit ?? GROUP_MEMBERS_PER_CALL));
    const after = dto.cursor ? decodeCursor(dto.cursor, FILTER_SORT, 'asc') : null;
    if (after && typeof after.value !== 'string') throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
    const where: Prisma.CustomerWhereInput = { companyId, active: true, sisterCompany: null };
    if (dto.customerType) where.customerType = dto.customerType as CustomerType;
    if (dto.ownerId === UNASSIGNED_OWNER) where.ownerId = null;
    else if (dto.ownerId) where.ownerId = dto.ownerId;
    if (dto.area) where.area = { contains: escapeLike(dto.area), mode: 'insensitive' };

    return this.prisma.$transaction(async (tx) => {
      const g = await this.lock(tx, companyId, id);
      const owner = dto.ownerId && dto.ownerId !== UNASSIGNED_OWNER ? await tx.collectionOwner.findFirst({ where: { id: dto.ownerId, companyId }, select: { name: true } }) : null;
      const page = await nextBatch<{ id: string; name: string }, Prisma.CustomerWhereInput>(
        { sortBy: FILTER_SORT, sortOrder: 'asc' },
        where,
        after ? { id: after.id, name: after.value as string } : null,
        limit,
        (args) => tx.customer.findMany({ ...args, select: { id: true, name: true } }),
      );
      const existing = page.length
        ? await tx.customerGroupMember.findMany({ where: { groupId: id, customerId: { in: page.map((c) => c.id) } }, select: { customerId: true }, take: page.length })
        : [];
      const fresh = page.filter((c) => !existing.some((e) => e.customerId === c.id));
      const { added, memberCount } = await this.insertMembers(tx, actor, g, fresh, ` from the customer list (${filterWords(dto, owner?.name ?? null)})`);
      const last = page[page.length - 1];
      return {
        scanned: page.length,
        added,
        alreadyMembers: existing.length,
        memberCount,
        nextCursor: page.length === limit && last ? encodeCursor({ value: last.name, id: last.id }, FILTER_SORT, 'asc') : null,
      };
    });
  }

  /** Takes 1 to 100 customers off. Idempotent: one not in the group is simply not taken off. The customer stays as it is. */
  async removeMembers(actor: RequestUser, companyId: string, id: string, customerIds: string[]) {
    const asked = [...new Set(customerIds)].slice(0, GROUP_MEMBERS_PER_CALL);
    return this.prisma.$transaction(async (tx) => {
      const g = await this.lock(tx, companyId, id);
      const leaving = await tx.customerGroupMember.findMany({ where: { groupId: id, customerId: { in: asked } }, select: { customerId: true, customer: { select: { name: true } } }, take: asked.length });
      const removed = leaving.length ? (await tx.customerGroupMember.deleteMany({ where: { groupId: id, customerId: { in: leaving.map((m) => m.customerId) } } })).count : 0;
      let memberCount = g.memberCount;
      if (removed > 0) {
        memberCount = (await tx.customerGroup.update({ where: { id }, data: { memberCount: { decrement: removed } }, select: { memberCount: true } })).memberCount;
        await this.audit(tx, actor, companyId, CUSTOMER_AUDIT_ACTIONS.CUSTOMER_GROUP_MEMBERS_REMOVED, id, `Customer group '${g.name}': ${countOf(removed, 'customer')} taken off (${namesOf(leaving.map((m) => m.customer.name))})`);
      }
      return { removed, memberCount };
    });
  }
}
