import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';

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
      statement_timeout: 2_000,
      application_name: 'customer-receivables-service',
    });
    this.pool.on('error', (err) => this.logger.error(`Order read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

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

  /** Every invoice of one customer, for the running ledger. */
  async customerInvoices(companyId: string, customerId: string): Promise<CustomerInvoice[]> {
    const rows = await this.query(
      `SELECT order_id, order_no, invoice_no, invoiced_at, grand_total, amount_received, credit_amount, delivery_required, status
         FROM v_customer_invoices WHERE company_id = $1 AND customer_id = $2`,
      [companyId, customerId],
    );
    return rows.map((r) => ({
      orderId: r.order_id,
      orderNo: r.order_no,
      invoiceNo: r.invoice_no,
      invoicedAt: this.asUtc(r.invoiced_at),
      grandTotal: new Prisma.Decimal(r.grand_total),
      amountReceived: new Prisma.Decimal(r.amount_received),
      creditAmount: new Prisma.Decimal(r.credit_amount),
      deliveryRequired: r.delivery_required,
      status: r.status,
    }));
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

  // timestamp(3) without time zone holds UTC; pg parses it in local time, so re-read it as UTC
  private asUtc(value: Date | string): Date {
    if (typeof value === 'string') return new Date(`${value.replace(' ', 'T')}Z`);
    return new Date(
      Date.UTC(value.getFullYear(), value.getMonth(), value.getDate(), value.getHours(), value.getMinutes(), value.getSeconds(), value.getMilliseconds()),
    );
  }
}
