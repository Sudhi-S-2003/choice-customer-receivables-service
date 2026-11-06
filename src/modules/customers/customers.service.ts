import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { CollectionOwner, Customer, CustomerChannel, CustomerType, Prisma } from '@prisma/client';
import { OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import {
  SearchCustomersQueryDto,
  CreateCustomerDto,
  UpdateCustomerDto,
  UpdateCustomerEmailDto,
  UpdateCustomerChannelDto,
  AssignCustomerOwnerDto,
  CustomerLedgerQueryDto,
} from './dto/customer.dto';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { dateRange, orderByStable, searchAcross } from '../../common/dto/list-query';
import {
  CHANNEL_LABEL,
  CUSTOMER_AUDIT_ACTIONS,
  ERROR_CODES,
  seriesPrefixFor,
  UNASSIGNED_GROUP,
  UNASSIGNED_OWNER,
} from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { ageBills, BillFacts, CreditStandingService, standingOf } from './credit-standing.service';
import { ageBucket, ageingBuckets } from './ageing.util';
import { CreditRules } from '../../infrastructure/readers/compliance-settings-reader.service';
import { formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { businessDate, daysOverdue, startOfBusinessToday } from '../../common/utils/date.util';

type CustomerWithOwner = Customer & { owner?: CollectionOwner | null };

// A2 default: a Lulu account bills on Lulu, retail and walk-in on Retail, the rest on Institutional
function inferChannel(c: { customerType: CustomerType; name: string }): CustomerChannel {
  if (/\blulu\b/i.test(c.name)) return CustomerChannel.LULU;
  return c.customerType === CustomerType.RETAIL || c.customerType === CustomerType.WALKIN
    ? CustomerChannel.RETAIL
    : CustomerChannel.INSTITUTIONAL;
}

const ownerLabel = (o: { name: string; title: string | null } | null | undefined) =>
  o ? (o.title ? `${o.name} · ${o.title}` : o.name) : 'Unassigned';

@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly creditStanding: CreditStandingService,
    private readonly orders: OrderReaderService,
  ) {}

  async searchCustomers(companyId: string, query: SearchCustomersQueryDto) {
    const where: Prisma.CustomerWhereInput = { companyId };
    if (query.customerType) {
      where.customerType = query.customerType;
    }
    if (query.channel) {
      where.channel = query.channel;
    }
    if (query.ownerId === UNASSIGNED_OWNER) {
      where.ownerId = null;
      where.sisterCompany = null;
    } else if (query.ownerId) {
      where.ownerId = query.ownerId;
    }
    if (query.sisterCompany) {
      where.sisterCompany = query.sisterCompany;
    }
    // Every word of the search must appear in one of the fields
    const words = query.search?.split(/\s+/).filter(Boolean) ?? [];
    if (words.length > 0) where.AND = words.map((w) => ({ OR: searchAcross(w, ['name', 'code', 'phone', 'gstin', 'area']) }));

    const [customers, total] = await Promise.all([
      this.prisma.customer.findMany({
        where,
        include: { owner: true },
        skip: query.skip,
        take: query.limit,
        orderBy: orderByStable(query.sortBy ?? 'name', query.sortOrder ?? (query.sortBy ? 'desc' : 'asc')),
      }),
      this.prisma.customer.count({ where }),
    ]);

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills(customers.map((c) => c.id)), this.creditStanding.rules(companyId)]);
    const items = customers.map((c) => this.toCustomerView(c, overdue, rules));

    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  async getCustomer(companyId: string, id: string) {
    const customer = await this.findOrThrow(companyId, id);
    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id]), this.creditStanding.rules(companyId)]);
    return this.toCustomerView(customer, overdue, rules);
  }

  async createCustomer(companyId: string, dto: CreateCustomerDto) {
    const existing = await this.prisma.customer.findUnique({ where: { companyId_code: { companyId, code: dto.code } } });
    if (existing) {
      throw new ConflictException({
        error: ERROR_CODES.CUSTOMER_CODE_EXISTS,
        message: `Customer code ${dto.code} is already in use`,
      });
    }

    const channel = inferChannel(dto);
    const customer = await this.prisma.customer.create({
      data: {
        ...dto,
        companyId,
        channel,
        seriesPrefix: seriesPrefixFor(companyId, channel),
        email: dto.email ?? null,
        gstin: dto.gstin ?? null,
        currentOutstanding: ZERO,
      },
    });
    return this.toCustomerView(customer, new Map(), await this.creditStanding.rules(companyId));
  }

  async updateCustomer(user: RequestUser, companyId: string, id: string, dto: UpdateCustomerDto) {
    const current = await this.findOrThrow(companyId, id);
    // Named fields, never the DTO: outstanding, series, channel, owner and sister company move only through their own rules
    const data: Prisma.CustomerUpdateInput = {
      name: dto.name,
      tallyName: dto.tallyName,
      customerType: dto.customerType,
      gstin: dto.gstin,
      address: dto.address,
      area: dto.area,
      pincode: dto.pincode,
      distanceKm: dto.distanceKm,
      phone: dto.phone,
      stateCode: dto.stateCode,
      creditLimit: dto.creditLimit,
      creditDays: dto.creditDays,
      defaultPriceLevel: dto.defaultPriceLevel,
      email: dto.email,
    };
    // The same audit line PUT /:id/email writes, and one for credit terms: a higher limit approves orders
    const changes = [
      dto.creditLimit !== undefined && !current.creditLimit.equals(dto.creditLimit) ? `credit limit ${current.creditLimit.toFixed(2)} → ${dto.creditLimit.toFixed(2)}` : null,
      dto.creditDays !== undefined && current.creditDays !== dto.creditDays ? `credit days ${current.creditDays} → ${dto.creditDays}` : null,
      dto.defaultPriceLevel !== undefined && current.defaultPriceLevel !== dto.defaultPriceLevel ? `price level ${current.defaultPriceLevel} → ${dto.defaultPriceLevel}` : null,
    ].filter(Boolean);
    const emailChanged = dto.email !== undefined && current.email !== dto.email;
    const customer = await this.prisma.$transaction(async (tx) => {
      const row = await tx.customer.update({ where: { id }, data, include: { owner: true } });
      const audit = { companyId, customerId: id, actorId: user.id, actorRole: user.roleCode ?? 'UNKNOWN' };
      if (emailChanged) {
        await tx.customerAuditLog.create({
          data: { ...audit, action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_EMAIL_CHANGED, detail: `${current.name} (${current.code}): ${current.email ?? '—'} → ${dto.email}` },
        });
      }
      if (changes.length > 0) {
        await tx.customerAuditLog.create({
          data: { ...audit, action: CUSTOMER_AUDIT_ACTIONS.CREDIT_TERMS_CHANGED, detail: `${current.name} (${current.code}): ${changes.join(', ')}` },
        });
      }
      return row;
    });

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id]), this.creditStanding.rules(companyId)]);
    return this.toCustomerView(customer, overdue, rules);
  }

  async updateEmail(user: RequestUser, companyId: string, id: string, dto: UpdateCustomerEmailDto) {
    const current = await this.findOrThrow(companyId, id);
    if (current.email === dto.email) {
      return { customerId: current.id, email: current.email, updatedAt: current.updatedAt.toISOString() };
    }
    const customer = await this.prisma.$transaction(async (tx) => {
      const row = await tx.customer.update({ where: { id }, data: { email: dto.email } });
      await tx.customerAuditLog.create({
        data: {
          companyId,
          action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_EMAIL_CHANGED,
          customerId: id,
          detail: `${current.name} (${current.code}): ${current.email ?? '—'} → ${dto.email ?? '— (cleared)'}`,
          actorId: user.id,
          actorRole: user.roleCode ?? 'UNKNOWN',
        },
      });
      return row;
    });

    return {
      customerId: customer.id,
      email: customer.email,
      updatedAt: customer.updatedAt.toISOString(),
    };
  }

  /**
   * Changes a customer's default channel and the series it bills on. New orders follow it;
   * invoices already issued keep their numbers. The sister company stays on the institutional series.
   */
  async updateChannel(user: RequestUser, companyId: string, id: string, dto: UpdateCustomerChannelDto) {
    const customer = await this.findOrThrow(companyId, id);
    if (customer.sisterCompany) {
      throw new BadRequestException({
        error: ERROR_CODES.SISTER_CHANNEL,
        message: 'The sister company is always billed on the institutional series.',
        details: { customerId: id },
      });
    }

    let updated = customer;
    if (customer.channel !== dto.channel) {
      const seriesPrefix = seriesPrefixFor(companyId, dto.channel);
      updated = await this.prisma.$transaction(async (tx) => {
        const row = await tx.customer.update({
          where: { id },
          data: { channel: dto.channel, channelSource: 'MANUAL', seriesPrefix },
          include: { owner: true },
        });
        await tx.customerAuditLog.create({
          data: {
            companyId,
            action: CUSTOMER_AUDIT_ACTIONS.CHANNEL_CHANGED,
            customerId: id,
            detail: `${customer.name}: channel ${CHANNEL_LABEL[customer.channel]} → ${CHANNEL_LABEL[dto.channel]} (series ${seriesPrefix}): ${dto.reason}`,
            reason: dto.reason,
            actorId: user.id,
            actorRole: user.roleCode ?? 'UNKNOWN',
          },
        });
        return row;
      });
    }

    const [overdue, rules] = await Promise.all([this.creditStanding.loadOpenBills([id]), this.creditStanding.rules(companyId)]);
    return this.toCustomerView(updated, overdue, rules);
  }

  /**
   * Assigns one customer or many to a collection owner (null = Unassigned), all or nothing.
   * The Tally group change waits for the sync (`tallyGroupPending`); each changed customer is audited.
   */
  async assignOwner(user: RequestUser, companyId: string, dto: AssignCustomerOwnerDto) {
    const owner = dto.ownerId
      ? await this.prisma.collectionOwner.findFirst({ where: { id: dto.ownerId, companyId } })
      : null;
    if (dto.ownerId && !owner) {
      throw new NotFoundException({
        error: ERROR_CODES.OWNER_NOT_FOUND,
        message: `Collection owner ${dto.ownerId} does not exist in ${companyId}`,
      });
    }

    const ids = [...new Set(dto.customerIds)];
    const targetGroup = owner?.tallyGroup ?? UNASSIGNED_GROUP;

    const changed = await this.prisma.$transaction(
      async (tx) => {
        // Row locks in a fixed order: concurrent assignments of the same customers queue up
        await tx.$queryRaw`SELECT id FROM customers WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
        // Bounded by MAX_BULK_OWNER_CUSTOMERS (DTO)
        const customers = await tx.customer.findMany({
          where: { id: { in: ids }, companyId },
          include: { owner: true },
        });

        const found = new Set(customers.map((c) => c.id));
        const missing = ids.filter((id) => !found.has(id));
        if (missing.length > 0) {
          throw new NotFoundException({
            error: ERROR_CODES.CUSTOMER_NOT_FOUND,
            message: `Customers not found in ${companyId}: ${missing.join(', ')}`,
            details: { customerIds: missing },
          });
        }
        const sister = customers.find((c) => c.sisterCompany);
        if (sister) {
          throw new BadRequestException({
            error: ERROR_CODES.SISTER_OWNER,
            message: `${sister.name} is the sister company's ledger (not a Sundry Debtor): it has no collection owner.`,
            details: { customerId: sister.id },
          });
        }

        const moving = customers.filter((c) => (c.ownerId ?? null) !== (owner?.id ?? null));
        const pendingOf = (c: { tallyGroup: string | null }) =>
          (c.tallyGroup ?? UNASSIGNED_GROUP) === targetGroup ? null : targetGroup;

        // Two statements however large the selection: the pending group is either null or the target
        for (const pending of [null, targetGroup]) {
          const rows = moving.filter((c) => pendingOf(c) === pending).map((c) => c.id);
          if (rows.length > 0) {
            await tx.customer.updateMany({
              where: { id: { in: rows } },
              data: { ownerId: owner?.id ?? null, tallyGroupPending: pending },
            });
          }
        }

        if (moving.length > 0) {
          await tx.customerAuditLog.createMany({
            data: moving.map((c) => {
              const pending = pendingOf(c);
              const tallyNow = c.tallyGroup ?? UNASSIGNED_GROUP;
              return {
                companyId,
                action: CUSTOMER_AUDIT_ACTIONS.OWNER_CHANGED,
                customerId: c.id,
                ownerId: owner?.id ?? null,
                detail: `${c.name}: collection owner ${ownerLabel(c.owner)} → ${ownerLabel(owner)}${dto.customerIds.length > 1 ? ` (bulk, ${dto.customerIds.length} customers)` : ''}; Tally group ${pending ? `${tallyNow} → ${pending} at the next sync (A5)` : `stays ${tallyNow}`}: ${dto.reason}`,
                reason: dto.reason,
                actorId: user.id,
                actorRole: user.roleCode ?? 'UNKNOWN',
              };
            }),
          });
        }
        return moving.length;
      },
      { timeout: 15_000 },
    );

    return {
      changed,
      unchanged: ids.length - changed,
      owner: owner
        ? { id: owner.id, name: owner.name, title: owner.title, tallyGroup: owner.tallyGroup, staffUserId: owner.staffUserId }
        : null,
    };
  }

  async getLedger(companyId: string, id: string, query: CustomerLedgerQueryDto) {
    const customer = await this.findOrThrow(companyId, id);
    const where: Prisma.CustomerBillWhereInput = { customerId: id, pending: { gt: 0 } };
    if (query.orderId) where.orderId = query.orderId;
    if (query.overdue === true) where.dueDate = { lt: startOfBusinessToday() };
    if (query.overdue === false) where.dueDate = { gte: startOfBusinessToday() };
    const billDate = dateRange(query.from, query.to);
    if (billDate) where.billDate = billDate;
    const or = searchAcross(query.search, ['ref']);
    if (or) where.OR = or;

    const [bills, total] = await Promise.all([
      this.prisma.customerBill.findMany({
        where,
        skip: query.skip,
        take: query.limit,
        orderBy: orderByStable(query.sortBy ?? 'dueDate', query.sortOrder ?? (query.sortBy ? 'desc' : 'asc')),
      }),
      this.prisma.customerBill.count({ where }),
    ]);

    const items = bills.map((b) => ({
      id: b.id,
      ref: b.ref,
      opening: b.opening,
      billDate: businessDate(b.billDate),
      dueDate: businessDate(b.dueDate),
      amount: toNumber(b.amount),
      pending: toNumber(b.pending),
      daysOverdue: daysOverdue(b.dueDate),
      bucket: ageBucket(daysOverdue(b.dueDate)),
      orderId: b.orderId,
    }));

    const running = await this.runningLedger(companyId, customer);
    return {
      customerId: customer.id,
      customerName: customer.name,
      creditLimit: toNumber(customer.creditLimit),
      totalOutstanding: toNumber(customer.currentOutstanding),
      ...running,
      ...buildPaginatedResponse(items, total, query.page, query.limit),
    };
  }

  /**
   * Opening bills and invoices on the debit side, every receipt on the credit side. Cash-on-delivery invoices still with
   * the driver are listed apart: they are not on account, so the closing balance always equals currentOutstanding.
   */
  private async runningLedger(companyId: string, customer: CustomerWithOwner) {
    const [opening, receipts, invoices, openMap, rules] = await Promise.all([
      this.prisma.customerBill.findMany({ where: { customerId: customer.id, orderId: null } }),
      this.prisma.receipt.findMany({ where: { companyId, customerId: customer.id }, include: { allocations: true } }),
      this.orders.customerInvoices(companyId, customer.id),
      this.creditStanding.loadOpenBills([customer.id]),
      this.creditStanding.rules(companyId),
    ]);
    const tolerance = new Prisma.Decimal('0.005');
    const settled = (o: (typeof invoices)[number]) => o.amountReceived.plus(o.creditAmount).gte(o.grandTotal.minus(tolerance));
    const invoiceOf = new Map(invoices.map((o) => [o.orderId, o.invoiceNo]));

    const rows: Array<{ id: string; date: string; kind: string; ref: string; detail: string; debit: number; credit: number; orderId: string | null; receiptId: string | null }> = [];
    for (const b of opening) {
      rows.push({ id: b.id, date: businessDate(b.billDate), kind: 'OPENING_BILL', ref: b.ref, detail: 'Opening balance bill (carried from Tally)', debit: toNumber(b.amount), credit: 0, orderId: null, receiptId: null });
    }
    for (const o of invoices.filter(settled)) {
      const how = o.creditAmount.gte(o.grandTotal.minus(tolerance))
        ? 'on account'
        : o.creditAmount.gt(0)
          ? `part on account (${formatInr(o.creditAmount)})`
          : o.deliveryRequired
            ? 'paid on delivery'
            : 'paid at counter';
      rows.push({ id: o.orderId, date: o.invoicedAt.toISOString(), kind: 'INVOICE', ref: o.invoiceNo, detail: `Sales invoice · ${how}`, debit: toNumber(o.grandTotal), credit: 0, orderId: o.orderId, receiptId: null });
    }
    for (const r of receipts) {
      const against = r.allocations.length ? r.allocations.map((a) => a.ref).join(', ') : (r.orderId && invoiceOf.get(r.orderId)) || '';
      const where = r.context === 'COLLECTION' ? 'Collection' : r.context === 'DELIVERY' ? 'Collected on delivery' : 'Paid at counter';
      rows.push({ id: r.id, date: r.createdAt.toISOString(), kind: 'RECEIPT', ref: r.receiptNo, detail: `${where} · against ${against}`, debit: 0, credit: toNumber(r.total), orderId: r.orderId, receiptId: r.id });
    }
    rows.sort((a, b) => a.date.localeCompare(b.date) || b.debit - a.debit);
    let balance = new Prisma.Decimal(0);
    const entries = rows.map((r) => {
      balance = balance.plus(r.debit).minus(r.credit);
      return { ...r, balance: toNumber(balance) };
    });

    const open = openMap.get(customer.id) ?? [];
    const openBills = ageBills(open).map((b) => ({ ...b, bucket: ageBucket(b.overdueDays) }));
    return {
      customer: this.toCustomerView(customer, openMap, rules),
      entries,
      closingBalance: toNumber(balance),
      openBills,
      buckets: ageingBuckets(openBills),
      awaitingCollection: invoices
        .filter((o) => !settled(o))
        .map((o) => ({ orderId: o.orderId, invoiceNo: o.invoiceNo, amount: toNumber(o.grandTotal.minus(o.amountReceived).minus(o.creditAmount)), status: o.status })),
    };
  }

  // Another company's customer does not exist here: the same 404 as an unknown id
  private async findOrThrow(companyId: string, id: string): Promise<CustomerWithOwner> {
    const customer = await this.prisma.customer.findFirst({ where: { id, companyId }, include: { owner: true } });
    if (!customer) {
      throw new NotFoundException({
        error: ERROR_CODES.CUSTOMER_NOT_FOUND,
        message: `Customer ${id} does not exist`,
      });
    }
    return customer;
  }

  toCustomerView(c: CustomerWithOwner, bills: Map<string, BillFacts[]>, rules: CreditRules) {
    const standing = standingOf(c, bills.get(c.id) ?? [], rules);
    const available = c.creditLimit.minus(c.currentOutstanding);

    const owner = c.owner ?? null;

    return {
      id: c.id,
      companyId: c.companyId,
      code: c.code,
      name: c.name,
      customerType: c.customerType,
      channel: c.channel,
      channelSource: c.channelSource,
      seriesPrefix: c.seriesPrefix,
      sisterCompany: c.sisterCompany,
      ownerId: c.ownerId,
      owner: owner
        ? { id: owner.id, name: owner.name, title: owner.title, tallyGroup: owner.tallyGroup, staffUserId: owner.staffUserId }
        : null,
      tallyName: c.tallyName,
      tallyGroup: c.tallyGroup,
      tallyGroupPending: c.tallyGroupPending,
      gstin: c.gstin,
      address: c.address,
      area: c.area,
      pincode: c.pincode,
      distanceKm: toNumber(c.distanceKm),
      phone: c.phone,
      stateCode: c.stateCode,
      creditLimit: toNumber(c.creditLimit),
      currentOutstanding: toNumber(c.currentOutstanding),
      availableCredit: toNumber(available),
      isOverdue: standing.overdueAmount > 0 || (c.creditLimit.gt(0) && available.lt(0)),
      creditDays: c.creditDays,
      defaultPriceLevel: c.defaultPriceLevel,
      email: c.email,
      standing,
      updatedAt: c.updatedAt.toISOString(),
    };
  }
}
