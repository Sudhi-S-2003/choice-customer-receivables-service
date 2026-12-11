import { ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { COMPANIES, CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, TALLY_KINDS, TALLY_SALES_KIND } from '../../common/constants/business.constants';
import { TALLY_ACTOR } from '../../common/utils/tally-request.util';
import { isUuid } from '../../common/utils/uuidv7.util';
import { creditNoteText } from '../../common/utils/voucher-number.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';

type Tx = Prisma.TransactionClient;

/** tally-sync's voucher.numbered (contract 7.3): only what this service reads. */
export interface TallyNumberedEvent {
  eventId: string;
  companyId: string;
  // RECEIPT, CREDIT_NOTE, CASH_TO_MD, CONTRA, PETTY_CASH: docId is this service's document; CN_REFUND: docId is the credit note whose
  // cash refund Tally numbered; SALES: docId is the order, whose invoice number this service keeps copies of. Others are not ours
  kind: string;
  docId: string;
  // Tally's VOUCHERNUMBER as read back
  number: string;
  // The ERP's number when the ERP gave one (a Manual or None type), else null
  docNo?: string | null;
  erpRef?: string;
  voucherType?: string;
  date?: string;
  masterId?: string;
  alterId?: string;
  guid?: string;
  jobId?: string;
  at?: string;
  // The number its voucher had before it was deleted in Tally and sent again
  previousNumber?: string;
  // The documents that had this number, their vouchers deleted in Tally since
  removedDocIds?: string[];
}

/** Where a number goes: still empty, or the one of a voucher deleted in Tally and sent again. */
const emptyOr = (column: string, previous?: string) => (previous ? { OR: [{ [column]: null }, { [column]: previous }] } : { [column]: null });

/**
 * What one voucher.numbered did:
 *  - APPLIED: the document took Tally's number (and its copies here); of a sale, at least one copy of its invoice number was filled.
 *  - MISMATCH: the document already had another number: ours is kept, a TALLY_NUMBER_MISMATCH audit line is written once (a refund
 *    keeps the first number it was given, with no line).
 *  - REPEAT: this event (or this number) was applied already: nothing changes.
 *  - IGNORED: not a document of our books or a kind we keep, no number; a sale with no bill here and no note naming it.
 */
export type NumberedOutcome = 'APPLIED' | 'MISMATCH' | 'REPEAT' | 'IGNORED';

type OwnKind = typeof TALLY_KINDS.RECEIPT | typeof TALLY_KINDS.CREDIT_NOTE | typeof TALLY_KINDS.CASH_TO_MD | typeof TALLY_KINDS.CONTRA | typeof TALLY_KINDS.PETTY_CASH;

/** The table a numbered kind lives in, as Prisma names it, its number column, and how its trail names it. */
const OWN: Record<OwnKind, { table: 'receipt' | 'creditNote' | 'mdCashVoucher' | 'contraVoucher' | 'pettyVoucher'; column: 'receiptNo' | 'cnNo' | 'voucherNo'; label: string; ref: string }> = {
  [TALLY_KINDS.RECEIPT]: { table: 'receipt', column: 'receiptNo', label: 'receipt', ref: 'receiptId' },
  [TALLY_KINDS.CREDIT_NOTE]: { table: 'creditNote', column: 'cnNo', label: 'credit note', ref: 'creditNoteId' },
  [TALLY_KINDS.CASH_TO_MD]: { table: 'mdCashVoucher', column: 'voucherNo', label: 'cash to the MD voucher', ref: 'voucherId' },
  [TALLY_KINDS.CONTRA]: { table: 'contraVoucher', column: 'voucherNo', label: 'Contra voucher', ref: 'voucherId' },
  [TALLY_KINDS.PETTY_CASH]: { table: 'pettyVoucher', column: 'voucherNo', label: 'petty cash voucher', ref: 'voucherId' },
};
const isOwn = (kind: string): kind is OwnKind => Object.prototype.hasOwnProperty.call(OWN, kind);

/** The five tables share these columns: their number, tallyNumberedEventId and tallyNumberedAt (the init migration). */
interface NumberedTable {
  findFirst(args: { where: Record<string, unknown>; select: Record<string, boolean> }): Promise<Record<string, any> | null>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

/** The numbered document as this service reads it, whichever kind. */
interface NumberedDoc {
  id: string;
  companyId: string;
  // A receipt's and a credit note's customer; null on an office cash voucher
  customerId: string | null;
  number: string | null;
  tallyNumberedEventId: string | null;
}

/**
 * Takes Tally's number (0.2.0 step 4-3, TALLY-NUMBERS-AND-IDS section 4 step 6) of a receipt (RECEIPT, receipts."receiptNo"), a credit
 * note (CREDIT_NOTE, credit_notes."cnNo"), a cash to the MD voucher (CASH_TO_MD), a Contra (CONTRA) or a petty cash voucher
 * (PETTY_CASH) (their "voucherNo"): this service saved it unnumbered (its series numbered by Tally, or not known); tally-sync sent it
 * without VOUCHERNUMBER, read Tally's number back and announced it on tally-sync-events. Idempotent by the event id
 * (tallyNumberedEventId) and by a compare-and-set on the number still being empty, so any number of deliveries and copies change the
 * document once and write one audit line.
 *
 * In one transaction: the number on the document, the event id and when; its copy on the office cash book's lines (office_cash_entries
 * .ref, by voucherId, or by creditNoteId for a note's cash refund and its reversal), filled where still empty; and an audit line.
 *
 * The credit note's number of record is credit_notes."cnNo" here (receivables owns the note; tally-sync reads it from v_tally_credit_notes,
 * and v_tally_refunds.cn_no names the refund's Agst Ref). compliance-einvoice-service's CRN document takes the same number from the same
 * event on its own (step 4-1), as inventory's return inspection does its cnNo copy: no event is published for any of these kinds.
 *
 * Also, with no document of its own:
 *  - CN_REFUND: Tally's number of a note's cash refund Payment (credit_notes."refundTallyNo", v_tally_refunds' tally_number), set where
 *    still empty, idempotent by refundNumberedEventId; another number later keeps the first.
 *  - SALES: copies of the sale's invoice number (TallyNumbersService.fillSaleCopies), compare-and-set where empty, no event id.
 * voucher.standing marks a document whose voucher a person deleted or cancelled in Tally (applyStanding). Tally may give the number of a
 * deleted voucher again: voucher.numbered then names the documents that had it (removedDocIds), marked before this one takes it.
 * A document not found is a 503 (the consumer waits it out, then parks it); a number another document of the book carries is a 409
 * TALLY_NUMBER_CLASH (parked at once, for a person).
 */
@Injectable()
export class TallyNumbersService {
  private readonly logger = new Logger(TallyNumbersService.name);

  constructor(private readonly prisma: PrismaService) {}

  async applyNumbered(event: TallyNumberedEvent): Promise<NumberedOutcome> {
    const number = typeof event.number === 'string' ? event.number.trim() : '';
    const ours = isOwn(event.kind) || event.kind === TALLY_KINDS.CN_REFUND || event.kind === TALLY_SALES_KIND;
    if (!COMPANIES.includes(event.companyId) || !ours) return 'IGNORED';
    if (!event.eventId || !isUuid(event.docId) || !number) return 'IGNORED';
    try {
      return await this.prisma.$transaction((tx) => {
        if (event.kind === TALLY_SALES_KIND) return this.fillSaleCopies(tx, event.companyId, event.docId, number, event.previousNumber);
        if (event.kind === TALLY_KINDS.CN_REFUND) return this.recordRefund(tx, event, number);
        return this.record(tx, event, event.kind as OwnKind, number);
      });
    } catch (err: any) {
      // Another document of this book already carries Tally's number: never two documents with one number. A person's (parked)
      // The key is per book, number and financial year (0.2.0 step 5-2): the same number in another year is no clash
      if (err?.code === 'P2002') {
        throw new ConflictException({
          error: ERROR_CODES.TALLY_NUMBER_CLASH,
          message: `Tally numbered ${event.kind} ${event.docId} as ${number}, which another document of ${event.companyId} already carries`,
          details: { kind: event.kind, docId: event.docId, number, eventId: event.eventId },
        });
      }
      throw err;
    }
  }

  /** A person deleted or cancelled the document's voucher in Tally, or it is there again. */
  async applyStanding({ companyId, kind, docId, standing }: { companyId: string; kind: string; docId: string; standing: string }): Promise<void> {
    if (!COMPANIES.includes(companyId) || !isOwn(kind) || !isUuid(docId) || !['IN_TALLY', 'CANCELLED', 'REMOVED'].includes(standing)) return;
    const table = this.prisma[OWN[kind].table] as unknown as NumberedTable;
    await table.updateMany({ where: { id: docId, companyId }, data: { tallyGone: standing === 'IN_TALLY' ? null : standing } });
  }

  private async record(tx: Tx, event: TallyNumberedEvent, kind: OwnKind, number: string): Promise<NumberedOutcome> {
    const own = OWN[kind];
    const table = tx[own.table] as unknown as NumberedTable;
    if (event.removedDocIds?.length) await table.updateMany({ where: { id: { in: event.removedDocIds }, companyId: event.companyId, [own.column]: number }, data: { tallyGone: 'REMOVED' } });
    const found = await table.findFirst({
      where: { id: event.docId, companyId: event.companyId },
      select: { id: true, companyId: true, [own.column]: true, tallyNumberedEventId: true, ...(own.ref === 'voucherId' ? {} : { customerId: true }) },
    });
    if (!found) {
      // tally-sync numbers only what it read from this service's views, so the document is normally here: waited out, then parked
      throw new ServiceUnavailableException({
        error: ERROR_CODES.NUMBERED_DOCUMENT_NOT_FOUND,
        message: `No ${own.label} ${event.docId} in ${event.companyId}; Tally's number ${number} waits for it`,
      });
    }
    const doc: NumberedDoc = { id: found.id, companyId: found.companyId, customerId: found.customerId ?? null, number: found[own.column] ?? null, tallyNumberedEventId: found.tallyNumberedEventId ?? null };
    if (doc.tallyNumberedEventId === event.eventId) return 'REPEAT';
    const notThisEvent = { OR: [{ tallyNumberedEventId: null }, { tallyNumberedEventId: { not: event.eventId } }] };
    const update = (w: Record<string, unknown>, data: Record<string, unknown>) => table.updateMany({ where: { id: doc.id, ...w }, data });
    const trail = (action: string, detail: string) =>
      tx.customerAuditLog.create({
        data: {
          companyId: doc.companyId,
          action,
          customerId: doc.customerId,
          detail: `${detail} (voucher type ${event.voucherType ?? 'not given'}; event ${event.eventId}; job ${event.jobId ?? 'not given'})`,
          actorId: TALLY_ACTOR.id,
          actorRole: TALLY_ACTOR.roleCode,
          refs: { [own.ref]: doc.id, kind, number, eventId: event.eventId, jobId: event.jobId ?? null, voucherType: event.voucherType ?? null },
        },
      });

    if (doc.number !== null && (doc.number === number || doc.number !== event.previousNumber)) {
      // The ERP's own number on a type Tally keeps (Manual or None), read back the same: only the event is recorded
      if (doc.number === number) {
        await update({ [own.column]: number, ...notThisEvent }, { tallyNumberedEventId: event.eventId, tallyNumberedAt: new Date(), tallyGone: null });
        return 'REPEAT';
      }
      // Tally shows another number than the one this document carries: ours is kept (printed, named on the book and in the trail)
      const { count } = await update(notThisEvent, { tallyNumberedEventId: event.eventId });
      if (count === 1) {
        this.logger.warn(`${kind} ${event.docId}: Tally numbered it ${number}, the document carries ${doc.number}; kept`);
        await trail(CUSTOMER_AUDIT_ACTIONS.TALLY_NUMBER_MISMATCH, `${doc.number}: Tally numbered this voucher ${number}. The ${own.label} keeps ${doc.number}; settle it in Tally`);
      }
      return 'MISMATCH';
    }

    const { count } = await update({ [own.column]: doc.number }, { [own.column]: number, tallyNumberedEventId: event.eventId, tallyNumberedAt: new Date(), tallyGone: null });
    // Another delivery numbered it first (it waited on the row lock, then found the number set)
    if (count !== 1) return 'REPEAT';
    // The office cash book's lines of it (a voucher's, a note's cash refund and its reversal) carry its number as their ref
    const lines = kind === TALLY_KINDS.RECEIPT ? 0 : await this.fillBookRefs(tx, doc.companyId, kind === TALLY_KINDS.CREDIT_NOTE ? { creditNoteId: doc.id } : { voucherId: doc.id }, number, event.previousNumber);
    await trail(CUSTOMER_AUDIT_ACTIONS.TALLY_NUMBER_APPLIED, `${number}: ${own.label} numbered by Tally${lines ? `; named so on ${lines} office cash line${lines === 1 ? '' : 's'}` : ''}`);
    this.logger.log(`${kind} ${event.docId}: numbered ${number} by Tally`);
    return 'APPLIED';
  }

  /**
   * The office cash book's lines of a document (office_cash_entries.ref: a voucher's line and its reversal by voucherId, a credit note's
   * cash refund and its reversal by creditNoteId, each on its own index), filled where still empty: a replay changes nothing.
   */
  private async fillBookRefs(tx: Tx, companyId: string, of: { voucherId: string } | { creditNoteId: string }, number: string, previous?: string): Promise<number> {
    const { count } = await tx.officeCashEntry.updateMany({ where: { ...of, companyId, ...emptyOr('ref', previous) }, data: { ref: number } });
    return count;
  }

  /**
   * CN_REFUND: Tally's number of the Payment that paid a credit note's cash back (docId is the note). Stored where still empty, with the
   * event id (refundNumberedEventId): the same event again does nothing, and another number later keeps the first (no audit: the note
   * keeps its own number, Tally's refund number is shown only). An audit line when applied. A note that refunds no cash is not ours.
   */
  private async recordRefund(tx: Tx, event: TallyNumberedEvent, number: string): Promise<NumberedOutcome> {
    const note = await tx.creditNote.findFirst({
      where: { id: event.docId, companyId: event.companyId },
      select: { id: true, companyId: true, customerId: true, orderId: true, invoiceNo: true, cnNo: true, refundCash: true, refundTallyNo: true, refundNumberedEventId: true },
    });
    if (!note) {
      throw new ServiceUnavailableException({
        error: ERROR_CODES.NUMBERED_DOCUMENT_NOT_FOUND,
        message: `No credit note ${event.docId} in ${event.companyId}; Tally's number ${number} of its refund waits for it`,
      });
    }
    if (!note.refundCash) {
      this.logger.warn(`CN_REFUND ${event.docId}: the note refunds no cash; Tally's number ${number} ignored`);
      return 'IGNORED';
    }
    if (note.refundNumberedEventId === event.eventId) return 'REPEAT';
    if (note.refundTallyNo !== null && (note.refundTallyNo === number || note.refundTallyNo !== event.previousNumber)) {
      if (note.refundTallyNo !== number) this.logger.warn(`CN_REFUND ${event.docId}: Tally numbered the refund ${number}, it already carries ${note.refundTallyNo}; kept`);
      return note.refundTallyNo === number ? 'REPEAT' : 'MISMATCH';
    }
    const { count } = await tx.creditNote.updateMany({ where: { id: note.id, refundTallyNo: note.refundTallyNo }, data: { refundTallyNo: number, refundNumberedEventId: event.eventId } });
    if (count !== 1) return 'REPEAT';
    await tx.customerAuditLog.create({
      data: {
        companyId: note.companyId,
        action: CUSTOMER_AUDIT_ACTIONS.TALLY_NUMBER_APPLIED,
        customerId: note.customerId,
        detail: `${number}: the cash refund of ${creditNoteText(note.cnNo)} numbered by Tally (voucher type ${event.voucherType ?? 'not given'}; event ${event.eventId}; job ${event.jobId ?? 'not given'})`,
        actorId: TALLY_ACTOR.id,
        actorRole: TALLY_ACTOR.roleCode,
        refs: { creditNoteId: note.id, orderId: note.orderId, invoiceNo: note.invoiceNo, cnNo: note.cnNo, kind: TALLY_KINDS.CN_REFUND, number, eventId: event.eventId, jobId: event.jobId ?? null, voucherType: event.voucherType ?? null },
      },
    });
    this.logger.log(`CN_REFUND ${event.docId}: numbered ${number} by Tally`);
    return 'APPLIED';
  }

  /**
   * SALES (docId the order): the copies this service keeps of the sale's invoice number, each filled where still empty (no event id:
   * idempotent by state), in this order (one lock order for every copy): the sale's bill (customer_bills."ref", by its order, the unique
   * customer_bills_orderId_key), then that bill's number on the receipts' and the credit notes' allocations against it and on a set-off
   * waiting for Tally (bill_allocations, credit_note_allocations, credit_note_requested_allocations ."ref", by "billId", each on its own
   * index), then the notes raised against the sale (credit_notes."invoiceNo", by "orderId", credit_notes_orderId_idx).
   *
   * A bill not here yet (charged_to_account not handled yet, or a sale not on account) fills no bill: charged_to_account takes the number
   * from the order when its event has none (ReceivablesService.handleChargedToAccount), and never overwrites a ref (it only creates).
   */
  async fillSaleCopies(tx: Tx, companyId: string, orderId: string, number: string, previous?: string): Promise<NumberedOutcome> {
    const bill = await tx.customerBill.findUnique({ where: { orderId }, select: { id: true, companyId: true } });
    let filled = 0;
    if (bill && bill.companyId === companyId) {
      const onBill = { billId: bill.id, ...emptyOr('ref', previous) };
      filled += (await tx.customerBill.updateMany({ where: { id: bill.id, ...emptyOr('ref', previous) }, data: { ref: number } })).count;
      filled += (await tx.billAllocation.updateMany({ where: onBill, data: { ref: number } })).count;
      filled += (await tx.creditNoteAllocation.updateMany({ where: onBill, data: { ref: number } })).count;
      filled += (await tx.creditNoteRequestedAllocation.updateMany({ where: onBill, data: { ref: number } })).count;
    }
    filled += (await tx.creditNote.updateMany({ where: { orderId, companyId, ...emptyOr('invoiceNo', previous) }, data: { invoiceNo: number } })).count;
    if (filled > 0) {
      this.logger.log(`SALES ${orderId}: invoice number ${number} copied to ${filled} row${filled === 1 ? '' : 's'}`);
      return 'APPLIED';
    }
    if (!bill) {
      this.logger.debug(`SALES ${orderId}: no bill of the sale here (yet) and no note naming it; nothing to copy`);
      return 'IGNORED';
    }
    return 'REPEAT';
  }
}
