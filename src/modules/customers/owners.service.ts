import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { LinkOwnerStaffDto, ListOwnersQueryDto } from './dto/customer.dto';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { orderByStable, searchAcross } from '../../common/dto/list-query';
import { CUSTOMER_AUDIT_ACTIONS, ERROR_CODES } from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { addDays, startOfBusinessToday } from '../../common/utils/date.util';
import { dec, toNumber, ZERO } from '../../common/utils/money.util';

interface BillBuckets {
  ownerId: string | null;
  notDue: Prisma.Decimal | null;
  d0to7: Prisma.Decimal | null;
  d8to15: Prisma.Decimal | null;
  d16to30: Prisma.Decimal | null;
  d30plus: Prisma.Decimal | null;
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

  async listOwners(companyId: string, query: ListOwnersQueryDto) {
    const where: Prisma.CollectionOwnerWhereInput = { companyId };
    if (query.staffUserId) where.staffUserId = query.staffUserId;
    const or = searchAcross(query.search, ['name', 'tallyGroup']);
    if (or) where.OR = or;
    const [owners, total] = await Promise.all([
      this.prisma.collectionOwner.findMany({
        where,
        skip: query.skip,
        take: query.limit,
        orderBy: orderByStable(query.sortBy ?? 'name', query.sortOrder ?? (query.sortBy ? 'desc' : 'asc')),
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
      id: o.id,
      name: o.name,
      title: o.title,
      tallyGroup: o.tallyGroup,
      staffUserId: o.staffUserId,
      staff: o.staffUserId && names.has(o.staffUserId) ? { id: o.staffUserId, fullName: names.get(o.staffUserId) } : null,
      ...totalsFor(o.id),
    }));

    return {
      ...buildPaginatedResponse(items, total, query.page, query.limit),
      unassigned: totalsFor(null),
    };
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
   * Open bills per owner, aged as not yet due / 0-7 / 8-15 / 16-30 / 30+ days past due.
   * Boundaries are UTC instants of business-day starts, so they agree with daysOverdue().
   */
  private loadBuckets(companyId: string, ownerIds: string[]): Promise<BillBuckets[]> {
    const today = startOfBusinessToday();
    const d7 = addDays(today, -7);
    const d15 = addDays(today, -15);
    const d30 = addDays(today, -30);

    return this.prisma.$queryRaw<BillBuckets[]>`
      SELECT
        c."ownerId" AS "ownerId",
        SUM(b.pending) FILTER (WHERE b."dueDate" >= ${today})                          AS "notDue",
        SUM(b.pending) FILTER (WHERE b."dueDate" < ${today} AND b."dueDate" >= ${d7})  AS "d0to7",
        SUM(b.pending) FILTER (WHERE b."dueDate" < ${d7} AND b."dueDate" >= ${d15})    AS "d8to15",
        SUM(b.pending) FILTER (WHERE b."dueDate" < ${d15} AND b."dueDate" >= ${d30})   AS "d16to30",
        SUM(b.pending) FILTER (WHERE b."dueDate" < ${d30})                             AS "d30plus"
      FROM customer_bills b
      JOIN customers c ON c.id = b."customerId"
      WHERE b.pending > 0
        AND b."companyId" = ${companyId}
        AND c."sisterCompany" IS NULL
        AND (c."ownerId" = ANY(${ownerIds}) OR c."ownerId" IS NULL)
      GROUP BY c."ownerId"`;
  }

  private staffLinked(staffName: string, ownerName: string) {
    return new ConflictException({
      error: ERROR_CODES.STAFF_LINKED,
      message: `${staffName} is already linked to ${ownerName}.`,
    });
  }
}
