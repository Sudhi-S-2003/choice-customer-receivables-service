import { Injectable, NotFoundException } from '@nestjs/common';
import { Customer, CustomerPrice, CustomerPriceSource, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CatalogItem, InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, LEVEL_LABEL } from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { orderByStable } from '../../common/dto/list-query';
import { businessDate, formatDbDate, toDbDate } from '../../common/utils/date.util';
import { formatInr, toNumber } from '../../common/utils/money.util';
import { ListCustomerPricesQueryDto, RemoveCustomerPriceDto, SetCustomerPriceDto } from './dto/customer.dto';

/**
 * A customer's own price for an item, which overrides the price level. Items and level prices are read from
 * inventory-godown-service's contract views before any write, so its outage is a clean 503 with nothing saved.
 */
@Injectable()
export class CustomerPricesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryReaderService,
  ) {}

  async list(companyId: string, customerId: string, query: ListCustomerPricesQueryDto) {
    const customer = await this.findCustomer(companyId, customerId);
    const where: Prisma.CustomerPriceWhereInput = { companyId, customerId };
    if (query.itemId) where.itemId = query.itemId;

    const [rows, total] = await Promise.all([
      this.prisma.customerPrice.findMany({
        where,
        skip: query.skip,
        take: query.limit,
        orderBy: orderByStable(query.sortBy ?? 'updatedAt', query.sortOrder ?? 'desc'),
      }),
      this.prisma.customerPrice.count({ where }),
    ]);

    const catalog = await this.inventory.findCatalogItems(rows.map((r) => r.itemId));
    const levelPrices = await this.inventory.levelPrices(companyId, customer.defaultPriceLevel, [...catalog.values()]);
    const items = rows.map((r) =>
      this.toView(r, catalog.get(r.itemId), levelPrices.get(r.itemId), customer.defaultPriceLevel),
    );

    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  async set(user: RequestUser, companyId: string, customerId: string, itemId: string, dto: SetCustomerPriceDto) {
    const customer = await this.findCustomer(companyId, customerId);
    const item = (await this.inventory.findCatalogItems([itemId])).get(itemId);
    if (!item) {
      throw new NotFoundException({ error: ERROR_CODES.ITEM_NOT_FOUND, message: `Item ${itemId} does not exist` });
    }
    const levelPrices = await this.inventory.levelPrices(companyId, customer.defaultPriceLevel, [item]);

    const price = new Prisma.Decimal(dto.price);
    const key = { companyId, customerId, itemId };
    const saved = await this.prisma.$transaction(async (tx) => {
      await this.lockCustomer(tx, customerId);
      const current = await tx.customerPrice.findUnique({ where: { companyId_customerId_itemId: key } });
      const row = await tx.customerPrice.upsert({
        where: { companyId_customerId_itemId: key },
        update: { unitPrice: price, source: CustomerPriceSource.MANUAL, updatedById: user.id },
        create: { ...key, unitPrice: price, source: CustomerPriceSource.MANUAL, updatedById: user.id },
      });
      await tx.customerPriceChange.create({
        data: {
          ...key,
          customerName: customer.name,
          oldPrice: current?.unitPrice ?? null,
          newPrice: price,
          effectiveFrom: toDbDate(businessDate()),
          reason: dto.reason,
          source: CustomerPriceSource.MANUAL,
          changedBy: user.id,
        },
      });
      await tx.customerAuditLog.create({
        data: {
          companyId,
          action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_PRICE_SET,
          customerId,
          detail: `${customer.name} · ${item.name}: ${current ? formatInr(current.unitPrice) : 'no customer price'} → ${formatInr(price)}: ${dto.reason}`,
          reason: dto.reason,
          actorId: user.id,
          actorRole: user.roleCode ?? 'UNKNOWN',
        },
      });
      return row;
    });

    return this.toView(saved, item, levelPrices.get(itemId), customer.defaultPriceLevel);
  }

  async remove(user: RequestUser, companyId: string, customerId: string, itemId: string, dto: RemoveCustomerPriceDto) {
    const customer = await this.findCustomer(companyId, customerId);
    // The name only colours the audit text, so an inventory outage must not stop a price being removed
    const item = (await this.inventory.findCatalogItems([itemId]).catch(() => new Map<string, { name: string }>())).get(itemId);

    const key = { companyId, customerId, itemId };
    await this.prisma.$transaction(async (tx) => {
      await this.lockCustomer(tx, customerId);
      const current = await tx.customerPrice.findUnique({ where: { companyId_customerId_itemId: key } });
      if (!current) {
        throw new NotFoundException({
          error: ERROR_CODES.CUSTOMER_PRICE_NOT_FOUND,
          message: `${customer.name} has no price of its own for item ${itemId}`,
        });
      }
      await tx.customerPrice.delete({ where: { id: current.id } });
      await tx.customerPriceChange.create({
        data: {
          ...key,
          customerName: customer.name,
          oldPrice: current.unitPrice,
          newPrice: null,
          effectiveFrom: toDbDate(businessDate()),
          reason: dto.reason,
          source: CustomerPriceSource.MANUAL,
          changedBy: user.id,
        },
      });
      await tx.customerAuditLog.create({
        data: {
          companyId,
          action: CUSTOMER_AUDIT_ACTIONS.CUSTOMER_PRICE_REMOVED,
          customerId,
          detail: `${customer.name} · ${item?.name ?? itemId}: customer price ${formatInr(current.unitPrice)} removed (the ${LEVEL_LABEL[customer.defaultPriceLevel]} price applies): ${dto.reason}`,
          reason: dto.reason,
          actorId: user.id,
          actorRole: user.roleCode ?? 'UNKNOWN',
        },
      });
    });

    return { customerId, itemId, removed: true };
  }

  // Concurrent changes for a customer queue up, so each change row's old price is the true one.
  // NO KEY: bills and receipts inserted for this customer meanwhile are not held back.
  private async lockCustomer(tx: Prisma.TransactionClient, customerId: string) {
    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} FOR NO KEY UPDATE`;
  }

  // Another company's customer does not exist here: the same 404 as an unknown id
  private async findCustomer(companyId: string, id: string): Promise<Customer> {
    const customer = await this.prisma.customer.findFirst({ where: { id, companyId } });
    if (!customer) {
      throw new NotFoundException({
        error: ERROR_CODES.CUSTOMER_NOT_FOUND,
        message: `Customer ${id} does not exist`,
      });
    }
    return customer;
  }

  private toView(p: CustomerPrice, item: CatalogItem | undefined, levelPrice: Prisma.Decimal | undefined, level: string) {
    return {
      id: p.id,
      customerId: p.customerId,
      itemId: p.itemId,
      unitPrice: toNumber(p.unitPrice),
      source: p.source,
      sampleCount: p.sampleCount,
      lastDate: p.lastDate ? formatDbDate(p.lastDate) : null,
      levelLabel: p.levelLabel,
      updatedById: p.updatedById,
      updatedAt: p.updatedAt.toISOString(),
      // An item gone from the catalog keeps its price row: only its id is known
      item: {
        id: p.itemId,
        sku: item?.sku ?? null,
        name: item?.name ?? null,
        uom: item?.primaryUom ?? null,
      },
      levelPrice: levelPrice ? toNumber(levelPrice) : null,
      level,
    };
  }
}
