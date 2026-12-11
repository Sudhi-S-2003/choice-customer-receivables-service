import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates whatever the process zone
import './pg-types';

/**
 * Who numbers a series in Tally (0.2.0 step 4-1, TALLY-NUMBERS-AND-IDS section 5, D2-3 "a number is never made by the ERP"):
 *  - TALLY: the series' Tally voucher type numbers its vouchers itself (Automatic, Automatic (Manual Override), Multi-user Auto).
 *  - ERP: the type is Manual or None numbering, so the ERP gives the number and Tally keeps it.
 *  - UNKNOWN: the type was not read yet, has no mapping, or tally-sync could not be read (or TALLY_READ_DATABASE_URL is not set).
 * Only ERP lets an owner mint: TALLY and UNKNOWN leave the document unnumbered until voucher.numbered (the safe side, D2-51).
 */
export type NumberedBy = 'TALLY' | 'ERP' | 'UNKNOWN';

/** One row of v_tally_numbering: a company's series as tally-sync last read its voucher type. */
export interface TallyNumberingRow {
  seriesKey: string;
  voucherType: string | null;
  numberedBy: NumberedBy;
  // The last number Tally gave on this series, and its voucher date (YYYY-MM-DD); null before the first
  lastNumber: string | null;
  lastNumberDate: string | null;
}

const SOURCE = 'choice_tally_db';
// tally-sync's reader role carries a 2 s statement limit of its own; the client waits a little past it
const STATEMENT_MS = 2_000;
// One row per series key of a company: about sixteen today
const ROWS_MAX = 100;
const NUMBERED_BY = new Set<NumberedBy>(['TALLY', 'ERP', 'UNKNOWN']);

interface ViewRow {
  series_key: string;
  voucher_type: string | null;
  numbered_by: string | null;
  last_number: string | null;
  last_number_date: string | null;
}

const toRow = (r: ViewRow): TallyNumberingRow => ({
  seriesKey: r.series_key,
  voucherType: r.voucher_type ?? null,
  numberedBy: NUMBERED_BY.has(r.numbered_by as NumberedBy) ? (r.numbered_by as NumberedBy) : 'UNKNOWN',
  lastNumber: r.last_number ?? null,
  lastNumberDate: r.last_number_date ?? null,
});

/**
 * tally-sync-service's v_tally_numbering (choice_tally_db, reader choice_tally_reader, through TALLY_READ_DATABASE_URL as
 * tally-state-reader.service.ts): one row per company and series key (CW, CR, CLU, FW, FR, FLU, CN, RCT, PAY, CMD, PCV, PB, CTR,
 * ADJ, WO). Read by company_id (the company codes CTL and FS) and series_key. Never throws: a read that fails, no URL or no row is
 * UNKNOWN, with a warning. Never cached: a change of numbering in Tally takes effect on the next document.
 */
@Injectable()
export class TallyNumberingReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(TallyNumberingReaderService.name);
  private readonly pool: Pool | null;

  constructor(config: ConfigService) {
    const url = config.get<string>('TALLY_READ_DATABASE_URL');
    if (!url) {
      this.pool = null;
      this.logger.warn('TALLY_READ_DATABASE_URL is not set: every series reads as UNKNOWN (documents wait for their number from Tally)');
      return;
    }
    this.pool = new Pool({
      connectionString: url,
      max: Number(config.get<string>('TALLY_READ_POOL_MAX', '2')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      query_timeout: STATEMENT_MS + 1_000,
      application_name: 'tally-numbering-reader',
    });
    this.pool.on('error', (err) => this.logger.error(`Read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool?.end();
  }

  /** Who numbers this series of this company. UNKNOWN when it cannot be told. */
  async numberedBy(companyId: string, seriesKey: string): Promise<NumberedBy> {
    if (!this.pool) return 'UNKNOWN';
    try {
      const { rows } = await this.pool.query<ViewRow>(
        'SELECT series_key, voucher_type, numbered_by, last_number, last_number_date FROM v_tally_numbering WHERE company_id = $1 AND series_key = $2 LIMIT 1',
        [companyId, seriesKey],
      );
      return rows[0] ? toRow(rows[0]).numberedBy : 'UNKNOWN';
    } catch (err: any) {
      this.logger.warn(`${SOURCE} numbering read failed for ${companyId}:${seriesKey}: ${err?.code ?? err?.message ?? err}`);
      return 'UNKNOWN';
    }
  }

  /** Every series of a company as tally-sync has it, by series key. Empty when it cannot be read: each series is then UNKNOWN. */
  async forCompany(companyId: string): Promise<Map<string, TallyNumberingRow>> {
    if (!this.pool) return new Map();
    try {
      const { rows } = await this.pool.query<ViewRow>(
        `SELECT series_key, voucher_type, numbered_by, last_number, last_number_date FROM v_tally_numbering WHERE company_id = $1 ORDER BY series_key LIMIT ${ROWS_MAX}`,
        [companyId],
      );
      return new Map(rows.map((r) => [r.series_key, toRow(r)]));
    } catch (err: any) {
      this.logger.warn(`${SOURCE} numbering read failed for ${companyId}: ${err?.code ?? err?.message ?? err}`);
      return new Map();
    }
  }
}
