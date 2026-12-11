import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { OfficeCashEntry, OfficeCashKind, Prisma } from '@prisma/client';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { ERROR_CODES, KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { businessToday, startOfBusinessDay, toDbDate } from '../../common/utils/date.util';
import { maskBankName } from '../../common/utils/mask.util';

type Tx = Prisma.TransactionClient;

/** Waiting on the book's row is normal under load: the default 5s would turn a queue into failures. */
export const BOOK_TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

export interface BookLine {
  companyId: string;
  kind: OfficeCashKind;
  /** A closing's date, a voucher number, a credit note number. A reversal keeps the number it reverses. Shown only, nullable (0.2.0 piece 13). */
  ref: string | null;
  /** Always above zero: draw and receive decide the direction. */
  amount: Prisma.Decimal | number;
  /** Stored and shown on reports. Mask a bank name before it goes in. */
  narration: string;
  /** From the token, or the actor of the event being handled. */
  actorId: string;
  /** Business date. Absent: today. A backdated line still takes its place in posting order. */
  date?: string;
  closingId?: string;
  voucherId?: string;
  creditNoteId?: string;
  reversesEntryId?: string;
  /** Only a FROM_TALLY cash line asked for by another owner's bring-in: its idempotency key, unique per company. */
  sourceRequestId?: string;
}

export interface PostedLine {
  entry: OfficeCashEntry;
  /** What the office holds after this line. */
  balance: Prisma.Decimal;
}

export interface OpeningCash {
  account: string;
  amount: Prisma.Decimal;
}

interface Moved {
  balance: Prisma.Decimal;
  at: Date;
}

/**
 * The office cash book: one stored balance per company and its lines. It is the only code that moves the balance. Every
 * method takes the caller's transaction, so a line, the balance, the voucher and the event commit or fail together.
 * Never cached (AGENT.md §3.10). If the caller also mints a number, mint it first: sequence, then book, never the reverse.
 */
@Injectable()
export class OfficeCashBookService {
  constructor(private readonly outbox: OutboxService) {}

  /**
   * Pays out of the book. Zero rows from the conditional update means the office does not hold it: 409 OFFICE_CASH_SHORT.
   * The update takes the row lock, so concurrent draws run one at a time and each sees the last one's balance.
   */
  async draw(tx: Tx, line: BookLine, what?: string): Promise<PostedLine> {
    const amount = this.amountOf(line);
    const value = amount.toFixed(2);
    const rows = await tx.$queryRaw<Moved[]>`
      UPDATE office_cash_books
         SET balance = balance - ${value}::numeric, "updatedAt" = now()
       WHERE "companyId" = ${line.companyId} AND balance >= ${value}::numeric
      RETURNING balance, clock_timestamp() AS at`;
    if (rows.length === 0) throw this.shortOf(await this.balance(tx, line.companyId), amount, what ?? line.ref ?? line.kind);
    return this.post(tx, line, ZERO, amount, rows[0]);
  }

  /** Takes cash into the book. A company's first line creates its book. */
  async receive(tx: Tx, line: BookLine): Promise<PostedLine> {
    const amount = this.amountOf(line);
    const value = amount.toFixed(2);
    const rows = await tx.$queryRaw<Moved[]>`
      INSERT INTO office_cash_books ("companyId", balance, "updatedAt")
      VALUES (${line.companyId}, ${value}::numeric, now())
      ON CONFLICT ("companyId") DO UPDATE
        SET balance = office_cash_books.balance + EXCLUDED.balance, "updatedAt" = EXCLUDED."updatedAt"
      RETURNING balance, clock_timestamp() AS at`;
    return this.post(tx, line, amount, ZERO, rows[0]);
  }

  /** What the office holds now. Pass the transaction when the answer has to agree with it. */
  async balance(client: Pick<Tx, 'officeCashBook'>, companyId: string): Promise<Prisma.Decimal> {
    const book = await client.officeCashBook.findUnique({ where: { companyId }, select: { balance: true } });
    return dec(book?.balance);
  }

  /** The same refusal as a draw, for a check that moves nothing yet: a petty voucher raised above the limit. */
  async assertHolds(tx: Tx, companyId: string, amount: Prisma.Decimal, what: string): Promise<void> {
    const held = await this.balance(tx, companyId);
    if (amount.gt(held)) throw this.shortOf(held, amount, what);
  }

  /**
   * The opening import's CASH rows become the book's OPENING lines; a re-import replaces them, and refuses if the cash
   * already paid out would then be more than the book holds. Lines go in ahead of everything already posted.
   */
  async replaceOpening(tx: Tx, companyId: string, actorId: string, asOf: string, cash: OpeningCash[]): Promise<void> {
    const old = await tx.officeCashEntry.aggregate({
      where: { companyId, kind: OfficeCashKind.OPENING },
      _sum: { cashIn: true, cashOut: true },
    });
    const total = cash.reduce((acc, c) => acc.plus(c.amount), ZERO);
    const delta = total.minus(dec(old._sum.cashIn)).plus(dec(old._sum.cashOut));
    const value = delta.toFixed(2);

    await tx.$executeRaw`
      INSERT INTO office_cash_books ("companyId", balance, "updatedAt")
      VALUES (${companyId}, 0, now())
      ON CONFLICT ("companyId") DO NOTHING`;
    const rows = await tx.$queryRaw<{ balance: Prisma.Decimal }[]>`
      UPDATE office_cash_books
         SET balance = balance + ${value}::numeric, "updatedAt" = now()
       WHERE "companyId" = ${companyId} AND balance + ${value}::numeric >= 0
      RETURNING balance`;
    if (rows.length === 0) {
      throw new ConflictException({
        error: ERROR_CODES.OFFICE_CASH_SHORT,
        message: `The opening cash of ${formatInr(total)} is less than what was already paid out of office cash.`,
      });
    }

    await tx.officeCashEntry.deleteMany({ where: { companyId, kind: OfficeCashKind.OPENING } });
    const first = await tx.officeCashEntry.findFirst({
      where: { companyId },
      orderBy: [{ at: 'asc' }, { seq: 'asc' }],
      select: { at: true },
    });
    // The start of the opening day in the business zone, ahead of everything already posted
    const midnight = startOfBusinessDay(asOf);
    const at = first && first.at <= midnight ? new Date(first.at.getTime() - 1) : midnight;
    for (const c of cash) {
      if (c.amount.isZero()) continue;
      const line: BookLine = { companyId, kind: OfficeCashKind.OPENING, ref: 'OPENING', amount: c.amount.abs(), narration: `Opening balance: ${maskBankName(c.account)}`, actorId, date: asOf };
      const [cashIn, cashOut] = c.amount.gt(0) ? [c.amount, ZERO] : [ZERO, c.amount.abs()];
      await this.post(tx, line, cashIn, cashOut, { balance: rows[0].balance, at });
    }
  }

  private async post(tx: Tx, line: BookLine, cashIn: Prisma.Decimal, cashOut: Prisma.Decimal, moved: Moved): Promise<PostedLine> {
    const date = line.date ?? businessToday();
    const entry = await tx.officeCashEntry.create({
      data: {
        companyId: line.companyId,
        at: moved.at,
        date: toDbDate(date),
        kind: line.kind,
        ref: line.ref,
        cashIn,
        cashOut,
        narration: line.narration,
        actorId: line.actorId,
        closingId: line.closingId ?? null,
        voucherId: line.voucherId ?? null,
        creditNoteId: line.creditNoteId ?? null,
        reversesEntryId: line.reversesEntryId ?? null,
        sourceRequestId: line.sourceRequestId ?? null,
      },
    });
    // No narration here: it can name a payee. The book is the aggregate, so its events stay in order.
    await this.outbox.add(tx, {
      topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
      key: line.companyId,
      headers: { eventType: KAFKA_EVENTS.OFFICE_CASH_POSTED },
      value: {
        eventType: KAFKA_EVENTS.OFFICE_CASH_POSTED,
        entryId: entry.id,
        companyId: line.companyId,
        date,
        kind: line.kind,
        ref: line.ref,
        cashIn: toNumber(cashIn),
        cashOut: toNumber(cashOut),
        balance: toNumber(dec(moved.balance)),
        closingId: entry.closingId,
        voucherId: entry.voucherId,
        creditNoteId: entry.creditNoteId,
        reversesEntryId: entry.reversesEntryId,
        actorId: line.actorId,
        timestamp: entry.at.toISOString(),
      },
    });
    return { entry, balance: dec(moved.balance) };
  }

  private amountOf(line: BookLine): Prisma.Decimal {
    const amount = dec(line.amount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    // A negative amount would turn a draw into money appearing
    if (amount.lte(0)) {
      throw new BadRequestException({ error: ERROR_CODES.NO_AMOUNT, message: 'Enter an amount above zero' });
    }
    return amount;
  }

  private shortOf(held: Prisma.Decimal, amount: Prisma.Decimal, what: string) {
    return new ConflictException({
      error: ERROR_CODES.OFFICE_CASH_SHORT,
      message: `Office cash holds ${formatInr(held)}: it cannot pay ${formatInr(amount)} for ${what}.`,
      details: { balance: toNumber(held), amount: toNumber(amount) },
    });
  }
}
