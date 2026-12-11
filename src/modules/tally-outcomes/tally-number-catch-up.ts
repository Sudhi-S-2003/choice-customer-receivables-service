import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { JOBS, TALLY_SALES_KIND } from '../../common/constants/business.constants';
import { CursorRunSpec, CursorStep, JobDb, jobParkedMessage, JobRunner, JobTx, ParkEvent, Semaphore, TickResult } from '../../common/jobs/job-runner';
import { addDays, BUSINESS_ZONE, InstantLike, startOfBusinessDay, wallClock } from '../../common/utils/date.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { TallyNumberReaderService } from '../../infrastructure/readers/tally-number-reader.service';
import { SERVICE_NAME } from '../customers/customer-price-jobs.service';
import { TallyNumbersService } from './tally-numbers.service';

type Tx = Prisma.TransactionClient;

/**
 * The copies of a sale's invoice number the catch-up walks: a sale's bill (customer_bills.ref), a note raised against the sale
 * (credit_notes."invoiceNo"), and the allocations against a bill (bill_allocations, credit_note_allocations,
 * credit_note_requested_allocations .ref).
 */
export type CatchUpSource = 'BILL' | 'NOTE' | 'BILL_ALLOC' | 'CN_ALLOC' | 'REQ_ALLOC';
export const CATCH_UP_SOURCES: CatchUpSource[] = ['BILL', 'NOTE', 'BILL_ALLOC', 'CN_ALLOC', 'REQ_ALLOC'];
/** Finished runs of the catch-up kept this long (one an hour), then removed by its own last step. */
export const CATCH_UP_KEEP_DAYS = 30;

/** A source's position: the last row taken, by id; only the source before the first. */
export interface CatchUpCursor {
  source: CatchUpSource;
  id?: string;
}

/** One empty copy as the scan reads it: the row, the sale (order) whose number it copies, its book, and the bill's number when it has one. */
interface EmptyCopy {
  id: string;
  orderId: string | null;
  companyId: string;
  ref: string | null;
}

const ALLOCATIONS: Record<'BILL_ALLOC' | 'CN_ALLOC' | 'REQ_ALLOC', Prisma.Sql> = {
  BILL_ALLOC: Prisma.sql`bill_allocations`,
  CN_ALLOC: Prisma.sql`credit_note_allocations`,
  REQ_ALLOC: Prisma.sql`credit_note_requested_allocations`,
};

/**
 * The chunk query of each source on its hand-kept partial index (init migration, 0.2.0 step 5-3), the predicate written out, by keyset
 * on id after the cursor, LIMIT the chunk: customer_bills_unnumbered_idx, credit_notes_invoice_unnumbered_idx, and the allocations'
 * *_unnumbered_idx with their bill by its primary key (its number when it has one, its order and book). ORDER BY names the table's
 * column (b.id): a bare id would be the text output column and sort.
 */
export function catchUpScanSql(cursor: CatchUpCursor, limit: number): Prisma.Sql {
  switch (cursor.source) {
    case 'BILL':
      return Prisma.sql`
        SELECT b.id::text AS id, b."orderId"::text AS "orderId", b."companyId", NULL::text AS ref FROM customer_bills b
         WHERE ref IS NULL AND "orderId" IS NOT NULL ${cursor.id ? Prisma.sql`AND id > ${cursor.id}::uuid` : Prisma.empty}
         ORDER BY b.id LIMIT ${limit}`;
    case 'NOTE':
      return Prisma.sql`
        SELECT n.id::text AS id, n."orderId"::text AS "orderId", n."companyId", NULL::text AS ref FROM credit_notes n
         WHERE "invoiceNo" IS NULL AND "orderId" IS NOT NULL ${cursor.id ? Prisma.sql`AND id > ${cursor.id}::uuid` : Prisma.empty}
         ORDER BY n.id LIMIT ${limit}`;
    default:
      return Prisma.sql`
        SELECT a.id::text AS id, b."orderId"::text AS "orderId", b."companyId", b.ref FROM ${ALLOCATIONS[cursor.source]} a
          JOIN customer_bills b ON b.id = a."billId"
         WHERE a.ref IS NULL ${cursor.id ? Prisma.sql`AND a.id > ${cursor.id}::uuid` : Prisma.empty}
         ORDER BY a.id LIMIT ${limit}`;
  }
}

/** Tally's numbers of up to 100 sales (orders) of one book: order-sales' own column first, then tally-sync's view. A test passes a stand-in. */
export type SaleNumbersOf = (companyId: string, orderIds: string[]) => Promise<Map<string, string>>;

/**
 * One step of a source: the next `limit` empty copies after the cursor; each sale's number (the bill's own when it has one, else
 * order-sales', else tally-sync's view: one read each per book), and every copy of each numbered sale filled where still empty with the
 * statements voucher.numbered SALES runs (TallyNumbersService.fillSaleCopies), in order id order. A copy filled meanwhile is left as it
 * is, and a step done twice changes nothing. A sale Tally has not numbered yet stays for the next run.
 */
export async function catchUpStep(tx: Tx, numbers: TallyNumbersService, numbersOf: SaleNumbersOf, cursor: CatchUpCursor, limit: number): Promise<CursorStep<CatchUpCursor> & { filled: number }> {
  const page = await tx.$queryRaw<EmptyCopy[]>(catchUpScanSql(cursor, limit));
  const known = new Map<string, { companyId: string; number: string | null }>();
  for (const r of page) {
    if (!r.orderId) continue; // An opening bill's allocation: no sale to take a number from
    const was = known.get(r.orderId);
    known.set(r.orderId, { companyId: r.companyId, number: was?.number ?? r.ref ?? null });
  }
  const books = new Map<string, string[]>();
  for (const [orderId, k] of known) if (!k.number) books.set(k.companyId, [...(books.get(k.companyId) ?? []), orderId]);
  for (const [companyId, orderIds] of books) {
    const found = await numbersOf(companyId, orderIds);
    for (const orderId of orderIds) known.get(orderId)!.number = found.get(orderId) ?? null;
  }
  let filled = 0;
  for (const orderId of [...known.keys()].sort()) {
    const { companyId, number } = known.get(orderId)!;
    if (number && (await numbers.fillSaleCopies(tx, companyId, orderId, number)) === 'APPLIED') filled += 1;
  }
  const done = page.length < limit;
  // The last source's last step: the finished runs over CATCH_UP_KEEP_DAYS old go (job_runs_job_startedAt_idx)
  if (done && cursor.source === CATCH_UP_SOURCES[CATCH_UP_SOURCES.length - 1]) {
    await tx.jobRun.deleteMany({ where: { job: JOBS.TALLY_NUMBER_CATCH_UP, startedAt: { lt: startOfBusinessDay(addDays(wallClock().date, -CATCH_UP_KEEP_DAYS)) }, finishedAt: { not: null } } });
  }
  const last = page[page.length - 1];
  return { cursor: last ? { source: cursor.source, id: last.id } : cursor, rows: page.length, done, filled };
}

/** The hour slot a run belongs to on the business clock: 2026-12-09T14. */
export function catchUpSlot(now: InstantLike = new Date()): string {
  const { date, minutes } = wallClock(BUSINESS_ZONE, now);
  return `${date}T${String(Math.floor(minutes / 60)).padStart(2, '0')}`;
}

/**
 * The catch-up of a number that came before its row (0.2.0 step 5-3, carry-over 4-3), a job of the house job runner
 * (src/common/jobs/job-runner.ts, background-jobs.md): exactly once per hour however many copies tick. The copies of a sale's invoice
 * number kept here are filled when its voucher.numbered SALES comes (TallyNumbersService.fillSaleCopies), and, when the row is made
 * after that, from order-sales' column or tally-sync's v_tally_document_states as it is made (ReceivablesService.handleChargedToAccount,
 * CreditNotesService's invoice; an allocation copies its bill's number in its own transaction). This run fills what is left (a row
 * made in the moment the number was being filled, a sale numbered while order-sales lagged): run key the hour slot on the business
 * clock, one cursor per source, chunks of 100 claimed with SKIP LOCKED by whichever copy is free, each in one transaction with its run
 * row. Every copy's timer looks every TALLY_NUMBER_CATCH_UP_EVERY_MS (5 minutes); off with TALLY_NUMBER_CATCH_UP_ENABLED=false. A
 * parked cursor is alerted with the house event through the outbox.
 */
@Injectable()
export class TallyNumberCatchUpService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TallyNumberCatchUpService.name);
  private timer?: NodeJS.Timeout;
  private readonly enabled: boolean;
  private readonly everyMs: number;
  readonly runner: JobRunner;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly numbers: TallyNumbersService,
    private readonly orders: OrderReaderService,
    private readonly tallyNumbers: TallyNumberReaderService,
  ) {
    this.enabled = config.get<string>('TALLY_NUMBER_CATCH_UP_ENABLED', 'true') !== 'false';
    this.everyMs = Number(config.get<string>('TALLY_NUMBER_CATCH_UP_EVERY_MS', '300000'));
    // One copy of the service is one worker sharing the process's job connections; a test running several in one process names each
    const worker = config.get<string>('JOB_WORKER_NAME') || undefined;
    this.runner = new JobRunner(prisma as unknown as JobDb, {
      job: JOBS.TALLY_NUMBER_CATCH_UP,
      worker,
      connections: worker ? new Semaphore(2) : undefined,
      onPark: (event, tx) => this.alert(event, tx),
      logger: { log: (m) => this.logger.log(m), warn: (m) => this.logger.warn(m), error: (m) => this.logger.error(m) },
    });
  }

  onApplicationBootstrap() {
    if (!this.enabled) {
      this.logger.log('Tally number catch-up disabled via TALLY_NUMBER_CATCH_UP_ENABLED=false');
      return;
    }
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.runner.stop();
  }

  /** One look in this copy: the hour's run. The runner logs its own failures. */
  async tick(now: InstantLike = new Date()): Promise<TickResult | null> {
    try {
      return await this.runner.tick([this.run(catchUpSlot(now))]);
    } catch (err: any) {
      this.logger.error(`Tally number catch-up tick failed: ${err?.code ?? err?.name ?? 'ERROR'}`);
      return null;
    }
  }

  /** Sales' numbers: order-sales' own column (v_dispatch_orders), then tally-sync's view for those it does not have yet. */
  async saleNumbers(companyId: string, orderIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const [orderId, o] of await this.orders.ordersOf(orderIds)) if (o.invoiceNo && o.companyId === companyId) out.set(orderId, o.invoiceNo);
    const rest = orderIds.filter((id) => !out.has(id));
    for (const [orderId, n] of await this.tallyNumbers.numbersOf(companyId, TALLY_SALES_KIND, rest)) out.set(orderId, n.number);
    return out;
  }

  /** The run of one hour slot: one cursor per source. */
  run(slot: string): CursorRunSpec<CatchUpCursor> {
    return {
      kind: 'cursors',
      runKey: slot,
      initial: () => CATCH_UP_SOURCES.map((source) => ({ source })),
      step: async (tx, cursor, limit) => {
        const { filled, ...step } = await catchUpStep(tx as unknown as Tx, this.numbers, (c, ids) => this.saleNumbers(c, ids), cursor, limit);
        if (filled) this.logger.log(`Tally number catch-up ${slot} ${cursor.source}: the invoice number of ${filled} sale(s) copied`);
        return step;
      },
      // status(): how long the hour's run has been due and not finished
      lag: async () => new Date(startOfBusinessDay(slot.slice(0, 10)).getTime() + Number(slot.slice(11, 13)) * 3_600_000),
    };
  }

  /** The latest runs, as the runner reports them. */
  status(limit: number) {
    return this.runner.status([this.run(catchUpSlot())], limit);
  }

  /** The house park alert: the log line, and the event through the outbox in the alert's transaction. */
  private async alert(event: ParkEvent, tx: JobTx) {
    this.logger.error(`ALERT ${event.job} ${event.kind} ${event.key} parked at ${event.parkedAt} (${event.errorCode})`);
    const message = jobParkedMessage(SERVICE_NAME, event);
    await this.outbox.add(tx as unknown as Prisma.TransactionClient, { topic: message.topic, key: message.key, headers: { ...message.headers }, value: { ...message.value } });
  }
}
