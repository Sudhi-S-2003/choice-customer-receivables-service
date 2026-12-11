import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates whatever the process zone
import './pg-types';

/** Tally's number of one document, as tally-sync's voucher.numbered announced it, and that voucher's date (YYYY-MM-DD). */
export interface TallyNumber {
  number: string;
  voucherDate: string | null;
}

const SOURCE = 'choice_tally_db';
// tally-sync's reader role carries a 2 s statement limit of its own; the client waits a little past it
const STATEMENT_MS = 2_000;
// A page of documents per read: a job's chunk (JOB_CHUNK_SIZE)
export const TALLY_NUMBERS_PAGE = 100;

interface ViewRow {
  doc_id: string;
  tally_number: string | null;
  voucher_date: string | null;
}

/**
 * tally-sync-service's v_tally_document_states, its tally_number and voucher_date columns (0.2.0 step 5-3; choice_tally_db, reader
 * choice_tally_reader, through TALLY_READ_DATABASE_URL), for the copies an owner keeps of another service's Tally number when the
 * copy is made after that number's voucher.numbered went by: one document when the copy is made, a page of them (at most 100) for the
 * catch-up sweep. By its ERP reference `choice-erp:<company>:<KIND>:<docId>` (D2-38; KIND tally-sync's job kind: SALES, CREDIT_NOTE,
 * PURCHASE, ...), on tally-sync's tally_jobs_companyId_mode_ref_seq_idx. The same file in every owner that has it (customer-receivables,
 * inventory-godown). A pool of one connection, closed when idle: it is read rarely (a copy made before its number came, a sweep each
 * hour).
 */
@Injectable()
export class TallyNumberReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(TallyNumberReaderService.name);
  private readonly pool: Pool | null;

  constructor(config: ConfigService) {
    const url = config.get<string>('TALLY_READ_DATABASE_URL');
    if (!url) {
      this.pool = null;
      this.logger.warn('TALLY_READ_DATABASE_URL is not set: a copy made before its Tally number came waits for voucher.numbered alone');
      return;
    }
    this.pool = new Pool({
      connectionString: url,
      max: 1,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 3_000,
      query_timeout: STATEMENT_MS + 1_000,
      application_name: 'tally-number-reader',
    });
    this.pool.on('error', (err) => this.logger.error(`Read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool?.end();
  }

  /** Tally's number of one document; null when Tally has not numbered it, when it has no job, or when tally-sync cannot be read. Never throws. */
  async numberOf(companyId: string, kind: string, docId: string): Promise<string | null> {
    try {
      return (await this.numbersOf(companyId, kind, [docId])).get(docId)?.number ?? null;
    } catch (err: any) {
      this.logger.warn(`${SOURCE} number read failed for ${kind}:${docId}: ${err?.message ?? err}`);
      return null;
    }
  }

  /**
   * Tally's numbers of up to 100 documents of one company and kind, by document id: only the numbered ones are in the map. Empty when
   * TALLY_READ_DATABASE_URL is not set. A read that fails throws a 503-like error (code DOWNSTREAM_UNAVAILABLE), which a job step
   * counts as an owner down (isTransientJobError): the chunk is tried again, not skipped.
   */
  async numbersOf(companyId: string, kind: string, docIds: string[]): Promise<Map<string, TallyNumber>> {
    const ids = [...new Set(docIds)];
    if (!this.pool || ids.length === 0) return new Map();
    if (ids.length > TALLY_NUMBERS_PAGE) throw new Error(`At most ${TALLY_NUMBERS_PAGE} documents a read, not ${ids.length}`);
    try {
      const { rows } = await this.pool.query<ViewRow>(
        'SELECT doc_id, tally_number, voucher_date FROM v_tally_document_states WHERE company_id = $1 AND ref = ANY($2::text[])',
        [companyId, ids.map((id) => `choice-erp:${companyId}:${kind}:${id}`)],
      );
      const out = new Map<string, TallyNumber>();
      for (const r of rows) if (r.tally_number) out.set(r.doc_id, { number: r.tally_number, voucherDate: r.voucher_date ?? null });
      return out;
    } catch (err: any) {
      throw Object.assign(new Error(`${SOURCE}: Tally's numbers of ${ids.length} ${kind} document(s) could not be read (${err?.code ?? err?.message ?? err})`), {
        code: 'DOWNSTREAM_UNAVAILABLE',
      });
    }
  }
}
