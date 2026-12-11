import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { boundedList } from '../../common/dto/bounded-list';
import { dateRange } from '../../common/dto/list-query';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { CustomerHistoryQueryDto } from './dto/customer.dto';

/**
 * GET /customers/:id/history (0.2.0 step 5-16, LISTS-AND-QUERIES section 5: an audit index with no reader gets its history
 * route). The customer's trail in customer_audit_logs, newest first, by the keyset (createdAt, id) on
 * customer_audit_logs_customerId_createdAt_id_idx; the first page counts up to 1,000 (bounded-list.ts), a later page by its
 * cursor alone. analytics' activity log copies these rows by time (v_activity_customer on [createdAt, id]) and never by
 * customer, so this route is the index's reader. A deactivated customer's history is still read; another book's customer is
 * the same 404 as an unknown id. Each row carries the actor's name (null for a system row or a staff id no longer known).
 */
@Injectable()
export class CustomerHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly staff: StaffReaderService,
  ) {}

  async history(companyId: string, customerId: string, query: CustomerHistoryQueryDto) {
    const customer = await this.prisma.customer.findFirst({ where: { id: customerId, companyId }, select: { id: true } });
    if (!customer) throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_NOT_FOUND, message: `Customer ${customerId} does not exist` });
    const createdAt = dateRange(query.from, query.to);
    const { rows, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'createdAt', sortOrder: 'desc', date: true },
      { customerId, companyId, ...(createdAt ? { createdAt } : {}) } as Prisma.CustomerAuditLogWhereInput,
      (args) =>
        this.prisma.customerAuditLog.findMany({
          ...args,
          select: { id: true, action: true, detail: true, reason: true, actorId: true, actorRole: true, refs: true, createdAt: true },
        }),
      (args) => this.prisma.customerAuditLog.count(args),
    );
    const names = await this.staff.namesOf(rows.map((r) => r.actorId));
    return {
      items: rows.map((r) => ({
        id: r.id,
        action: r.action,
        detail: r.detail,
        reason: r.reason,
        actorId: r.actorId,
        actorName: names.get(r.actorId) ?? null,
        actorRole: r.actorRole,
        refs: r.refs ?? null,
        at: r.createdAt.toISOString(),
      })),
      pagination,
      nextCursor,
    };
  }
}
