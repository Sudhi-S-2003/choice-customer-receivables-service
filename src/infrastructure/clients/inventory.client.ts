import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { callDownstream } from './downstream-http';

export interface ReturnReversalResult {
  creditNoteId: string;
  inspectionId: string;
  status: string;
  stockMoved: boolean;
}

/**
 * Commands sent to inventory-godown-service (AGENT.md §3.5: writes go through the owner). Sync on purpose (§3.8): a reversal
 * whose stock cannot come back must answer the supervisor with a 409 before any money moves.
 */
@Injectable()
export class InventoryClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    this.baseUrl = config.get<string>('INVENTORY_SERVICE_URL', 'http://localhost:4004');
    this.timeoutMs = Number(config.get<string>('DOWNSTREAM_TIMEOUT_MS', '2500'));
  }

  /** Idempotent on the credit note: a repeat after a timeout finds the return already reversed and moves nothing. */
  reverseReturn(
    token: string,
    companyId: string,
    creditNoteId: string,
    body: { cnNo: string | null; customerId: string; customerName: string; reason: string },
  ): Promise<ReturnReversalResult> {
    return callDownstream<ReturnReversalResult>({
      service: 'inventory-godown-service',
      baseUrl: this.baseUrl,
      path: `/inventory/returns/by-credit-note/${encodeURIComponent(creditNoteId)}/reverse`,
      method: 'POST',
      token,
      companyId,
      body,
      timeoutMs: this.timeoutMs,
    });
  }
}
