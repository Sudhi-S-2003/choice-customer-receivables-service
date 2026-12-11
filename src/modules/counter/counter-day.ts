import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { COUNTER_RULES, ERROR_CODES } from '../../common/constants/business.constants';
import { businessToday, toDbDate } from '../../common/utils/date.util';

type Tx = Prisma.TransactionClient;

/**
 * The counter's day, one per company and business date (0.2.0 F11). Cash that reaches the drawer (a desk receipt, a counter
 * sale's cash, a handover received at billing) holds the day shared, in its own transaction, and checks there that the day is
 * still open; the close holds it alone and sums the day inside its transaction. So cash and the close never cross: cash
 * recorded first is in that closing, cash after it is refused, and none falls in no closing.
 */
const dayKey = (companyId: string, day: string) => `counter-day:${companyId}:${day}`;

/** Holds today's counter open for cash going into the drawer, or refuses it once the day is closed (COUNTER_ALREADY_CLOSED). */
export async function holdOpenCounterDay(tx: Tx, companyId: string, closedMessage: string): Promise<void> {
  const day = businessToday();
  await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${dayKey(companyId, day)}))::text`;
  const closed = await tx.counterClosing.findUnique({
    where: { companyId_date_counterId: { companyId, date: toDbDate(day), counterId: COUNTER_RULES.DEFAULT_COUNTER_ID } },
    select: { id: true },
  });
  if (closed) throw new ConflictException({ error: ERROR_CODES.COUNTER_ALREADY_CLOSED, message: closedMessage });
}

/**
 * Holds the counter day `day` shared, as cash going into the drawer does, and says whether it is closed: its closing's id, or null
 * while open (0.2.0 piece 13a: a reversed receipt's cash comes out of an open day's drawer, or out of office cash once that day's
 * closing took it there). So a reversal and that day's close never cross.
 */
export async function holdCounterDayOf(tx: Tx, companyId: string, day: string): Promise<string | null> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${dayKey(companyId, day)}))::text`;
  const closed = await tx.counterClosing.findUnique({
    where: { companyId_date_counterId: { companyId, date: toDbDate(day), counterId: COUNTER_RULES.DEFAULT_COUNTER_ID } },
    select: { id: true },
  });
  return closed?.id ?? null;
}

/** The close's hold on a day: it waits for cash being recorded to commit, and cash after it waits, then is refused. */
export async function lockCounterDayForClose(tx: Tx, companyId: string, day: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${dayKey(companyId, day)}))::text`;
}
