import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { ERROR_CODES, TALLY_OUTCOME_EVENTS, TallyRequestKind } from '../constants/business.constants';
import { TallyDocumentState, TallyStateReaderService } from '../../infrastructure/readers/tally-state-reader.service';

/**
 * 0.2.0 piece 13a (D2-49 amended; choice-doc plans/0.2.0/TALLY-NUMBERS-AND-IDS.md section 6c): a cancel or alter of a document that
 * may be in Tally is first requested, and applied only on tally-sync's confirmed outcome. The pieces every owner route here shares:
 * the Tally state read, the request columns written and shown, the refusals, and the outcome event's shape.
 */

/** The request columns of receipts, md_cash_vouchers, contra_vouchers, petty_vouchers and credit_notes. */
export interface TallyRequestColumns {
  tallyRequest: string | null;
  tallyRequestedAt: Date | null;
  tallyRequestedBy: string | null;
  tallyRequestReason: string | null;
  tallyRefusal: string | null;
  tallyRefusedAt: Date | null;
  tallyCancelFinal: boolean;
  tallyOutcomeEventId: string | null;
}

/** The request state as list and detail responses return it, flat. */
export function tallyRequestView(row: TallyRequestColumns) {
  return {
    tallyRequest: row.tallyRequest,
    tallyRequestedAt: row.tallyRequestedAt?.toISOString() ?? null,
    tallyRequestedBy: row.tallyRequestedBy,
    tallyRequestReason: row.tallyRequestReason,
    tallyRefusal: row.tallyRefusal,
    tallyRefusedAt: row.tallyRefusedAt?.toISOString() ?? null,
    tallyCancelFinal: row.tallyCancelFinal,
  };
}

/** What recording a request writes: who, when and why; the last refusal is cleared. */
export function requestData(kind: TallyRequestKind, userId: string, reason: string | null, at = new Date()) {
  return { tallyRequest: kind, tallyRequestedAt: at, tallyRequestedBy: userId, tallyRequestReason: reason, tallyRefusal: null, tallyRefusedAt: null };
}

/**
 * The document's Tally state (contract 1a). No reader (a test that builds the services by hand): NOT_SENT, as before this piece. A
 * document brought in from Tally is in Tally whatever tally-sync's jobs say: tally-sync links it as already synced, and an empty
 * answer must never let the ERP drop it on its own.
 */
export async function tallyStateOf(
  reader: TallyStateReaderService | undefined,
  companyId: string,
  kind: string,
  docId: string,
  broughtIn: boolean,
): Promise<TallyDocumentState> {
  const state = reader ? await reader.stateOf(companyId, kind, docId) : 'NOT_SENT';
  return state === 'NOT_SENT' && broughtIn ? 'IN_TALLY' : state;
}

/** Whether the change applies at once (never reached Tally) or waits for Tally as a request (WAITING, IN_TALLY, UNKNOWN). */
export const appliesAtOnce = (state: TallyDocumentState) => state === 'NOT_SENT';

/**
 * A withdraw is allowed only while the cancel has not been handed to Tally: 409 TALLY_REQUEST_SENT when it has (F-c), 503 when
 * tally-sync cannot be read (a withdraw never guesses). No reader (a test built by hand): nothing was sent.
 */
export async function assertWithdrawable(reader: TallyStateReaderService | undefined, companyId: string, kind: string, docId: string, what: string) {
  const sent = reader ? await reader.cancelSent(companyId, kind, docId) : false;
  if (sent === null) {
    throw new ServiceUnavailableException({
      error: ERROR_CODES.TALLY_STATE_UNAVAILABLE,
      message: `Tally's state of ${what} cannot be read just now, so the request cannot be withdrawn safely. Try again shortly.`,
    });
  }
  if (sent) {
    throw new ConflictException({ error: ERROR_CODES.TALLY_REQUEST_SENT, message: `The cancel of ${what} was already handed to Tally: it can no longer be withdrawn.` });
  }
}

export const cancelFinal = (what: string) =>
  new ConflictException({ error: ERROR_CODES.CANCEL_FINAL, message: `${what} was cancelled, or its cancel was sent to Tally: it cannot be changed again.` });

export const requestOpen = (what: string, kind: string | null) =>
  new ConflictException({
    error: ERROR_CODES.TALLY_REQUEST_OPEN,
    message: `${what} already has a ${kind === 'ALTER' ? 'change' : 'cancel'} waiting for Tally. Wait for Tally's answer, or withdraw that request first.`,
  });

export const noRequest = (what: string) => new ConflictException({ error: ERROR_CODES.NO_TALLY_REQUEST, message: `${what} has no request waiting for Tally.` });

/** tally-sync-service's outcome of a Cancel or Alter job (tally-sync-events, contract 1b). */
export interface TallyOutcomeEvent {
  eventId: string;
  eventType: string;
  companyId: string;
  kind: string;
  docId: string;
  docNo?: string | null;
  action: string;
  jobId?: string;
  remoteId?: string | null;
  withdrawn?: boolean;
  cancelSent?: boolean;
  code?: string;
  reason?: string;
  at?: string;
}

export const isCancelled = (e: TallyOutcomeEvent) => e.eventType === TALLY_OUTCOME_EVENTS.VOUCHER_CANCELLED;
export const isAltered = (e: TallyOutcomeEvent) => e.eventType === TALLY_OUTCOME_EVENTS.VOUCHER_ALTERED;
export const isRefused = (e: TallyOutcomeEvent) => e.eventType === TALLY_OUTCOME_EVENTS.VOUCHER_REFUSED;

/** The words of a refusal as the document shows them. */
export const refusalText = (e: TallyOutcomeEvent) => (e.reason?.trim() || e.code || 'Tally refused the change').slice(0, 500);

/** The audit line's author for what Tally decided: tally-sync, not a person. */
export const TALLY_ACTOR = { id: 'tally-sync-service', roleCode: 'SYSTEM' } as const;

/** The outcome event is applied once: a compare-and-set on the document's last applied event. */
export const notYetApplied = (eventId: string) => ({ OR: [{ tallyOutcomeEventId: null }, { tallyOutcomeEventId: { not: eventId } }] });
