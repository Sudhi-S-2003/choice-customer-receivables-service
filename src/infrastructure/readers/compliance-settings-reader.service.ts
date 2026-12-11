import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// The pg-reader pattern first: dates as YYYY-MM-DD text, instants as Dates, whatever the process zone
import './pg-types';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';
import { SettingsSnapshotService } from '../settings/settings-snapshot.service';
import { ERROR_CODES } from '../../common/constants/business.constants';

export interface CreditRules {
  warnPct: number;
  overdueGraceDays: number;
}

export interface ReceivablesSettings extends CreditRules {
  /** The compliance settings version these came from (0.2.0 D2-47). */
  settingsVersion: number;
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
 * The supervisor's rules per company, from this service's snapshot of compliance's settings (0.2.0 D2-47, last known good:
 * SettingsSnapshotService), and compliance's credit note documents from its contract view as the read-only role (AGENT.md
 * §3.5). Call these before a transaction opens, never inside one.
 */
@Injectable()
export class ComplianceSettingsReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ComplianceSettingsReaderService.name);
  private readonly pool: Pool;

  constructor(
    config: ConfigService,
    private readonly snapshot: SettingsSnapshotService,
  ) {
    this.pool = new Pool({
      connectionString: config.get<string>('COMPLIANCE_READ_DATABASE_URL'),
      max: Number(config.get<string>('COMPLIANCE_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      // Short: every failure here costs a waiting user this long before the answer
      connectionTimeoutMillis: 1_000,
      // PostgreSQL stops the query at 2 s (the reader role's default; PgBouncer passes no startup setting). Settings
      // must answer sooner, so the client gives up at 1 s
      query_timeout: 1_000,
      application_name: 'customer-receivables-service',
    });
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Compliance read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /** The percentage from which a price move is big (rateAlertPct), for the price jobs' note: the snapshot, or 503. */
  async rateAlertPct(companyId: string): Promise<number> {
    return (await this.snapshot.current(companyId)).settings.rateAlertPct;
  }

  /**
   * The company's settings from this service's snapshot of compliance's (0.2.0 D2-47): last known good, confirmed within 12
   * hours, or 503 SETTINGS_UNAVAILABLE. Never compliance on the request, never a constant. settingsVersion is what a document
   * made with them records.
   */
  async getSettings(companyId: string): Promise<ReceivablesSettings> {
    const { version, settings: s } = await this.snapshot.current(companyId);
    return {
      settingsVersion: version,
      warnPct: s.creditWarnPct,
      overdueGraceDays: s.overdueGraceDays,
      changeFloat: new Prisma.Decimal(s.changeFloat),
      creditNoteLimit: new Prisma.Decimal(s.creditNoteLimit),
      pettyCashLimit: new Prisma.Decimal(s.pettyCashLimit),
      officeCashLedger: s.officeCashLedger,
      mdCashLedger: s.mdCashLedger,
      companyStateCode: s.companyStateCode,
    };
  }

  /** The credit warning and grace for showing a customer's standing: the same snapshot (no constant stands in, 0.2.0 D2-47). */
  async creditRulesForDisplay(companyId: string): Promise<CreditRules> {
    const { warnPct, overdueGraceDays } = await this.getSettings(companyId);
    return { warnPct, overdueGraceDays };
  }

  /**
   * The statutory documents of these notes, from v_credit_note_documents. Display only: a compliance outage shows the IRN as
   * pending and never stops a note, which is why this one fails soft.
   */
  /**
   * The company's seller block for a printed receipt, statement or voucher (0.2.0 D2-48), from compliance's v_company_master:
   * the name, address, GSTIN and FSSAI as the company master holds them now. A print needs it, so a failed read is 503.
   */
  async sellerOf(companyId: string): Promise<{ name: string; address: string | null; city: string | null; pincode: string | null; stateCode: string | null; gstin: string | null; pan: string | null; phone: string | null; email: string | null; fssai: string | null }> {
    try {
      const { rows } = await this.pool.query(
        `SELECT name, address, city, pincode, state_code, gstin, pan, phone, email, fssai FROM v_company_master WHERE company_id = $1 LIMIT 1`,
        [companyId],
      );
      const r = rows[0];
      if (r) return { name: r.name, address: r.address, city: r.city, pincode: r.pincode, stateCode: r.state_code, gstin: r.gstin, pan: r.pan, phone: r.phone, email: r.email, fssai: r.fssai };
    } catch (err: any) {
      this.logger.warn(`v_company_master read failed for ${companyId}: ${err?.code ?? err?.name}`);
    }
    throw new ServiceUnavailableException({ error: 'RENDER_UNAVAILABLE', message: "The company's details could not be read for the print; try again in a moment." });
  }

  async creditNoteDocuments(creditNoteIds: string[]): Promise<Map<string, CreditNoteDocument>> {
    if (creditNoteIds.length === 0) return new Map();
    try {
      return await this.readCreditNoteDocuments(creditNoteIds);
    } catch (err: any) {
      this.logger.warn(`v_credit_note_documents read failed: ${err.code ?? err.name}`);
      return new Map();
    }
  }

  /**
   * One note's e-Invoice document, for a decision that must not guess (0.2.0 piece 13a: a note is reversed only once its IRN is not
   * live). Null: compliance has no document for it. A failed read is 503, never an empty answer.
   */
  async creditNoteDocument(creditNoteId: string): Promise<CreditNoteDocument | null> {
    try {
      return (await this.readCreditNoteDocuments([creditNoteId])).get(creditNoteId) ?? null;
    } catch (err: any) {
      this.logger.warn(`v_credit_note_documents read failed: ${err.code ?? err.name}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: "The credit note's e-Invoice state cannot be read just now, so it cannot be reversed safely. Try again shortly.",
      });
    }
  }

  private async readCreditNoteDocuments(creditNoteIds: string[]): Promise<Map<string, CreditNoteDocument>> {
    const { rows } = await this.pool.query(
      `SELECT credit_note_id, document_id, status, irn, ack_no, ack_date, signed_qr, is_sandbox, last_error, reversal_flag
         FROM v_credit_note_documents WHERE credit_note_id = ANY($1::uuid[])`,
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
  }
}
