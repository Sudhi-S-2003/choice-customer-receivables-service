import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OfficeCashKind, Prisma, Receipt, RecordOrigin } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { TallyStateReaderService } from '../../infrastructure/readers/tally-state-reader.service';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { WithdrawTallyRequestDto } from '../../common/dto/tally-request.dto';
import { CASH_CUSTODY, COUNTER_RULES, CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, RECEIPT_CONTEXT, RECEIPT_STATUS, TALLY_KINDS, TALLY_REQUEST } from '../../common/constants/business.constants';
import { businessDateOf, toDbDate } from '../../common/utils/date.util';
import { formatInr, ZERO } from '../../common/utils/money.util';
import { billText, noNumberText, receiptText } from '../../common/utils/voucher-number.util';
import {
  appliesAtOnce,
  assertWithdrawable,
  cancelFinal,
  isCancelled,
  isRefused,
  noRequest,
  notYetApplied,
  refusalText,
  requestData,
  requestOpen,
  TALLY_ACTOR,
  TallyOutcomeEvent,
  tallyStateOf,
} from '../../common/utils/tally-request.util';
import { BOOK_TX_OPTIONS, OfficeCashBookService } from '../office-cash/office-cash-book.service';
import { holdCounterDayOf } from '../counter/counter-day';
import { ReverseReceiptDto } from './dto/receivables.dto';
import { ReceivablesService } from './receivables.service';

type Tx = Prisma.TransactionClient;
type Actor = Pick<RequestUser, 'id'> & { roleCode?: string };

/** The most bills one receipt allocates to (RecordCollectionDto.billIds, the bring-in's allocations). */
const MAX_ALLOCATIONS = 1000;

/** A receipt a route may still change: active, no request waiting for Tally, its cancel neither confirmed nor sent (F-c). */
const OPEN_FOR_CHANGE = { status: RECEIPT_STATUS.ACTIVE, tallyRequest: null, tallyCancelFinal: { not: true } } satisfies Prisma.ReceiptWhereInput;

/**
 * A receipt's undo (0.2.0 piece 13a, owner: "Yes, bring it back"): POST /receivables/receipts/:id/reverse, its Tally request's
 * withdraw, and tally-sync's outcome of the receipt's Cancel. The number is kept; the receipt becomes REVERSED with who, when and why.
 *
 * Reversing gives back, in one transaction with the final state:
 *  - each bill what the receipt took off it (its allocations), and the customer's outstanding with them;
 *  - its cash, wherever it is now: an open day's drawer (desk cash: custody REVERSED, so that day's closing no longer expects it), the
 *    collector's hand (HELD: REVERSED, the collector gives it back), office cash (a receipt brought in from Tally: its FROM_TALLY line
 *    drawn back), or office cash through a closed day's closing (desk cash of a closed day, or a collector's cash handed to billing on
 *    a closed day: drawn from office cash against that closing; the closing itself is history). Cash a collector handed to billing on
 *    a day still open is refused (409 RECEIPT_CASH_IN_DRAWER): the open day's handover holds it, so the receipt is reversed after that
 *    day's closing. UPI, card, bank and cheque tenders have no line in the ERP: Tally's cancel takes them off the bank.
 * A counter sale's receipt and a delivery receipt settle an invoice directly, with no bill to reopen: refused (409
 * RECEIPT_NOT_REVERSIBLE); the sale is corrected with a credit note.
 */
@Injectable()
export class ReceiptReversalService {
  private readonly logger = new Logger(ReceiptReversalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly book: OfficeCashBookService,
    private readonly receivables: ReceivablesService,
    // tally-sync's state of a receipt. A test that builds the service by hand may leave it out: every receipt is then never sent
    private readonly tally?: TallyStateReaderService,
  ) {}

  /**
   * POST /receivables/receipts/:id/reverse. A receipt that never reached Tally is reversed at once. One that may be in Tally (waiting,
   * in Tally, or not readable) is not: the Cancel is recorded as requested (tallyRequest CANCEL, who, when, why), v_tally_receipts
   * shows it cancelled, and Tally's confirmed outcome reverses it (applyTallyOutcome). 409 CANCEL_FINAL once reversed or its cancel
   * confirmed or sent; 409 TALLY_REQUEST_OPEN while a request waits.
   */
  async reverse(user: RequestUser, companyId: string, id: string, dto: ReverseReceiptDto) {
    const receipt = await this.find(this.prisma, companyId, id);
    const what = receipt.receiptNo ?? 'This receipt';
    if (receipt.status === RECEIPT_STATUS.REVERSED || receipt.tallyCancelFinal) throw cancelFinal(what);
    if (receipt.tallyRequest) throw requestOpen(what, receipt.tallyRequest);
    this.assertReversible(receipt);
    await this.assertCashReturnable(receipt);

    const state = await tallyStateOf(this.tally, companyId, TALLY_KINDS.RECEIPT, id, receipt.origin === RecordOrigin.TALLY);
    if (!appliesAtOnce(state)) {
      await this.prisma.$transaction(async (tx) => {
        // The custody as read: a handover of the receipt in between refuses the request instead of leaving it in an open day's drawer
        const marked = await tx.receipt.updateMany({
          where: { id, companyId, cashCustody: receipt.cashCustody, ...OPEN_FOR_CHANGE },
          data: requestData(TALLY_REQUEST.CANCEL, user.id, dto.reason),
        });
        if (marked.count !== 1) await this.refuseChanged(tx, companyId, id);
        await this.audit(
          tx,
          receipt,
          user,
          CUSTOMER_AUDIT_ACTIONS.RECEIPT_CANCEL_REQUESTED,
          `${what}: reversal requested, it waits for Tally to cancel the receipt (no bill or cash changes until then): ${dto.reason}`,
        );
      });
      return this.receivables.getReceipt(companyId, id);
    }

    await this.prisma.$transaction(async (tx) => {
      const settled = await this.applyReverse(tx, receipt, { actorId: user.id, reason: dto.reason, guard: OPEN_FOR_CHANGE, extra: {} });
      if (settled === null) await this.refuseChanged(tx, companyId, id);
      await this.audit(tx, receipt, user, CUSTOMER_AUDIT_ACTIONS.RECEIPT_REVERSED, `${what} reversed: ${dto.reason}; ${settled}`);
    }, BOOK_TX_OPTIONS);
    return this.receivables.getReceipt(companyId, id);
  }

  /**
   * POST /receivables/receipts/:id/tally-request/withdraw: takes back a reversal that waits for Tally, while tally-sync has not handed
   * the Cancel to Tally (409 TALLY_REQUEST_SENT after; 503 when tally-sync cannot be read). The view goes back, so tally-sync drops
   * the Cancel it had not sent.
   */
  async withdrawRequest(user: RequestUser, companyId: string, id: string, dto: WithdrawTallyRequestDto) {
    const receipt = await this.find(this.prisma, companyId, id);
    const what = receipt.receiptNo ?? 'This receipt';
    if (!receipt.tallyRequest || receipt.status === RECEIPT_STATUS.REVERSED) throw noRequest(what);
    await assertWithdrawable(this.tally, companyId, TALLY_KINDS.RECEIPT, id, what);
    await this.prisma.$transaction(async (tx) => {
      const cleared = await tx.receipt.updateMany({ where: { id, companyId, status: RECEIPT_STATUS.ACTIVE, tallyRequest: receipt.tallyRequest }, data: { tallyRequest: null } });
      if (cleared.count !== 1) throw noRequest(what);
      await this.audit(tx, receipt, user, CUSTOMER_AUDIT_ACTIONS.RECEIPT_TALLY_REQUEST_WITHDRAWN, `${what}: the reversal waiting for Tally was withdrawn; the receipt stands${dto.note ? `: ${dto.note}` : ''}`);
    });
    return this.receivables.getReceipt(companyId, id);
  }

  /**
   * tally-sync's outcome of a receipt's Cancel (tally-sync-events, contract 1b), in one transaction and once per event:
   *  - cancelled: reversed as the route would have, the request closed and tallyCancelFinal set. Applied even with no open request:
   *    the ERP follows Tally.
   *  - refused: the request closed with the reason; the receipt stands. cancelSent sets tallyCancelFinal (F-c). No request: ignored.
   *  - altered: a receipt is never altered under this rule: ignored.
   * A failure (a bill that can no longer take its amount back, office cash short) throws: the consumer parks the event with an alert.
   */
  async applyTallyOutcome(event: TallyOutcomeEvent) {
    const first = await this.prisma.receipt.findFirst({ where: { id: event.docId, companyId: event.companyId } });
    if (!first || first.tallyOutcomeEventId === event.eventId) return;
    const what = first.receiptNo ?? 'Receipt';

    if (isRefused(event)) {
      if (!first.tallyRequest || first.status === RECEIPT_STATUS.REVERSED) return;
      await this.prisma.$transaction(async (tx) => {
        const reason = refusalText(event);
        const closed = await tx.receipt.updateMany({
          where: { id: first.id, status: RECEIPT_STATUS.ACTIVE, tallyRequest: { not: null }, ...notYetApplied(event.eventId) },
          data: { tallyRequest: null, tallyRefusal: reason, tallyRefusedAt: new Date(), tallyOutcomeEventId: event.eventId, ...(event.cancelSent ? { tallyCancelFinal: true } : {}) },
        });
        if (closed.count !== 1) return;
        await this.audit(
          tx,
          first,
          TALLY_ACTOR,
          CUSTOMER_AUDIT_ACTIONS.RECEIPT_TALLY_REFUSED,
          `${what}: Tally did not cancel it, so the receipt stands: ${reason}${event.cancelSent ? '. The cancel had reached Tally: it cannot be asked again here' : ''}`,
          { jobId: event.jobId ?? null },
        );
      });
      return;
    }
    if (!isCancelled(event)) return;

    const closeOnly = { tallyRequest: null, tallyCancelFinal: true, tallyOutcomeEventId: event.eventId };
    if (first.status === RECEIPT_STATUS.REVERSED || first.context !== RECEIPT_CONTEXT.COLLECTION) {
      // Reversed here already; or a counter or delivery receipt, which this rule never asks Tally to cancel: only noted
      if (first.status !== RECEIPT_STATUS.REVERSED) this.logger.warn(`${what}: Tally cancelled a ${first.context} receipt, which the ERP does not reverse: resolve it by hand`);
      await this.prisma.receipt.updateMany({ where: { id: first.id, ...notYetApplied(event.eventId) }, data: closeOnly });
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      const requested = first.tallyRequest === TALLY_REQUEST.CANCEL;
      const actorId = requested ? (first.tallyRequestedBy ?? TALLY_ACTOR.id) : TALLY_ACTOR.id;
      const reason = requested ? (first.tallyRequestReason ?? 'Reversal requested') : `Cancelled in Tally${event.reason ? `: ${event.reason}` : ''}`;
      const settled = await this.applyReverse(tx, first, { actorId, reason, guard: notYetApplied(event.eventId), extra: closeOnly });
      if (settled === null) return;
      await this.audit(
        tx,
        first,
        TALLY_ACTOR,
        CUSTOMER_AUDIT_ACTIONS.RECEIPT_CANCEL_CONFIRMED,
        `${what} reversed: ${event.withdrawn ? 'it never reached Tally and its entry was withdrawn' : 'Tally confirmed the cancel'}: ${reason}; ${settled}`,
        { jobId: event.jobId ?? null },
      );
    }, BOOK_TX_OPTIONS);
  }

  // ---------------------------------------------------------------------------
  // The reversal
  // ---------------------------------------------------------------------------

  /**
   * In the caller's transaction: the receipt marked REVERSED (guarded, so of two only one goes on), its bills given back, the
   * customer's outstanding up by what it allocated, and its cash taken back where it is. The words of what moved, or null when the
   * guard found the receipt already changed.
   */
  private async applyReverse(
    tx: Tx,
    receipt: Receipt,
    o: { actorId: string; reason: string; guard: Prisma.ReceiptWhereInput; extra: Prisma.ReceiptUpdateManyMutationInput },
  ): Promise<string | null> {
    const { id, companyId } = receipt;
    const claimed = await tx.receipt.updateMany({
      where: { id, companyId, status: RECEIPT_STATUS.ACTIVE, ...o.guard },
      data: { status: RECEIPT_STATUS.REVERSED, reversedAt: new Date(), reversedBy: o.actorId, reverseReason: o.reason, ...o.extra },
    });
    if (claimed.count !== 1) return null;
    const now = await tx.receipt.findUniqueOrThrow({ where: { id } });
    const bills = await this.restoreBills(tx, now);
    const cash = await this.returnCash(tx, now, o.actorId, o.reason);
    return `${bills}; ${cash}`;
  }

  /** Each allocation back on its bill (never above the bill), and the customer's outstanding up by their sum. */
  private async restoreBills(tx: Tx, receipt: Receipt) {
    const allocations = await tx.billAllocation.findMany({ where: { receiptId: receipt.id }, orderBy: { billId: 'asc' }, take: MAX_ALLOCATIONS });
    if (allocations.length === 0) return 'no bill to reopen';
    await tx.$queryRaw`SELECT id FROM customer_bills WHERE id = ANY(${allocations.map((a) => a.billId)}::uuid[]) ORDER BY id FOR UPDATE`;
    let back = ZERO;
    for (const a of allocations) {
      const restored = await tx.$executeRaw`
        UPDATE customer_bills SET pending = pending + ${a.amount} WHERE id = ${a.billId}::uuid AND pending + ${a.amount} <= amount`;
      if (restored !== 1) {
        throw new ConflictException({
          error: ERROR_CODES.BALANCE_NOT_RESTORABLE,
          message: `${receiptText(receipt.receiptNo, receipt.origin)} cannot be reversed: ${billText(a.ref)} can no longer take back ${formatInr(a.amount)}.`,
          details: { billId: a.billId },
        });
      }
      back = back.plus(a.amount);
    }
    const after = await tx.customer.update({ where: { id: receipt.customerId }, data: { currentOutstanding: { increment: back } } });
    return `${formatInr(back)} back on ${allocations.map((a) => billText(a.ref)).join(', ')}; outstanding now ${formatInr(after.currentOutstanding)}`;
  }

  /** The receipt's cash taken back from wherever it is now (the class comment). */
  private async returnCash(tx: Tx, receipt: Receipt, actorId: string, reason: string): Promise<string> {
    const cash = receipt.cashAmount;
    if (cash.lte(0)) return 'no cash to take back';
    const { id, companyId, receiptNo } = receipt;
    const narration = `Receipt ${receiptNo ?? noNumberText(receipt.origin)} reversed, cash back to the customer: ${reason}`.slice(0, 500);
    const gone = () => tx.receipt.update({ where: { id }, data: { cashCustody: CASH_CUSTODY.REVERSED } });

    if (receipt.cashCustody === CASH_CUSTODY.HELD) {
      await gone();
      return `${formatInr(cash)} cash the collector holds goes back to the customer`;
    }
    if (receipt.cashCustody === CASH_CUSTODY.OFFICE) {
      const original = await tx.officeCashEntry.findFirst({ where: { companyId, voucherId: id, kind: OfficeCashKind.FROM_TALLY, reversesEntryId: null } });
      await gone();
      if (!original) return `no office cash line of it was found, so office cash is unchanged`;
      const { balance } = await this.book.draw(
        tx,
        { companyId, kind: OfficeCashKind.FROM_TALLY, ref: original.ref, amount: original.cashIn, narration, actorId, voucherId: id, reversesEntryId: original.id },
        `the reversal of ${receiptText(receiptNo, receipt.origin)}`,
      );
      return `${formatInr(original.cashIn)} taken back out of office cash, now ${formatInr(balance)}`;
    }
    if (receipt.cashCustody === CASH_CUSTODY.DESK) {
      const day = businessDateOf(receipt.createdAt);
      const closingId = await holdCounterDayOf(tx, companyId, day);
      if (!closingId) {
        await gone();
        return `${formatInr(cash)} out of the drawer of ${day}, whose closing no longer expects it`;
      }
      return this.drawAgainstClosing(tx, receipt, closingId, day, narration, actorId);
    }
    if (receipt.cashCustody === CASH_CUSTODY.HANDED_OVER) {
      const handover = receipt.handoverId ? await tx.cashHandover.findUnique({ where: { id: receipt.handoverId }, select: { billingAt: true, receivedAt: true } }) : null;
      const day = businessDateOf(handover?.billingAt ?? handover?.receivedAt ?? receipt.createdAt);
      const closingId = await holdCounterDayOf(tx, companyId, day);
      if (!closingId) throw this.cashInDrawer(receipt, day);
      return this.drawAgainstClosing(tx, receipt, closingId, day, narration, actorId);
    }
    return 'no cash to take back';
  }

  /** Cash that reached office cash with a closed day's closing comes back out of office cash, against that closing. */
  private async drawAgainstClosing(tx: Tx, receipt: Receipt, closingId: string, day: string, narration: string, actorId: string) {
    const { balance } = await this.book.draw(
      tx,
      { companyId: receipt.companyId, kind: OfficeCashKind.COUNTER_CLOSING, ref: day, amount: receipt.cashAmount, narration, actorId, closingId },
      `the reversal of ${receiptText(receipt.receiptNo, receipt.origin)}`,
    );
    return `${formatInr(receipt.cashAmount)} taken back out of office cash (it came with the closing of ${day}), now ${formatInr(balance)}`;
  }

  // ---------------------------------------------------------------------------
  // Checks
  // ---------------------------------------------------------------------------

  private assertReversible(receipt: Receipt) {
    if (receipt.context === RECEIPT_CONTEXT.COLLECTION) return;
    throw new ConflictException({
      error: ERROR_CODES.RECEIPT_NOT_REVERSIBLE,
      message: `${receiptText(receipt.receiptNo, receipt.origin)} settles ${receipt.context === RECEIPT_CONTEXT.COUNTER ? 'a counter sale' : 'a delivery'} directly, with no bill to reopen: correct the sale with a credit note.`,
      details: { context: receipt.context },
    });
  }

  /** Before a request is recorded or anything moves: cash a collector handed to billing on a day still open is refused. */
  private async assertCashReturnable(receipt: Receipt) {
    if (receipt.cashCustody !== CASH_CUSTODY.HANDED_OVER || receipt.cashAmount.lte(0) || !receipt.handoverId) return;
    const handover = await this.prisma.cashHandover.findUnique({ where: { id: receipt.handoverId }, select: { billingAt: true, receivedAt: true } });
    const day = businessDateOf(handover?.billingAt ?? handover?.receivedAt ?? receipt.createdAt);
    const closed = await this.prisma.counterClosing.findUnique({
      where: { companyId_date_counterId: { companyId: receipt.companyId, date: toDbDate(day), counterId: COUNTER_RULES.DEFAULT_COUNTER_ID } },
      select: { id: true },
    });
    if (!closed) throw this.cashInDrawer(receipt, day);
  }

  private cashInDrawer(receipt: Receipt, day: string) {
    return new ConflictException({
      error: ERROR_CODES.RECEIPT_CASH_IN_DRAWER,
      message: `${receiptText(receipt.receiptNo, receipt.origin)}'s cash was handed to billing on ${day}, a counter day still open: its handover is counted in that day's drawer. Reverse the receipt after that day's closing.`,
      details: { day },
    });
  }

  /** Why a guarded write found the receipt changed since it was read. */
  private async refuseChanged(tx: Tx, companyId: string, id: string): Promise<never> {
    const now = await this.find(tx, companyId, id);
    const what = now.receiptNo ?? 'This receipt';
    if (now.status === RECEIPT_STATUS.REVERSED || now.tallyCancelFinal) throw cancelFinal(what);
    if (now.tallyRequest) throw requestOpen(what, now.tallyRequest);
    throw new ConflictException({ error: ERROR_CODES.COLLECTION_CONFLICT, message: `${what} changed while it was being reversed (its cash was handed over): try again.` });
  }

  private async find(client: Tx, companyId: string, id: string) {
    const receipt = await client.receipt.findFirst({ where: { id, companyId } });
    if (!receipt) throw new NotFoundException({ error: ERROR_CODES.RECEIPT_NOT_FOUND, message: `Receipt ${id} does not exist` });
    return receipt;
  }

  private audit(tx: Tx, receipt: Receipt, actor: Actor, action: string, detail: string, refs: Record<string, string | null> = {}) {
    return tx.customerAuditLog.create({
      data: {
        companyId: receipt.companyId,
        action,
        customerId: receipt.customerId,
        detail,
        actorId: actor.id,
        actorRole: actor.roleCode ?? 'UNKNOWN',
        refs: { receiptId: receipt.id, receiptNo: receipt.receiptNo, ...refs },
      },
    });
  }
}
