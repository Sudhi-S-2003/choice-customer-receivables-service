import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates whatever the process zone
import './pg-types';

/**
 * A document's state in Tally, as tally-sync's jobs have it (0.2.0 piece 13a, contract 1a):
 *  - NOT_SENT: no job, or every job withdrawn or resolved without reaching Tally. The owner applies a change at once.
 *  - WAITING: queued, held or with a person, never sent. The owner records the request.
 *  - IN_TALLY: sent, sending, confirmed or its outcome unknown: it may be in Tally. The owner records the request.
 *  - UNKNOWN: tally-sync could not be read (or TALLY_READ_DATABASE_URL is not set). Treated as WAITING: the request is recorded,
 *    which is safe, as tally-sync withdraws or cancels and announces the outcome.
 */
export type TallyDocumentState = 'NOT_SENT' | 'WAITING' | 'IN_TALLY' | 'UNKNOWN';

const SOURCE = 'choice_tally_db';
// tally-sync's reader role carries a 2 s statement limit of its own; the client waits a little past it
const STATEMENT_MS = 2_000;

/**
 * tally-sync-service's v_tally_document_states (choice_tally_db, reader choice_tally_reader), read ONE document at a time by its
 * ERP reference `choice-erp:<company>:<KIND>:<docId>` (D2-38, tally-sync's job ref since 0.2.0 step 3; KIND is its job kind: SALES,
 * CREDIT_NOTE, RECEIPT, ...). The same file in every owner that has
 * it (contract 1a, piece 13a). Never throws: a read that fails is UNKNOWN (stateOf) or null (cancelSent), with a warning. The
 * deployment wiring of TALLY_READ_DATABASE_URL (its sealed secret) is piece 14.
 */
@Injectable()
export class TallyStateReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(TallyStateReaderService.name);
  private readonly pool: Pool | null;

  constructor(config: ConfigService) {
    const url = config.get<string>('TALLY_READ_DATABASE_URL');
    if (!url) {
      this.pool = null;
      this.logger.warn('TALLY_READ_DATABASE_URL is not set: every document reads as UNKNOWN (a change waits for Tally)');
      return;
    }
    this.pool = new Pool({
      connectionString: url,
      max: Number(config.get<string>('TALLY_READ_POOL_MAX', '2')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      query_timeout: STATEMENT_MS + 1_000,
      application_name: 'tally-state-reader',
    });
    this.pool.on('error', (err) => this.logger.error(`Read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool?.end();
  }

  /** The document's state in Tally. No row: no job, NOT_SENT. */
  async stateOf(companyId: string, kind: string, docId: string): Promise<TallyDocumentState> {
    const row = await this.read(companyId, kind, docId);
    if (row === undefined) return 'UNKNOWN';
    if (row === null) return 'NOT_SENT';
    if (row.in_tally) return 'IN_TALLY';
    if (row.waiting) return 'WAITING';
    return 'NOT_SENT';
  }

  /** Whether a CANCEL of the document is sending, sent or confirmed (F-c: a request can no longer be withdrawn). Null: could not read. */
  async cancelSent(companyId: string, kind: string, docId: string): Promise<boolean | null> {
    const row = await this.read(companyId, kind, docId);
    if (row === undefined) return null;
    return !!row?.cancel_sent;
  }

  /** The row, null when there is none, undefined when it could not be read. */
  private async read(companyId: string, kind: string, docId: string): Promise<{ in_tally: boolean; waiting: boolean; cancel_sent: boolean } | null | undefined> {
    if (!this.pool) return undefined;
    try {
      const { rows } = await this.pool.query<{ in_tally: boolean; waiting: boolean; cancel_sent: boolean }>(
        'SELECT in_tally, waiting, cancel_sent FROM v_tally_document_states WHERE company_id = $1 AND ref = $2',
        [companyId, `choice-erp:${companyId}:${kind}:${docId}`],
      );
      return rows[0] ?? null;
    } catch (err: any) {
      this.logger.warn(`${SOURCE} read failed for ${kind}:${docId}: ${err?.code ?? err?.message ?? err}`);
      return undefined;
    }
  }
}
