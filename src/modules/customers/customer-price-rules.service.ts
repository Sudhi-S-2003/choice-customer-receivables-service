import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Customer, CustomerPriceRule, Prisma } from '@prisma/client';
import { CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, MAX_ACTIVE_RULES } from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { boundedList } from '../../common/dto/bounded-list';
import { CUSTOMER_LEVEL, priceLabel, priceNumber } from '../../common/utils/customer-price.util';
import { businessToday, fromDbDate, toDbDate } from '../../common/utils/date.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { InventoryReaderService, PriceLevelRow } from '../../infrastructure/readers/inventory-reader.service';
import { CustomerPricesService } from './customer-prices.service';
import { activeRules, requestPrices } from './customer-price-work';
import { CreatePriceRuleDto, PriceRulesQueryDto, RemoveCustomerPriceDto, UpdatePriceRuleDto } from './dto/customer-price.dto';

/** A save waits for the step of a price job that holds the customer's refresh. */
const RULE_TRANSACTION = { timeout: 15_000 };

const SCOPE_WORD = { ALL: 'every product', CATEGORY: 'category', BRAND: 'brand' } as const;

/**
 * A customer's wider price rules (P6e): a percentage on a base level for every product, a category or a brand. A customer's own price
 * for a product always comes first; of the rules, the brand's, then the category's, then the one for every product. Every change is
 * audited and asks for the customer's prices to be worked out again (customer-price-jobs.service.ts). Never deleted.
 */
@Injectable()
export class CustomerPriceRulesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryReaderService,
    private readonly prices: CustomerPricesService,
  ) {}

  async list(companyId: string, customerId: string, query: PriceRulesQueryDto) {
    await this.prices.findCustomer(companyId, customerId);
    const { rows, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'createdAt', sortOrder: 'desc', date: true },
      { companyId, customerId, ...(query.includeInactive ? {} : { active: true }) } as Prisma.CustomerPriceRuleWhereInput,
      (args) => this.prisma.customerPriceRule.findMany(args),
      (args) => this.prisma.customerPriceRule.count(args),
    );
    const levels = await this.inventory.priceLevels(companyId);
    return { items: rows.map((r) => this.view(r, levels)), pagination, nextCursor, refresh: await this.prices.refreshOf(companyId, customerId) };
  }

  async create(user: RequestUser, companyId: string, customerId: string, dto: CreatePriceRuleDto) {
    const customer = await this.prices.findCustomer(companyId, customerId);
    this.prices.assertActive(customer);
    const levels = await this.inventory.priceLevels(companyId);
    this.prices.assertBase(levels, dto.baseLevelCode);
    const from = dto.effectiveFrom ?? businessToday();
    const to = dto.effectiveTo ?? null;
    this.assertDates(from, to);
    const scope = dto.scope === 'ALL' ? null : await this.scopeOf(dto.scope, dto.scopeId!);
    const rule = await this.prisma.$transaction(async (tx) => {
      await this.prices.lockCustomer(tx, customer);
      const others = await activeRules(tx, companyId, customerId);
      if (others.length >= MAX_ACTIVE_RULES) {
        throw new ConflictException({ error: ERROR_CODES.RULES_FULL, message: `${customer.name} has ${MAX_ACTIVE_RULES} active rules already: end one it does not need.` });
      }
      this.assertFree(others, { scope: dto.scope, scopeId: scope?.id ?? null, from, to });
      const created = await tx.customerPriceRule.create({
        data: {
          companyId,
          customerId,
          scope: dto.scope,
          scopeId: scope?.id ?? null,
          scopeName: scope?.name ?? null,
          baseLevelCode: dto.baseLevelCode,
          percent: dto.percent,
          effectiveFrom: toDbDate(from),
          effectiveTo: to ? toDbDate(to) : null,
          reason: dto.reason,
          createdBy: user.id,
          updatedBy: user.id,
        },
      });
      await this.record(tx, user, customer, CUSTOMER_AUDIT_ACTIONS.PRICE_RULE_ADDED, `${this.words(created, levels)} added`, dto.reason, created.id);
      return created;
    }, RULE_TRANSACTION);
    return this.view(rule, levels);
  }

  async update(user: RequestUser, companyId: string, customerId: string, ruleId: string, dto: UpdatePriceRuleDto) {
    const customer = await this.prices.findCustomer(companyId, customerId);
    this.prices.assertActive(customer);
    const levels = await this.inventory.priceLevels(companyId);
    const rule = await this.prisma.$transaction(async (tx) => {
      await this.prices.lockCustomer(tx, customer);
      const current = await this.find(tx, companyId, customerId, ruleId);
      const from = dto.effectiveFrom ?? fromDbDate(current.effectiveFrom);
      const to = dto.effectiveTo === undefined ? (current.effectiveTo ? fromDbDate(current.effectiveTo) : null) : dto.effectiveTo;
      this.assertDates(from, to);
      // A level may have been retired since the rule ended: what stays in force stands on an active one
      const baseLevelCode = dto.baseLevelCode ?? current.baseLevelCode;
      if (baseLevelCode !== current.baseLevelCode || (current.active && (to === null || to >= businessToday()))) this.prices.assertBase(levels, baseLevelCode);
      if (current.active) this.assertFree((await activeRules(tx, companyId, customerId)).filter((r) => r.id !== ruleId), { scope: current.scope, scopeId: current.scopeId, from, to });
      const data = {
        baseLevelCode,
        percent: dto.percent === undefined ? current.percent : new Prisma.Decimal(dto.percent),
        effectiveFrom: toDbDate(from),
        effectiveTo: to ? toDbDate(to) : null,
      };
      const before = this.words(current, levels);
      const after = this.words({ ...current, ...data }, levels);
      if (before === after) return current;
      const updated = await tx.customerPriceRule.update({ where: { id: ruleId }, data: { ...data, reason: dto.reason, updatedBy: user.id } });
      await this.record(tx, user, customer, CUSTOMER_AUDIT_ACTIONS.PRICE_RULE_CHANGED, `${before} → ${after}`, dto.reason, ruleId);
      return updated;
    }, RULE_TRANSACTION);
    return this.view(rule, levels);
  }

  /** Repeated: answered as it is. Making it active again is refused when another rule took its place. */
  async setActive(user: RequestUser, companyId: string, customerId: string, ruleId: string, active: boolean, dto: RemoveCustomerPriceDto) {
    const customer = await this.prices.findCustomer(companyId, customerId);
    this.prices.assertActive(customer);
    const levels = await this.inventory.priceLevels(companyId);
    const rule = await this.prisma.$transaction(async (tx) => {
      await this.prices.lockCustomer(tx, customer);
      const current = await this.find(tx, companyId, customerId, ruleId);
      if (current.active === active) return current;
      if (active) {
        this.prices.assertBase(levels, current.baseLevelCode);
        const others = await activeRules(tx, companyId, customerId);
        if (others.length >= MAX_ACTIVE_RULES) throw new ConflictException({ error: ERROR_CODES.RULES_FULL, message: `${customer.name} has ${MAX_ACTIVE_RULES} active rules already.` });
        this.assertFree(others, { scope: current.scope, scopeId: current.scopeId, from: fromDbDate(current.effectiveFrom), to: current.effectiveTo ? fromDbDate(current.effectiveTo) : null });
      }
      const updated = await tx.customerPriceRule.update({
        where: { id: ruleId },
        data: active
          ? { active: true, deactivatedAt: null, deactivatedBy: null, deactivateReason: null, updatedBy: user.id }
          : { active: false, deactivatedAt: new Date(), deactivatedBy: user.id, deactivateReason: dto.reason, updatedBy: user.id },
      });
      const action = active ? CUSTOMER_AUDIT_ACTIONS.PRICE_RULE_REACTIVATED : CUSTOMER_AUDIT_ACTIONS.PRICE_RULE_DEACTIVATED;
      await this.record(tx, user, customer, action, `${this.words(current, levels)} ${active ? 'reactivated' : 'deactivated'}`, dto.reason, ruleId);
      return updated;
    }, RULE_TRANSACTION);
    return this.view(rule, levels);
  }

  // ------------------------------------------------------------------ Parts

  /** The trail's line, and the customer's prices asked for, in the change's transaction. */
  private async record(tx: Prisma.TransactionClient, user: RequestUser, customer: Customer, action: string, what: string, reason: string, ruleId: string) {
    await tx.customerAuditLog.create({
      data: {
        companyId: customer.companyId,
        action,
        customerId: customer.id,
        detail: `${customer.name} (${customer.code}): price rule ${what}: ${reason}`,
        reason,
        actorId: user.id,
        actorRole: user.roleCode ?? 'UNKNOWN',
        refs: { ruleId },
      },
    });
    await requestPrices(tx, 'CUSTOMER', customer.companyId, [customer.id], 'RULE', 'a price rule changed', user.id);
  }

  private async scopeOf(kind: 'CATEGORY' | 'BRAND', id: string) {
    const taxon = (await this.inventory.taxa([id])).get(id);
    if (!taxon || taxon.kind !== kind) throw new NotFoundException({ error: ERROR_CODES.SCOPE_NOT_FOUND, message: `There is no ${SCOPE_WORD[kind]} ${id}.` });
    if (!taxon.active) throw new ConflictException({ error: ERROR_CODES.SCOPE_NOT_FOUND, message: `The ${SCOPE_WORD[kind]} ${taxon.name} is inactive: choose another.` });
    return taxon;
  }

  private assertDates(from: string, to: string | null) {
    if (to !== null && to < from) throw new BadRequestException({ error: ERROR_CODES.INVALID_DATE_RANGE, message: 'The last day of the rule is before its first.' });
  }

  /** No other active rule of the customer on the same thing on any day of it. */
  private assertFree(others: CustomerPriceRule[], rule: { scope: string; scopeId: string | null; from: string; to: string | null }) {
    const clash = others.find(
      (r) =>
        r.scope === rule.scope &&
        r.scopeId === rule.scopeId &&
        (rule.to === null || fromDbDate(r.effectiveFrom) <= rule.to) &&
        (r.effectiveTo === null || fromDbDate(r.effectiveTo) >= rule.from),
    );
    if (clash) {
      throw new ConflictException({
        error: ERROR_CODES.RULE_OVERLAP,
        message: `Another rule of the customer covers ${this.scopeWords(clash)} on some of these days (from ${fromDbDate(clash.effectiveFrom)}${clash.effectiveTo ? ` to ${fromDbDate(clash.effectiveTo)}` : ''}): end it first.`,
        details: { ruleId: clash.id },
      });
    }
  }

  private async find(tx: Prisma.TransactionClient, companyId: string, customerId: string, id: string): Promise<CustomerPriceRule> {
    const rule = await tx.customerPriceRule.findFirst({ where: { id, companyId, customerId } });
    if (!rule) throw new NotFoundException({ error: ERROR_CODES.RULE_NOT_FOUND, message: `Price rule ${id} not found` });
    return rule;
  }

  private scopeWords = (r: Pick<CustomerPriceRule, 'scope' | 'scopeName'>) => (r.scope === 'ALL' ? SCOPE_WORD.ALL : `${SCOPE_WORD[r.scope]} ${r.scopeName}`);

  private words(r: CustomerPriceRule, levels: ReadonlyMap<string, PriceLevelRow>): string {
    const base = r.baseLevelCode === CUSTOMER_LEVEL ? `the customer's level${r.percent.isZero() ? '' : ` ${r.percent.gt(0) ? '+' : '-'} ${r.percent.abs().toString()}%`}` : priceLabel(levels, r.baseLevelCode, r.baseLevelCode, r.percent);
    return `${this.scopeWords(r)}: ${base}, from ${fromDbDate(r.effectiveFrom)}${r.effectiveTo ? ` to ${fromDbDate(r.effectiveTo)}` : ''}`;
  }

  private view(r: CustomerPriceRule, levels: ReadonlyMap<string, PriceLevelRow>) {
    return {
      id: r.id,
      customerId: r.customerId,
      scope: r.scope,
      scopeId: r.scopeId,
      scopeName: r.scopeName,
      baseLevelCode: r.baseLevelCode,
      baseLevelName: r.baseLevelCode === CUSTOMER_LEVEL ? null : (levels.get(r.baseLevelCode)?.name ?? r.baseLevelCode),
      percent: priceNumber(r.percent),
      effectiveFrom: fromDbDate(r.effectiveFrom),
      effectiveTo: r.effectiveTo ? fromDbDate(r.effectiveTo) : null,
      label: this.words(r, levels),
      reason: r.reason,
      active: r.active,
      deactivatedAt: r.deactivatedAt?.toISOString() ?? null,
      deactivatedBy: r.deactivatedBy,
      deactivateReason: r.deactivateReason,
      createdBy: r.createdBy,
      updatedBy: r.updatedBy,
      updatedAt: r.updatedAt.toISOString(),
    };
  }
}
