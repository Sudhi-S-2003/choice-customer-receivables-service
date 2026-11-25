import { BadRequestException, Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// The pg-reader pattern first: dates as YYYY-MM-DD text, instants as Dates, whatever the process zone
import { sqlInstant } from './pg-types';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { assertShallow, boundedTotal } from '../../common/dto/bounded-list';
import { cursorPage, decodeCursor } from '../../common/dto/cursor';
import { cursorInstant } from '../../common/dto/cursor-instant';

export interface OrderRef {
  orderId: string;
  orderNo: string;
  invoiceNo: string | null;
  companyId: string;
  customerId: string;
  grandTotal: Prisma.Decimal;
}

export interface CustomerInvoice {
  orderId: string;
  orderNo: string;
  invoiceNo: string;
  invoicedAt: Date;
  grandTotal: Prisma.Decimal;
  amountReceived: Prisma.Decimal;
  creditAmount: Prisma.Decimal;
  deliveryRequired: boolean;
  status: string;
}

export interface CreditableLine {
  lineId: string;
  itemId: string;
  sku: string;
  itemName: string;
  uom: string;
  hsnCode: string | null;
  godownId: string | null;
  batchId: string | null;
  qty: Prisma.Decimal;
  unitPrice: Prisma.Decimal;
  gstRate: Prisma.Decimal;
  taxableAmount: Prisma.Decimal;
}

/** An invoice and its lines. creditable: the customer has it, so delivered or a counter sale. */
export interface CreditableInvoice {
  orderId: string;
  orderNo: string;
  invoiceNo: string;
  invoicedAt: Date | null;
  companyId: string;
  customerId: string;
  customerName: string;
  status: string;
  creditable: boolean;
  placeOfSupply: string | null;
  isInterState: boolean;
  subtotal: Prisma.Decimal;
  discountAmount: Prisma.Decimal;
  grandTotal: Prisma.Decimal;
  creditAmount: Prisma.Decimal;
  lines: CreditableLine[];
}

/** A position in the running ledger's order (at, kind, id), as GET /customers/:id/ledger pages it. */
export interface LedgerPosition {
  at: Date;
  kind: string;
  id: string;
}

const INVOICE_COLUMNS = `order_id, order_no, invoice_no, invoiced_at, grand_total, amount_received, credit_amount, delivery_required, status`;
// Paid in full or put on account: on the ledger. Otherwise the money is still with the driver (awaitingCollection)
const SETTLED = `amount_received + credit_amount >= grand_total - 0.005`;
// The invoice rows' place in the ledger order: kind INVOICE, id the order id, compared byte by byte like the other rows. Each states the
// plain bound on invoiced_at, where the index scan starts: an OR is only a filter to PostgreSQL, and reads from the customer's first invoice
const AFTER = `invoiced_at >= $3::timestamptz AND (invoiced_at > $3::timestamptz OR 'INVOICE' COLLATE "C" > $4 OR ('INVOICE' = $4 AND order_id COLLATE "C" > $5))`;
const AT_OR_BEFORE = `invoiced_at <= $3::timestamptz AND (invoiced_at < $3::timestamptz OR 'INVOICE' COLLATE "C" < $4 OR ('INVOICE' = $4 AND order_id COLLATE "C" <= $5))`;
const BEFORE = `invoiced_at <= $3::timestamptz AND (invoiced_at < $3::timestamptz OR 'INVOICE' COLLATE "C" < $4 OR ('INVOICE' = $4 AND order_id COLLATE "C" < $5))`;
// Cash on delivery invoices still with the drivers, of one customer
const MAX_UNSETTLED = 500;

const CREDITABLE_COLUMNS = `company_id, order_id, order_no, invoice_no, invoiced_at, customer_id, customer_name, status, creditable, place_of_supply, is_inter_state, subtotal, discount_amount, grand_total, credit_amount, line_id, item_id, sku, item_name, uom, hsn_code, godown_id, batch_id, qty, unit_price, gst_rate, taxable_amount`;

/**
 * Direct read-only access to choice_order_db (AGENT.md 3.5): v_dispatch_orders and v_customer_invoices, as the read-only
 * role. Never the owner's tables, never writes. A failed read is a 503.
 */
@Injectable()
export class OrderReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(OrderReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('ORDER_READ_DATABASE_URL'),
      max: Number(config.get<string>('ORDER_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'customer-receivables-service',
    });
    this.pool.on('error', (err) => this.logger.error(`Order read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /** The orders of one page of receipts, or of one counter day's. */
  async ordersOf(orderIds: string[]): Promise<Map<string, OrderRef>> {
    const ids = [...new Set(orderIds.filter(Boolean))];
    if (ids.length === 0) return new Map();
    const rows = await this.query(
      `SELECT order_id, order_no, invoice_no, company_id, customer_id, grand_total FROM v_dispatch_orders WHERE order_id = ANY($1::text[])`,
      [ids],
    );
    return new Map(
      rows.map((r) => [
        r.order_id,
        {
          orderId: r.order_id,
          orderNo: r.order_no,
          invoiceNo: r.invoice_no,
          companyId: r.company_id,
          customerId: r.customer_id,
          grandTotal: new Prisma.Decimal(r.grand_total),
        },
      ]),
    );
  }

  /**
   * One page of a customer's settled invoices in the running ledger's order, after a position (or from a start) and
   * before an end, limit rows at most. Served by sales_orders [companyId, customerId, invoicedAt].
   */
  async ledgerInvoices(
    companyId: string,
    customerId: string,
    window: { after?: LedgerPosition; from?: Date; before?: Date },
    limit: number,
  ): Promise<CustomerInvoice[]> {
    const params: unknown[] = [companyId, customerId];
    const where = [`company_id = $1`, `customer_id = $2`, SETTLED];
    if (window.after) {
      params.push(sqlInstant(window.after.at), window.after.kind, window.after.id);
      where.push(AFTER);
    } else if (window.from) {
      params.push(sqlInstant(window.from));
      where.push(`invoiced_at >= $3::timestamptz`);
    }
    if (window.before) {
      params.push(sqlInstant(window.before));
      where.push(`invoiced_at < $${params.length}::timestamptz`);
    }
    params.push(limit);
    const rows = await this.query(
      `SELECT ${INVOICE_COLUMNS} FROM v_customer_invoices WHERE ${where.join(' AND ')}
        ORDER BY invoiced_at, order_id COLLATE "C" LIMIT $${params.length}`,
      params,
    );
    return rows.map((r) => this.toInvoice(r));
  }

  /**
   * The same rows newest first (GET /customers/:id/ledger?entriesOrder=desc): strictly before a position (or before an end)
   * and from a start, limit rows at most, in the reverse of the ledger order. Same index as ledgerInvoices, read backwards.
   */
  async ledgerInvoicesNewestFirst(
    companyId: string,
    customerId: string,
    window: { beforePosition?: LedgerPosition; before?: Date; from?: Date },
    limit: number,
  ): Promise<CustomerInvoice[]> {
    const params: unknown[] = [companyId, customerId];
    const where = [`company_id = $1`, `customer_id = $2`, SETTLED];
    if (window.beforePosition) {
      params.push(sqlInstant(window.beforePosition.at), window.beforePosition.kind, window.beforePosition.id);
      where.push(BEFORE);
    } else if (window.before) {
      params.push(sqlInstant(window.before));
      where.push(`invoiced_at < $3::timestamptz`);
    }
    if (window.from) {
      params.push(sqlInstant(window.from));
      where.push(`invoiced_at >= $${params.length}::timestamptz`);
    }
    params.push(limit);
    const rows = await this.query(
      `SELECT ${INVOICE_COLUMNS} FROM v_customer_invoices WHERE ${where.join(' AND ')}
        ORDER BY invoiced_at DESC, order_id COLLATE "C" DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map((r) => this.toInvoice(r));
  }

  /**
   * The settled invoices' total up to and including a position, strictly before one, before a date, or all of them (everything):
   * their part of a balance. Nothing named is 0, the opening balance of a ledger read from its start. A balance is the sum of what
   * came before it, so this reads one side of one customer's invoices, from the position back: no balance is stored.
   */
  async ledgerInvoicesTotal(
    companyId: string,
    customerId: string,
    upTo: { position?: LedgerPosition; beforePosition?: LedgerPosition; before?: Date; everything?: boolean },
  ): Promise<Prisma.Decimal> {
    const params: unknown[] = [companyId, customerId];
    let bound: string;
    if (upTo.position) {
      params.push(sqlInstant(upTo.position.at), upTo.position.kind, upTo.position.id);
      bound = AT_OR_BEFORE;
    } else if (upTo.beforePosition) {
      params.push(sqlInstant(upTo.beforePosition.at), upTo.beforePosition.kind, upTo.beforePosition.id);
      bound = BEFORE;
    } else if (upTo.before) {
      params.push(sqlInstant(upTo.before));
      bound = `invoiced_at < $3::timestamptz`;
    } else if (upTo.everything) {
      bound = 'TRUE';
    } else {
      return new Prisma.Decimal(0);
    }
    const [row] = await this.query(
      `SELECT COALESCE(SUM(grand_total), 0) AS total FROM v_customer_invoices WHERE company_id = $1 AND customer_id = $2 AND ${SETTLED} AND ${bound}`,
      params,
    );
    return new Prisma.Decimal(row?.total ?? 0);
  }

  /**
   * Invoices not yet settled: cash on delivery still with the driver. Few per customer, MAX_UNSETTLED at most, read in their order from
   * order-sales' index of those alone (sales_orders_unsettled_invoices_idx): NOT (SETTLED) is its condition, word for word through the
   * view, so neither may change alone.
   */
  async unsettledInvoices(companyId: string, customerId: string): Promise<CustomerInvoice[]> {
    const rows = await this.query(
      `SELECT ${INVOICE_COLUMNS} FROM v_customer_invoices WHERE company_id = $1 AND customer_id = $2 AND NOT (${SETTLED})
        ORDER BY invoiced_at, order_id LIMIT ${MAX_UNSETTLED}`,
      [companyId, customerId],
    );
    return rows.map((r) => this.toInvoice(r));
  }

  /** Invoice numbers of some orders (one page's), for receipts that name an order but no bill. */
  async invoiceNosOf(companyId: string, orderIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(orderIds.filter(Boolean))];
    if (ids.length === 0) return new Map();
    const rows = await this.query(`SELECT order_id, invoice_no FROM v_customer_invoices WHERE company_id = $1 AND order_id = ANY($2::text[])`, [companyId, ids]);
    return new Map(rows.map((r) => [r.order_id as string, r.invoice_no as string]));
  }

  private toInvoice(r: any): CustomerInvoice {
    return {
      orderId: r.order_id,
      orderNo: r.order_no,
      invoiceNo: r.invoice_no,
      invoicedAt: r.invoiced_at,
      grandTotal: new Prisma.Decimal(r.grand_total),
      amountReceived: new Prisma.Decimal(r.amount_received),
      creditAmount: new Prisma.Decimal(r.credit_amount),
      deliveryRequired: r.delivery_required,
      status: r.status,
    };
  }

  /** One invoice with its lines, whatever its status. Null when the order has no invoice or does not exist. */
  async creditableInvoice(orderId: string): Promise<CreditableInvoice | null> {
    const rows = await this.query(`SELECT ${CREDITABLE_COLUMNS} FROM v_creditable_invoice_lines WHERE order_id = $1`, [orderId]);
    return this.toInvoices(rows)[0] ?? null;
  }

  /**
   * Stage 3: the invoice a credit note entered in Tally is set against (Agst Ref), by its number, for this customer in this book.
   * Null when the customer has no such invoice: an opening bill cannot take a brought-in note.
   */
  async creditableInvoiceByNo(companyId: string, customerId: string, invoiceNo: string): Promise<CreditableInvoice | null> {
    const rows = await this.query(`SELECT ${CREDITABLE_COLUMNS} FROM v_creditable_invoice_lines WHERE company_id = $1 AND customer_id = $2 AND invoice_no = $3`, [
      companyId,
      customerId,
      invoiceNo,
    ]);
    return this.toInvoices(rows)[0] ?? null;
  }

  /**
   * The invoices that can take a note, latest first, for the billing screen: one page of v_creditable_invoices (one row per
   * invoice, so no DISTINCT over lines), then the page's lines. A cursor continues on (invoiced_at desc, order_id desc) as ranges, each
   * one statement on (companyId, invoicedAt DESC NULLS LAST, id DESC) of order-sales: the same moment past the id, the moments past it,
   * then the undated ones. A page by number is a shallow one, and only the first counts, to COUNT_CAP (bounded-list.ts). The invoices
   * that can take no note are passed over (on the road, cancelled). The caller escapes the pattern's wildcards. `narrow`: one
   * customer's, on sales_orders_customer_invoices_idx, and those invoiced from one instant up to another.
   */
  async creditableInvoices(
    companyId: string,
    pattern: string | null,
    page: { page: number; skip: number; limit: number; cursor?: string },
    narrow: { customerId?: string; gte?: Date; lt?: Date } = {},
  ): Promise<{ total: number | null; capped?: boolean; invoices: CreditableInvoice[]; nextCursor: string | null }> {
    const base: unknown[] = [companyId];
    const bind = (value: unknown) => `$${base.push(value)}`;
    let filter = 'company_id = $1 AND creditable';
    if (pattern !== null) {
      const p = bind(pattern);
      filter += ` AND (invoice_no ILIKE ${p} OR order_no ILIKE ${p} OR customer_name ILIKE ${p})`;
    }
    if (narrow.customerId) filter += ` AND customer_id = ${bind(narrow.customerId)}`;
    if (narrow.gte) filter += ` AND invoiced_at >= ${bind(sqlInstant(narrow.gte))}::timestamptz`;
    if (narrow.lt) filter += ` AND invoiced_at < ${bind(sqlInstant(narrow.lt))}::timestamptz`;
    const order = `ORDER BY invoiced_at DESC NULLS LAST, order_id DESC`;
    const take = page.limit + 1;
    let total: number | null = null;
    let capped = false;
    let ids: { order_id: string; invoiced_at: Date | null }[];
    if (page.cursor !== undefined) {
      const position = decodeCursor(page.cursor, 'invoicedAt', 'desc');
      const at = position.value === null ? null : cursorInstant(position.value);
      if (position.value !== null && !at) throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
      const [p, q] = [`$${base.length + 1}`, `$${base.length + 2}`];
      const ranges: [string, unknown[]][] = at
        ? [
            [`invoiced_at = ${p}::timestamptz AND order_id < ${q}`, [sqlInstant(at), position.id]],
            [`invoiced_at < ${p}::timestamptz`, [sqlInstant(at)]],
            ...(narrow.gte || narrow.lt ? [] : ([['invoiced_at IS NULL', []]] as [string, unknown[]][])),
          ]
        : [[`invoiced_at IS NULL AND order_id < ${p}`, [position.id]]];
      ids = [];
      for (const [range, values] of ranges) {
        if (ids.length >= take) break;
        const params = [...base, ...values, take - ids.length];
        ids.push(...(await this.query(`SELECT order_id, invoiced_at FROM v_creditable_invoices WHERE ${filter} AND ${range} ${order} LIMIT $${params.length}`, params)));
      }
    } else {
      assertShallow(page);
      ids = await this.query(`SELECT order_id, invoiced_at FROM v_creditable_invoices WHERE ${filter} ${order} LIMIT $${base.length + 1} OFFSET $${base.length + 2}`, [...base, take, page.skip]);
      ({ total, capped } = await boundedTotal(page, ids.length, async (n) => {
        const [row] = await this.query(`SELECT COUNT(*)::int AS total FROM (SELECT 1 FROM v_creditable_invoices WHERE ${filter} ${order} LIMIT $${base.length + 1}) counted`, [...base, n]);
        return Number(row?.total ?? 0);
      }));
    }
    const slice = cursorPage(
      ids.map((r) => ({ id: r.order_id, at: (r.invoiced_at as Date | null) ?? null })),
      page.limit,
      'invoicedAt',
      'desc',
      (r) => r.at?.toISOString() ?? null,
    );
    if (slice.items.length === 0) return { total, capped, invoices: [], nextCursor: null };
    const rows = await this.query(`SELECT ${CREDITABLE_COLUMNS} FROM v_creditable_invoice_lines WHERE order_id = ANY($1::text[])`, [slice.items.map((r) => r.id)]);
    const byId = new Map(this.toInvoices(rows).map((i) => [i.orderId, i]));
    return { total, capped, invoices: slice.items.map((r) => byId.get(r.id)!).filter(Boolean), nextCursor: slice.nextCursor };
  }

  private toInvoices(rows: any[]): CreditableInvoice[] {
    const invoices = new Map<string, CreditableInvoice>();
    for (const r of rows) {
      let invoice = invoices.get(r.order_id);
      if (!invoice) {
        invoice = {
          orderId: r.order_id,
          orderNo: r.order_no,
          invoiceNo: r.invoice_no,
          invoicedAt: r.invoiced_at ?? null,
          companyId: r.company_id,
          customerId: r.customer_id,
          customerName: r.customer_name,
          status: r.status,
          creditable: r.creditable,
          placeOfSupply: r.place_of_supply,
          isInterState: r.is_inter_state,
          subtotal: new Prisma.Decimal(r.subtotal),
          discountAmount: new Prisma.Decimal(r.discount_amount),
          grandTotal: new Prisma.Decimal(r.grand_total),
          creditAmount: new Prisma.Decimal(r.credit_amount),
          lines: [],
        };
        invoices.set(r.order_id, invoice);
      }
      invoice.lines.push({
        lineId: r.line_id,
        itemId: r.item_id,
        sku: r.sku,
        itemName: r.item_name,
        uom: r.uom,
        hsnCode: r.hsn_code,
        godownId: r.godown_id,
        batchId: r.batch_id,
        qty: new Prisma.Decimal(r.qty),
        unitPrice: new Prisma.Decimal(r.unit_price),
        gstRate: new Prisma.Decimal(r.gst_rate),
        taxableAmount: new Prisma.Decimal(r.taxable_amount),
      });
    }
    return [...invoices.values()];
  }

  private async query(sql: string, params: unknown[]): Promise<any[]> {
    try {
      const { rows } = await this.pool.query(sql, params);
      return rows;
    } catch (err: any) {
      this.logger.error(`choice_order_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Order data is temporarily unavailable',
      });
    }
  }
}
