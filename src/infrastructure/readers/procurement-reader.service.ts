import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { businessDayRange } from '../../common/utils/date.util';

export interface CounterSupplierPayment {
  paymentId: string;
  voucherNo: string;
  supplierName: string;
  amount: Prisma.Decimal;
}

/**
 * Direct read-only access to choice_procurement_db (AGENT.md 3.5): v_supplier_counter_payments, as the read-only role.
 * They lower the day's expected cash, so a failed read is a 503: the counter must not reconcile against a wrong figure.
 */
@Injectable()
export class ProcurementReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ProcurementReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('PROCUREMENT_READ_DATABASE_URL'),
      max: Number(config.get<string>('PROCUREMENT_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'customer-receivables-service',
    });
    this.pool.on('error', (err) => this.logger.error(`Procurement read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /** The cash this company paid to suppliers from the counter on one business day. */
  async counterPayments(companyId: string, date: string): Promise<CounterSupplierPayment[]> {
    // The IST business day as a UTC created_at range, so procurement's partial index on ("createdAt") WHERE "fromCounter"
    // serves it (a filter on the computed business_date cannot use an index). created_at is timestamp(3) holding UTC.
    const { start, end } = businessDayRange(date);
    try {
      const { rows } = await this.pool.query(
        `SELECT payment_id, voucher_no, supplier_name, amount
           FROM v_supplier_counter_payments
          WHERE company_id = $1 AND created_at >= $2::timestamp AND created_at < $3::timestamp
          ORDER BY created_at, payment_id`,
        [companyId, start.toISOString(), end.toISOString()],
      );
      return rows.map((r) => ({ paymentId: r.payment_id, voucherNo: r.voucher_no, supplierName: r.supplier_name, amount: new Prisma.Decimal(r.amount) }));
    } catch (err: any) {
      this.logger.error(`choice_procurement_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Supplier payments are temporarily unavailable',
      });
    }
  }
}
