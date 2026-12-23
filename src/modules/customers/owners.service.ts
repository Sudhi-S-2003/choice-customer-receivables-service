import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { CollectionOwner, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { CreateOwnerDto, LinkOwnerStaffDto, ListOwnersQueryDto, OwnerStatusDto, UpdateOwnerDto } from './dto/customer.dto';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { searchAcross } from '../../common/dto/list-query';
import { CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, UNASSIGNED_GROUP } from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { addDays, businessToday } from '../../common/utils/date.util';
import { dec, toNumber, ZERO } from '../../common/utils/money.util';
import { nameKeyOf, tallyGroupKeyOf } from '../../common/utils/name-key.util';
import { countOf, plural } from '../../common/utils/plural.util';
import { CsvCell, toCsv } from '../../common/utils/csv.util';

/** The owners CSV reads the list in pages of this size, at most this many pages (1,000 owners; a book has a few dozen). */
const OWNER_EXPORT_PAGE = 100;
const OWNER_EXPORT_PAGES = 10;

type Tx = Prisma.TransactionClient;

const WRITE_TIMEOUT_MS = 15_000;

interface BillBuckets {
  ownerId: string | null;
  notDue: Prisma.Decimal | null;
  d0to7: Prisma.Decimal | null;
  d8to15: Prisma.Decimal | null;
  d16to30: Prisma.Decimal | null;
  d30plus: Prisma.Decimal | null;
}

/** The owner's row, locked. 404 OWNER_NOT_FOUND when the book has none with this id. */
export async function lockOwner(tx: Tx, companyId: string, ownerId: string, how: 'UPDATE' | 'SHARE'): Promise<CollectionOwner> {
  const locked =
    how === 'UPDATE'
      ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM collection_owners WHERE id = ${ownerId}::uuid AND "companyId" = ${companyId} FOR UPDATE`
      : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM collection_owners WHERE id = ${ownerId}::uuid AND "companyId" = ${companyId} FOR SHARE`;
  if (!locked.length) {
    throw new NotFoundException({ error: ERROR_CODES.OWNER_NOT_FOUND, message: `Collection owner ${ownerId} does not exist in ${companyId}` });
  }
  return tx.collectionOwner.findUniqueOrThrow({ where: { id: ownerId } });
}

export function ownerInactive(owner: { id: string; name: string }) {
  return new ConflictException({
    error: ERROR_CODES.OWNER_INACTIVE,
    message: `${owner.name} is an inactive collection owner: reactivate it or choose another.`,
    details: { ownerId: owner.id },
  });
}

/**
 * For a customer being given to an owner, or made active again under one: the owner's row held for share until commit, so it
 * cannot be deactivated meanwhile (OwnersService.setActive takes it for update). 409 OWNER_INACTIVE. Callers take it before any
 * customer row, the order every path keeps.
 */
export async function lockOwnerForAssignment(tx: Tx, companyId: string, ownerId: string): Promise<CollectionOwner> {
  const owner = await lockOwner(tx, companyId, ownerId, 'SHARE');
  if (!owner.active) throw ownerInactive(owner);
  return owner;
}

/** One write of a book's owners at a time, so the duplicate checks inside it hold. */
export async function lockOwners(tx: Tx, companyId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`owners:${companyId}`}, 0))`;
}

/** A new owner and its audit line. The caller holds lockOwners and has checked the name and the Tally group. */
export async function insertOwner(tx: Tx, user: RequestUser, companyId: string, o: { name: string; title: string | null; tallyGroup: string }, how = ''): Promise<CollectionOwner> {
  const row = await tx.collectionOwner.create({ data: { companyId, name: o.name, nameKey: nameKeyOf(o.name), title: o.title, tallyGroup: o.tallyGroup } });
  await tx.customerAuditLog.create({
    data: {
      companyId,
      action: CUSTOMER_AUDIT_ACTIONS.OWNER_CREATED,
      ownerId: row.id,
      detail: `Collection owner ${row.name}${row.title ? ` (${row.title})` : ''} added${how}, Tally group ${row.tallyGroup}`,
      actorId: user.id,
      actorRole: user.roleCode ?? 'UNKNOWN',
    },
  });
  return row;
}

/**
 * Collection owners: each company's Tally Sundry Debtors sub-groups, one per person who chases the dues.
 * The sister company's ledger is not a Sundry Debtor, so it never counts towards any owner or Unassigned.
 */
@Injectable()
export class OwnersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly staff: StaffReaderService,
  ) {}

  /**
   * "Receivables by collection owner" as a CSV (0.2.0 9c): every owner of the book, inactive ones included and marked, with the
   * same totals the list gives (it reads them page by page through listOwners, so the file and the screen never disagree), then
   * Unassigned. The web built it from the pages it had loaded; a file holds every row. Owners are a short master: past
   * OWNER_EXPORT_PAGES pages it is refused, not cut.
   */
  async exportCsv(companyId: string): Promise<{ fileName: string; csv: string }> {
    const rows: CsvCell[][] = [];
    const line = (name: string, active: boolean, view: { customerCount: number; totals: { customers: number; outstanding: number; overdue: number; buckets: number[] } }): CsvCell[] => [
      name,
      active ? 'Yes' : 'No',
      String(view.totals.customers),
      view.totals.outstanding.toFixed(2),
      view.totals.overdue.toFixed(2),
      ...view.totals.buckets.map((b) => b.toFixed(2)),
    ];
    let unassigned: Awaited<ReturnType<OwnersService['listOwners']>>['unassigned'] | null = null;
    for (let page = 1; ; page += 1) {
      if (page > OWNER_EXPORT_PAGES) {
        throw new UnprocessableEntityException({ error: ERROR_CODES.RANGE_TOO_LARGE, message: `The book has more than ${OWNER_EXPORT_PAGES * OWNER_EXPORT_PAGE} collection owners, which is more than one file holds.` });
      }
      const result = await this.listOwners(companyId, Object.assign(new ListOwnersQueryDto(), { page, limit: OWNER_EXPORT_PAGE, includeInactive: true }));
      for (const o of result.items) rows.push(line(o.title ? `${o.name} · ${o.title}` : o.name, o.active, o));
      unassigned = result.unassigned;
      if (!result.pagination.hasNextPage) break;
    }
    if (unassigned) rows.push(line('Unassigned', true, unassigned));
    const header = ['Collection owner', 'Active', 'Customers with dues', 'Outstanding', 'Overdue', 'Not yet due', '0-7 days past due', '8-15 days past due', '16-30 days past due', '30+ days past due'];
    return { fileName: `receivables-by-collection-owner_${companyId}_${businessToday()}.csv`, csv: toCsv(header, rows) };
  }

  async listOwners(companyId: string, query: ListOwnersQueryDto) {
    const where: Prisma.CollectionOwnerWhereInput = { companyId };
    if (query.id) {
      // One owner by its key, active or not (0.2.0 9d)
      where.id = query.id;
    } else if (query.withDues && !query.includeInactive) {
      // 0.2.0 9d: the active owners and the inactive ones still owed money, on [companyId, name, id]. The inactive ones with dues are
      // a few (an owner is a person who chases dues), found first by raw SQL on customers_companyId_ownerId_dues_idx
      const owed = await this.inactiveOwnersWithDues(companyId);
      where.AND = [{ OR: [{ active: true }, { id: { in: owed } }] }];
    } else if (!query.includeInactive) {
      // Deactivated owners (P6 M1) only when asked for: [companyId, active, name, id] and [companyId, active, tallyGroup, id]
      where.active = true;
    }
    if (query.staffUserId) where.staffUserId = query.staffUserId;
    const or = searchAcross(query.search, ['name', 'tallyGroup']);
    if (or) where.OR = or;
    const [owners, total] = await Promise.all([
      this.prisma.collectionOwner.findMany({
        where,
        skip: query.skip,
        take: query.limit,
        // The id breaks ties in the sort's own direction, as the indexes end with it
        orderBy: ((order) => [{ [query.sortBy ?? 'name']: order }, { id: order }])(query.sortOrder ?? (query.sortBy ? 'desc' : 'asc')),
      }),
      this.prisma.collectionOwner.count({ where }),
    ]);

    const ownerIds = owners.map((o) => o.id);
    // This page of owners plus Unassigned: every grouped result below is bounded by the page size
    const inScope: Prisma.CustomerWhereInput = {
      companyId,
      sisterCompany: null,
      OR: [{ ownerId: { in: ownerIds } }, { ownerId: null }],
    };

    const [counts, withDues, buckets] = await Promise.all([
      this.prisma.customer.groupBy({
        by: ['ownerId'],
        where: inScope,
        _count: { _all: true },
        _sum: { currentOutstanding: true },
      }),
      this.prisma.customer.groupBy({
        by: ['ownerId'],
        where: {
          AND: [
            inScope,
            { OR: [{ currentOutstanding: { not: 0 } }, { bills: { some: { pending: { gt: 0 } } } }] },
          ],
        },
        _count: { _all: true },
      }),
      this.loadBuckets(companyId, ownerIds),
    ]);

    const totalsFor = (ownerId: string | null) => {
      const count = counts.find((c) => c.ownerId === ownerId);
      const dues = withDues.find((c) => c.ownerId === ownerId);
      const bills = buckets.find((b) => b.ownerId === ownerId);
      const amounts = [bills?.notDue, bills?.d0to7, bills?.d8to15, bills?.d16to30, bills?.d30plus].map((v) => dec(v));
      return {
        customerCount: count?._count._all ?? 0,
        totals: {
          outstanding: toNumber(count?._sum.currentOutstanding),
          overdue: toNumber(amounts.slice(1).reduce((acc, v) => acc.plus(v), ZERO)),
          customers: dues?._count._all ?? 0,
          buckets: amounts.map((v) => toNumber(v)),
        },
      };
    };

    const names = await this.staff.namesOf(owners.map((o) => o.staffUserId ?? ''));
    const items = owners.map((o) => ({
      ...ownerView(o),
      staff: o.staffUserId && names.has(o.staffUserId) ? { id: o.staffUserId, fullName: names.get(o.staffUserId) } : null,
      ...totalsFor(o.id),
    }));

    return {
      ...buildPaginatedResponse(items, total, query.page, query.limit),
      unassigned: totalsFor(null),
    };
  }

  /**
   * The collection owner master (P6 M1). A write serialises with the other owner writes of the book (an advisory lock), so the
   * duplicate checks are race-free; the unique indexes stay as a safety net. Every change is audited in its own transaction.
   */
  async createOwner(user: RequestUser, companyId: string, dto: CreateOwnerDto) {
    const tallyGroup = dto.tallyGroup ?? dto.name.toUpperCase();
    const owner = await this.write(companyId, async (tx) => {
      await this.assertNameFree(tx, companyId, dto.name, null);
      await this.assertTallyGroupFree(tx, companyId, tallyGroup, null);
      return insertOwner(tx, user, companyId, { name: dto.name, title: dto.title || null, tallyGroup });
    });
    return ownerView(owner);
  }

  /**
   * Only what is sent changes. Renaming an owner never changes its Tally group, which is the group the customers' ledgers sit
   * under: editing that queues every customer of the owner to move at the next Tally sync (tallyGroupPending), as an owner change
   * does. A change of case or spacing alone is the same Tally group: nothing to move.
   */
  async updateOwner(user: RequestUser, companyId: string, ownerId: string, dto: UpdateOwnerDto) {
    if (dto.name === undefined && dto.title === undefined && dto.tallyGroup === undefined) {
      throw new BadRequestException({ error: ERROR_CODES.NO_CHANGES, message: 'Send the new name, title or Tally group.' });
    }
    const owner = await this.write(companyId, async (tx) => {
      const current = await lockOwner(tx, companyId, ownerId, 'UPDATE');
      const changes: string[] = [];
      const data: Prisma.CollectionOwnerUpdateInput = {};
      if (dto.name !== undefined && dto.name !== current.name) {
        await this.assertNameFree(tx, companyId, dto.name, ownerId);
        data.name = dto.name;
        data.nameKey = nameKeyOf(dto.name);
        changes.push(`name ${current.name} → ${dto.name}`);
      }
      const title = dto.title === undefined ? current.title : dto.title || null;
      if (title !== current.title) {
        data.title = title;
        changes.push(`title ${current.title ?? '—'} → ${title ?? '—'}`);
      }
      const groupChanged = dto.tallyGroup !== undefined && dto.tallyGroup !== current.tallyGroup;
      if (groupChanged) {
        await this.assertTallyGroupFree(tx, companyId, dto.tallyGroup!, ownerId);
        data.tallyGroup = dto.tallyGroup;
      }
      if (!changes.length && !groupChanged) return current;

      const row = await tx.collectionOwner.update({ where: { id: ownerId }, data });
      if (groupChanged) {
        const moved = tallyGroupKeyOf(current.tallyGroup) === tallyGroupKeyOf(row.tallyGroup) ? 0 : await this.queueGroupMove(tx, companyId, ownerId, row.tallyGroup);
        changes.push(`Tally group ${current.tallyGroup} → ${row.tallyGroup} (${countOf(moved, 'customer')} ${plural(moved, 'moves', 'move')} at the next Tally sync)`);
      }
      await this.auditOwner(tx, user, companyId, ownerId, CUSTOMER_AUDIT_ACTIONS.OWNER_UPDATED, `Collection owner ${current.name}: ${changes.join('; ')}`);
      return row;
    });
    return ownerView(owner);
  }

  /**
   * Deactivate leaves the owner out of lists and pickers; refused while active customers belong to it (409 OWNER_IN_USE). It
   * holds the owner's row for update, and an assignment takes it for share, so a customer cannot arrive between the count and
   * the change. Reactivating has no condition. Both are audited once, however many clicks.
   */
  async setActive(user: RequestUser, companyId: string, ownerId: string, active: boolean, dto: OwnerStatusDto) {
    const owner = await this.write(companyId, async (tx) => {
      const current = await lockOwner(tx, companyId, ownerId, 'UPDATE');
      if (current.active === active) return current;
      if (!active) {
        // [companyId, ownerId, name]
        const customers = await tx.customer.count({ where: { companyId, ownerId, active: true } });
        if (customers > 0) {
          throw new ConflictException({
            error: ERROR_CODES.OWNER_IN_USE,
            message: `${current.name} still has ${countOf(customers, 'active customer')}: assign ${plural(customers, 'it', 'them')} to another owner first.`,
            details: { ownerId, customers },
          });
        }
      }
      const row = await tx.collectionOwner.update({
        where: { id: ownerId },
        data: {
          active,
          deactivatedAt: active ? null : new Date(),
          deactivatedBy: active ? null : user.id,
          deactivateReason: active ? null : dto.reason,
        },
      });
      await this.auditOwner(
        tx,
        user,
        companyId,
        ownerId,
        active ? CUSTOMER_AUDIT_ACTIONS.OWNER_REACTIVATED : CUSTOMER_AUDIT_ACTIONS.OWNER_DEACTIVATED,
        `Collection owner ${current.name} ${active ? 'reactivated' : 'deactivated'}: ${dto.reason}`,
        dto.reason,
      );
      return row;
    });
    return ownerView(owner);
  }

  async linkStaff(user: RequestUser, companyId: string, ownerId: string, dto: LinkOwnerStaffDto) {
    const owner = await this.prisma.collectionOwner.findFirst({ where: { id: ownerId, companyId } });
    if (!owner) {
      throw new NotFoundException({
        error: ERROR_CODES.OWNER_NOT_FOUND,
        message: `Collection owner ${ownerId} does not exist in ${companyId}`,
      });
    }
    if (owner.staffUserId === dto.staffUserId) {
      return { ownerId: owner.id, staffUserId: owner.staffUserId, updatedAt: owner.updatedAt.toISOString() };
    }
    if (dto.staffUserId && !owner.active) throw ownerInactive(owner);

    const names = await this.staff.namesOf([dto.staffUserId ?? '', owner.staffUserId ?? '']);
    if (dto.staffUserId) {
      if (!names.has(dto.staffUserId)) {
        throw new NotFoundException({ error: ERROR_CODES.STAFF_NOT_FOUND, message: `Staff member ${dto.staffUserId} does not exist` });
      }
      const other = await this.prisma.collectionOwner.findFirst({
        where: { companyId, staffUserId: dto.staffUserId, id: { not: ownerId } },
      });
      if (other) throw this.staffLinked(names.get(dto.staffUserId)!, other.name);
    }
    const nameOf = (id: string | null) => (id ? names.get(id) ?? id : null);

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        // A deactivation between the read above and here: an inactive owner takes no staff link
        if (dto.staffUserId) {
          const locked = await lockOwner(tx, companyId, ownerId, 'UPDATE');
          if (!locked.active) throw ownerInactive(locked);
        }
        const row = await tx.collectionOwner.update({
          where: { id: ownerId },
          data: { staffUserId: dto.staffUserId },
        });
        await tx.customerAuditLog.create({
          data: {
            companyId,
            action: CUSTOMER_AUDIT_ACTIONS.OWNER_STAFF_LINKED,
            ownerId,
            detail: dto.staffUserId
              ? `Collection owner ${owner.name} linked to ${nameOf(dto.staffUserId)}${owner.staffUserId ? ` (was ${nameOf(owner.staffUserId)})` : ''}`
              : `Collection owner ${owner.name} unlinked from ${nameOf(owner.staffUserId)}`,
            actorId: user.id,
            actorRole: user.roleCode ?? 'UNKNOWN',
          },
        });
        return row;
      });
      return { ownerId: updated.id, staffUserId: updated.staffUserId, updatedAt: updated.updatedAt.toISOString() };
    } catch (err) {
      // Lost the race to a concurrent link of the same person (unique companyId + staffUserId)
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw this.staffLinked(nameOf(dto.staffUserId) as string, 'another owner');
      }
      throw err;
    }
  }

  /**
   * Open bills per owner, aged as not yet due / 0-7 / 8-15 / 16-30 / 30+ days past due. "dueDate" is a DATE, compared with
   * business dates, so the boundaries agree with daysOverdue(): due today is not yet due, due yesterday is 1 day past.
   */
  /**
   * The book's inactive owners with a customer that still has a balance (owed, or in credit), the sister company's ledger aside:
   * GET /owners?withDues=true lists them beside the active ones. The owners on [companyId, active, name, id], each one's customers
   * probed on the partial customers_companyId_ownerId_dues_idx, whose condition is written out here (a parameter cannot prove it).
   */
  private async inactiveOwnersWithDues(companyId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM collection_owners o
      WHERE o."companyId" = ${companyId} AND o.active = false
        AND EXISTS (SELECT 1 FROM customers c WHERE c."companyId" = o."companyId" AND c."ownerId" = o.id AND c."sisterCompany" IS NULL AND c."currentOutstanding" <> 0)`;
    return rows.map((r) => r.id);
  }

  private loadBuckets(companyId: string, ownerIds: string[]): Promise<BillBuckets[]> {
    const today = businessToday();
    const d7 = addDays(today, -7);
    const d15 = addDays(today, -15);
    const d30 = addDays(today, -30);

    return this.prisma.$queryRaw<BillBuckets[]>`
      SELECT
        c."ownerId" AS "ownerId",
        SUM(b.pending) FILTER (WHERE b."dueDate" >= ${today}::date)                                AS "notDue",
        SUM(b.pending) FILTER (WHERE b."dueDate" < ${today}::date AND b."dueDate" >= ${d7}::date)  AS "d0to7",
        SUM(b.pending) FILTER (WHERE b."dueDate" < ${d7}::date AND b."dueDate" >= ${d15}::date)    AS "d8to15",
        SUM(b.pending) FILTER (WHERE b."dueDate" < ${d15}::date AND b."dueDate" >= ${d30}::date)   AS "d16to30",
        SUM(b.pending) FILTER (WHERE b."dueDate" < ${d30}::date)                                   AS "d30plus"
      FROM customer_bills b
      JOIN customers c ON c.id = b."customerId"
      WHERE b.pending > 0
        AND b."companyId" = ${companyId}
        AND c."sisterCompany" IS NULL
        AND (c."ownerId" = ANY(${ownerIds}::uuid[]) OR c."ownerId" IS NULL)
      GROUP BY c."ownerId"`;
  }

  // --- the owner master's shared pieces ------------------------------------------------------------------------------------

  /**
   * One owner write of a book at a time, so the duplicate checks inside it hold. A unique-index violation is the same refusal
   * (the index is the safety net, e.g. a Tally group compared in capitals by the hand-kept index).
   */
  private async write<T>(companyId: string, run: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await lockOwners(tx, companyId);
          return run(tx);
        },
        { timeout: WRITE_TIMEOUT_MS },
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({ error: ERROR_CODES.NAME_TAKEN, message: 'Another collection owner was saved with that name or Tally group: look at the list again.' });
      }
      throw err;
    }
  }

  private async assertNameFree(tx: Tx, companyId: string, name: string, exceptId: string | null) {
    const other = await tx.collectionOwner.findUnique({ where: { companyId_nameKey: { companyId, nameKey: nameKeyOf(name) } } });
    if (other && other.id !== exceptId) {
      throw new ConflictException({
        error: ERROR_CODES.NAME_TAKEN,
        message: `There is already a collection owner called ${other.name}${other.active ? '' : ' (inactive)'}.`,
        details: { ownerId: other.id, active: other.active },
      });
    }
  }

  /** The group is one owner's only, compared in capitals as Tally compares it, and never Tally's own unassigned group. */
  private async assertTallyGroupFree(tx: Tx, companyId: string, tallyGroup: string, exceptId: string | null) {
    if (tallyGroupKeyOf(tallyGroup) === tallyGroupKeyOf(UNASSIGNED_GROUP)) {
      throw new BadRequestException({ error: ERROR_CODES.TALLY_GROUP_RESERVED, message: `${UNASSIGNED_GROUP} is where customers with no owner sit: an owner needs a group of its own.` });
    }
    // collection_owners_companyId_tallyGroup_ci
    const [other] = await tx.$queryRaw<{ id: string; name: string; active: boolean }[]>`
      SELECT id, name, active FROM collection_owners WHERE "companyId" = ${companyId} AND upper("tallyGroup") = upper(${tallyGroup}) AND id IS DISTINCT FROM ${exceptId}::uuid LIMIT 1`;
    if (other) {
      throw new ConflictException({
        error: ERROR_CODES.TALLY_GROUP_TAKEN,
        message: `${tallyGroup} is already the Tally group of ${other.name}${other.active ? '' : ' (inactive)'}.`,
        details: { ownerId: other.id, active: other.active },
      });
    }
  }

  /**
   * The customers of an owner whose Tally group changed: each one's ledger moves to the new group at the next sync (or no longer
   * has to, when Tally already holds it there). Only rows whose pending group changes are written. The sister company's ledger
   * is not a Sundry Debtor.
   */
  private async queueGroupMove(tx: Tx, companyId: string, ownerId: string, group: string): Promise<number> {
    const [{ moved }] = await tx.$queryRaw<{ moved: bigint }[]>`
      WITH target AS (
        SELECT id, CASE WHEN COALESCE("tallyGroup", ${UNASSIGNED_GROUP}::text) = ${group}::text THEN NULL ELSE ${group}::text END AS pending
          FROM customers WHERE "companyId" = ${companyId} AND "ownerId" = ${ownerId}::uuid AND "sisterCompany" IS NULL
      ), changed AS (
        UPDATE customers c SET "tallyGroupPending" = t.pending, "updatedAt" = now()
          FROM target t WHERE c.id = t.id AND c."tallyGroupPending" IS DISTINCT FROM t.pending
        RETURNING c.id, c."tallyGroupPending" AS pending
      )
      SELECT COUNT(*) FILTER (WHERE pending IS NOT NULL) AS moved FROM changed`;
    return Number(moved);
  }

  private async auditOwner(tx: Tx, user: RequestUser, companyId: string, ownerId: string, action: string, detail: string, reason?: string) {
    await tx.customerAuditLog.create({
      data: { companyId, action, ownerId, detail, reason: reason ?? null, actorId: user.id, actorRole: user.roleCode ?? 'UNKNOWN' },
    });
  }

  private staffLinked(staffName: string, ownerName: string) {
    return new ConflictException({
      error: ERROR_CODES.STAFF_LINKED,
      message: `${staffName} is already linked to ${ownerName}.`,
    });
  }
}

/** One owner as the master routes and the list show it. */
export function ownerView(o: CollectionOwner) {
  return {
    id: o.id,
    name: o.name,
    title: o.title,
    tallyGroup: o.tallyGroup,
    staffUserId: o.staffUserId,
    active: o.active,
    deactivatedAt: o.deactivatedAt?.toISOString() ?? null,
    deactivatedBy: o.deactivatedBy,
    deactivateReason: o.deactivateReason,
    updatedAt: o.updatedAt.toISOString(),
  };
}
