import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// The pg-reader pattern first: dates as YYYY-MM-DD text, instants as Dates, whatever the process zone
import './pg-types';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { CASH_RULES, COUNTER_RULES, CREDIT_RULES, RATE_ALERT_PCT, SELLER_STATE_CODE } from '../../common/constants/business.constants';

export interface CreditRules {
  warnPct: number;
  overdueGraceDays: number;
}

export interface ReceivablesSettings extends CreditRules {
  changeFloat: Prisma.Decimal;
  creditNoteLimit: Prisma.Decimal;
  pettyCashLimit: Prisma.Decimal;
  officeCashLedger: string;
  mdCashLedger: string;
  companyStateCode: string;
}

/** A credit note's statutory document in compliance. No row yet: compliance has not handled the note's event. */
export interface CreditNoteDocument {
  creditNoteId: string;
  documentId: string;
  status: string;
  irn: string | null;
  ackNo: string | null;
  ackDate: string | null;
  signedQr: string | null;
  isSandbox: boolean;
  lastError: string | null;
  reversalFlag: string | null;
}

/**
 * The supervisor's rules per company, from compliance's contract view v_system_settings as the read-only role
 * (AGENT.md §3.5). Read on every use, never cached: credit standing and the cash drawer are on the never-cache list
 * (AGENT.md §3.10). A compliance outage must not stop billing, so a failed read logs a warning and uses the env
 * constants. Call this before a transaction opens, never inside one.
 */
@Injectable()
export class ComplianceSettingsReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ComplianceSettingsReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('COMPLIANCE_READ_DATABASE_URL'),
      max: Number(config.get<string>('COMPLIANCE_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      // Short: every failure here costs a waiting user this long before the fallback applies
      connectionTimeoutMillis: 1_000,
      // PostgreSQL stops the query at 2 s (the reader role's default; PgBouncer passes no startup setting). Settings
      // must answer sooner, so the client gives up at 1 s and falls back as before
      query_timeout: 1_000,
      application_name: 'customer-receivables-service',
    });
    this.pool.on('error', (err) => this.logger.error(`Compliance read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /** The percentage from which a price move is big (rateAlertPct), for the price jobs' note. A failed read uses the constant. */
  async rateAlertPct(companyId: string): Promise<number> {
    try {
      const { rows } = await this.pool.query(`SELECT rate_alert_pct FROM v_system_settings WHERE company_id = $1`, [companyId]);
      if (rows[0]) return Number(rows[0].rate_alert_pct);
    } catch (err: any) {
      this.logger.warn(`v_system_settings read failed for ${companyId}: using RATE_ALERT_PCT (${err.message})`);
    }
    return RATE_ALERT_PCT;
  }

  async getSettings(companyId: string): Promise<ReceivablesSettings> {
    try {
      const { rows } = await this.pool.query(
        `SELECT credit_warn_pct, overdue_grace_days, change_float, credit_note_limit, petty_cash_limit, office_cash_ledger, md_cash_ledger, company_state_code FROM v_system_settings WHERE company_id = $1`,
        [companyId],
      );
      const row = rows[0];
      if (row) {
        // pg returns NUMERIC as string; keep exact decimals for money
        return {
          warnPct: Number(row.credit_warn_pct),
          overdueGraceDays: Number(row.overdue_grace_days),
          changeFloat: new Prisma.Decimal(row.change_float),
          creditNoteLimit: new Prisma.Decimal(row.credit_note_limit),
          pettyCashLimit: new Prisma.Decimal(row.petty_cash_limit),
          officeCashLedger: row.office_cash_ledger,
          mdCashLedger: row.md_cash_ledger,
          companyStateCode: row.company_state_code,
        };
      }
      this.logger.warn(`v_system_settings has no row for ${companyId}: using the env constants`);
    } catch (err: any) {
      this.logger.warn(`v_system_settings read failed for ${companyId}: using the env constants (${err.message})`);
    }
    return {
      warnPct: CREDIT_RULES.WARN_PCT,
      overdueGraceDays: CREDIT_RULES.OVERDUE_GRACE_DAYS,
      changeFloat: new Prisma.Decimal(COUNTER_RULES.CHANGE_FLOAT),
      creditNoteLimit: new Prisma.Decimal(CASH_RULES.CREDIT_NOTE_LIMIT),
      pettyCashLimit: new Prisma.Decimal(CASH_RULES.PETTY_CASH_LIMIT),
      officeCashLedger: CASH_RULES.OFFICE_CASH_LEDGER,
      mdCashLedger: CASH_RULES.MD_CASH_LEDGER,
      companyStateCode: SELLER_STATE_CODE,
    };
  }

  /**
   * The statutory documents of these notes, from v_credit_note_documents. Display only: a compliance outage shows the IRN as
   * pending and never stops a note, which is why this one fails soft.
   */
  async creditNoteDocuments(creditNoteIds: string[]): Promise<Map<string, CreditNoteDocument>> {
    if (creditNoteIds.length === 0) return new Map();
    try {
      const { rows } = await this.pool.query(
        `SELECT credit_note_id, document_id, status, irn, ack_no, ack_date, signed_qr, is_sandbox, last_error, reversal_flag
           FROM v_credit_note_documents WHERE credit_note_id = ANY($1::text[])`,
        [creditNoteIds],
      );
      return new Map(
        rows.map((r) => [
          r.credit_note_id,
          {
            creditNoteId: r.credit_note_id,
            documentId: r.document_id,
            status: r.status,
            irn: r.irn,
            ackNo: r.ack_no,
            ackDate: r.ack_date ? (r.ack_date as Date).toISOString() : null,
            signedQr: r.signed_qr,
            isSandbox: r.is_sandbox,
            lastError: r.last_error,
            reversalFlag: r.reversal_flag,
          },
        ]),
      );
    } catch (err: any) {
      this.logger.warn(`v_credit_note_documents read failed: ${err.code ?? err.name}`);
      return new Map();
    }
  }
}
