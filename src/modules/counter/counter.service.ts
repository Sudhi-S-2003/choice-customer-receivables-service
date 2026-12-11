import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
  Logger,
} from '@nestjs/common';
import { CashHandover, OfficeCashKind, PaymentComponent, Prisma, Receipt, TenderMode } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { CrewTrip, LogisticsReaderService } from '../../infrastructure/readers/logistics-reader.service';
import { OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { ProcurementReaderService } from '../../infrastructure/readers/procurement-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import {
  OpenCounterDto,
  DriverHandoverDto,
  CollectorHandoverDto,
  CloseCounterDto,
  DenominationMap,
} from './dto/counter.dto';
import {
  CASH_CUSTODY,
  COUNTER_RULES,
  CUSTOMER_AUDIT_ACTIONS,
  ERROR_CODES,
  HANDOVER_SOURCE,
  KAFKA_EVENTS,
  KAFKA_TOPICS,
  RECEIPT_CONTEXT,
} from '../../common/constants/business.constants';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { dec, formatInr, sumDenominations, toNumber, ZERO } from '../../common/utils/money.util';
import { NUMBER_PENDING_TEXT } from '../../common/utils/voucher-number.util';
import { addDays, businessToday, fromDbDate, startOfBusinessDay, toDbDate } from '../../common/utils/date.util';
import { holdOpenCounterDay, lockCounterDayForClose } from './counter-day';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { BOOK_TX_OPTIONS, OfficeCashBookService } from '../office-cash/office-cash-book.service';
import { countOf } from '../../common/utils/plural.util';
import { inChunks } from '../../common/dto/bounded-list';

const COUNTER_ID = COUNTER_RULES.DEFAULT_COUNTER_ID;
// Cash a handover brings to the drawer once today's counter is closed (assertNotClosedToday, holdOpenCounterDay)
const CLOSED_FOR_HANDOVER = "Today's counter is already closed; receive this cash in tomorrow's drawer.";
const HISTORY_DAYS = 14;
const PETTY_TODAY_ROWS = 200;
const TRIP_CLOSED = 'TRIP_CLOSED';
const OUT_FOR_DELIVERY = 'OUT_FOR_DELIVERY';

interface DayTotals {
  salesCash: Prisma.Decimal;
  collectionsCash: Prisma.Decimal;
  driverCash: Prisma.Decimal;
}

export interface TripCheque {
  receiptId: string;
  receiptNo: string | null; // Nullable with the number column (0.2.0 piece 13); still minted at save
  orderId: string | null;
  number: string;
  bankName: string;
  chequeDate: string;
  amount: number;
  photoUrl: string;
}

type StaffRef = { id: string; fullName: string };

/**
 * A trip as GET /counter/day and GET /counter/my-cash show it. Always a whole object, never null in a list:
 *   status      the trip's status in logistics. A handover's trip that the logistics view no longer finds is TRIP_CLOSED, because
 *               cash is received only after the trip closes and a closed trip does not reopen.
 *   closedAt    when the trip closed (ISO, UTC). Null while it is on the road, or for a trip the logistics view no longer finds.
 *   routeName, vehicle.regNumber   null only for a trip the logistics view no longer finds.
 *   collectorId, collector         null when the billing counter collects the trip's cash itself.
 *   cashCollected, cheques         from this service's own delivery receipts of the trip, so always known.
 */
export interface CounterTripView {
  id: string;
  tripNumber: string;
  status: string;
  closedAt: string | null;
  routeName: string | null;
  vehicle: { regNumber: string | null };
  driverId: string;
  driver: StaffRef;
  collectorId: string | null;
  collector: StaffRef | null;
  cashCollected: number;
  cheques: TripCheque[];
  chequeTotal: number;
}

/**
 * GET /counter/my-cash driverTrips: the caller's own trips as the driver, newest first, for the run sheet. A trip is listed when
 * the caller took cash or a cheque on it: every such trip of the last MY_TRIP_DAYS days, and an older one while they still hold
 * its cash. Null only where the value is not known:
 *   tripNumber, status   null only when the logistics view no longer finds the trip (a handover still gives its number, and
 *                        TRIP_CLOSED, since cash is received only after a trip closes).
 *   closedAt             null while the trip is on the road, or when the logistics view no longer finds it.
 *   cashCollected        cash on the caller's delivery receipts of the trip; cashHeld, the part still with them.
 *   handedOver           true once the counter, or the trip's named collector, received the trip's cash and cheques.
 *   handover             who received it and when; null until handedOver. toCollector: a named collector received it and holds it
 *                        for billing; billingAt is when billing received it (at once at the counter), null while the collector holds it.
 */
export interface DriverTripCash {
  tripId: string;
  tripNumber: string | null;
  status: string | null;
  closedAt: string | null;
  cashCollected: number;
  cashHeld: number;
  chequeCount: number;
  chequeTotal: number;
  handedOver: boolean;
  handover: {
    id: string;
    receivedAt: string;
    receivedBy: StaffRef;
    amount: number;
    toCollector: boolean;
    billingAt: string | null;
    billingReceivedBy: StaffRef | null;
  } | null;
}

/** How far back the run sheet's trips go, and how many it lists at most (newest first). A trip whose cash is still held is listed however old. */
const MY_TRIP_DAYS = 14;
const MY_TRIP_MAX = 50;
const MY_TRIP_RECEIPTS = 1000;
/** A counter day's own lists: its cash receipts, the handovers billing received that day, and the cash collectors still hold. */
const DAY_ROWS = 1000;
/** The trips whose driver still holds cash or cheques, in one book: open work. */
const MAX_HELD_TRIPS = 1000;

const nonZero = (d: DenominationMap) => Object.fromEntries(Object.entries(d).filter(([, n]) => n > 0));
const shortName = (name: string | undefined, fallback: string) => name?.split(' (')[0] ?? fallback;

/** "20 × ₹100, 20 × ₹50": largest note first. */
const denominationText = (d: DenominationMap) =>
  Object.entries(d)
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => Number(b) - Number(a))
    .map(([note, n]) => `${n} × ₹${note}`)
    .join(', ');

/**
 * Counter closing and driver cash (blueprint Module H), one counter day per company. The change float is kept out of the
 * books: Expected = counter cash sales + old-bill collection cash + driver cash billing received − cash paid to suppliers;
 * To office = counted cash, which moves into the office cash book. Petty cash draws on that book, not on the drawer.
 * A trip's collector, billing by default, receives the driver's cash; a named collector holds it until billing confirms
 * receipt, and only then does it count. Cheques travel with the cash but are never cash.
 */
@Injectable()
export class CounterService {
  private readonly logger = new Logger(CounterService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly settings: ComplianceSettingsReaderService,
    private readonly logistics: LogisticsReaderService,
    private readonly orders: OrderReaderService,
    private readonly procurement: ProcurementReaderService,
    private readonly staff: StaffReaderService,
    private readonly officeCash: OfficeCashBookService,
  ) {}

  async getDay(companyId: string, date?: string) {
    const day = date ?? businessToday();
    const dbDate = toDbDate(day);
    const key = { companyId_date_counterId: { companyId, date: dbDate, counterId: COUNTER_ID } };
    const start = startOfBusinessDay(day);
    const end = startOfBusinessDay(addDays(day, 1));

    const [opening, closing, totals, supplierLines, receipts, handovers, fromCollectors, history, withDrivers, officeCash, pettyToday] = await Promise.all([
      this.prisma.counterOpening.findUnique({ where: key }),
      this.prisma.counterClosing.findUnique({ where: key }),
      this.computeDayTotals(companyId, day),
      this.supplierCashLines(companyId, day),
      this.prisma.receipt.findMany({
        // A receipt brought in from Tally (custody OFFICE) put its cash straight into office cash, never into the drawer. One reversed
        // while its cash was in the drawer or with the collector (custody REVERSED, 0.2.0 piece 13a) gave it back: out of the day's
        // figures, so out of the receipts counted beside them. Reversed after its day closed, it keeps its custody and stays, as the
        // closing counted it (its cash came back out of office cash)
        where: { companyId, context: { not: RECEIPT_CONTEXT.DELIVERY }, cashCustody: { notIn: [CASH_CUSTODY.OFFICE, CASH_CUSTODY.REVERSED] }, cashAmount: { gt: 0 }, createdAt: { gte: start, lt: end } },
        include: { customer: { select: { id: true, name: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: DAY_ROWS,
      }),
      this.prisma.cashHandover.findMany({
        where: { companyId, sourceType: HANDOVER_SOURCE.DRIVER_TRIP, billingAt: { gte: start, lt: end } },
        orderBy: [{ billingAt: 'asc' }, { id: 'asc' }],
        take: DAY_ROWS,
      }),
      this.prisma.cashHandover.findMany({
        where: { companyId, sourceType: HANDOVER_SOURCE.DRIVER_TRIP, collectorId: { not: null }, billingAt: null },
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        take: DAY_ROWS,
      }),
      this.prisma.counterClosing.findMany({
        where: { companyId },
        orderBy: [{ date: 'desc' }, { id: 'asc' }],
        take: HISTORY_DAYS,
      }),
      this.tripsWithDriverCash(companyId),
      this.officeCash.balance(this.prisma, companyId),
      this.prisma.officeCashEntry.findMany({
        where: { companyId, kind: OfficeCashKind.PETTY_CASH, date: dbDate, reversesEntryId: null },
        orderBy: [{ at: 'asc' }, { seq: 'asc' }],
        take: PETTY_TODAY_ROWS,
      }),
    ]);
    // The float this day was opened with; before opening, the float that opening has to count
    const changeFloat = opening ? opening.changeFloat : (await this.settings.getSettings(companyId)).changeFloat;

    const supplierCash = supplierLines.reduce((acc, e) => acc.plus(dec(e.amount)), ZERO);
    // A closed day keeps the figure it closed on. Petty cash draws on office cash, so it is not in the expected figure
    const expectedCash = closing ? closing.expectedCash : totals.salesCash.plus(totals.collectionsCash).plus(totals.driverCash).minus(supplierCash);

    const orderRefs = await this.orders.ordersOf(receipts.map((r) => r.orderId ?? ''));
    const handoverRows = [...handovers, ...fromCollectors];
    const handoverTrips = await this.handoverTripViews(companyId, handoverRows);
    const views = await this.tripViews(companyId, withDrivers);
    const viewOf = (t: CrewTrip) => views.get(t.id)!;
    const names = await this.staff.namesOf(handoverRows.flatMap((h) => [h.driverId ?? '', h.collectorId ?? '', h.receivedBy, h.billingReceivedBy ?? '']));

    return {
      date: day,
      counterId: COUNTER_ID,
      isOpen: !!opening && !closing,
      changeFloat: toNumber(changeFloat),
      opening: opening
        ? {
            id: opening.id,
            date: day,
            counterId: opening.counterId,
            changeFloat: toNumber(opening.changeFloat),
            denominations: opening.denominations,
            openedBy: opening.openedBy,
            openedAt: opening.openedAt.toISOString(),
          }
        : null,
      cashSales: toNumber(totals.salesCash),
      cashCollections: toNumber(totals.collectionsCash),
      driverCash: toNumber(totals.driverCash),
      supplierPayments: supplierLines,
      supplierCash: toNumber(supplierCash),
      expectedCash: toNumber(expectedCash),
      receipts: receipts.map((r) => ({
        id: r.id,
        receiptNo: r.receiptNo,
        context: r.context,
        total: toNumber(r.total),
        change: toNumber(r.change),
        cash: toNumber(r.cashAmount),
        customerId: r.customerId,
        customer: r.customer,
        orderId: r.orderId,
        invoiceNo: r.orderId ? orderRefs.get(r.orderId)?.invoiceNo ?? null : null,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
      })),
      handovers: handovers.map((h) => this.handoverView(h, handoverTrips, names)),
      // Closed trips collected by the counter itself: billing receives the driver's cash (and cheques) now
      pendingHandovers: withDrivers.filter((t) => t.status === TRIP_CLOSED && !t.collectorId).map(viewOf),
      // Closed trips whose named collector has not received the driver's cash yet (for information)
      awaitingCollector: withDrivers.filter((t) => t.status === TRIP_CLOSED && t.collectorId).map(viewOf),
      // Trips still on the road with cash already collected
      onRoad: withDrivers.filter((t) => t.status === OUT_FOR_DELIVERY).map(viewOf),
      // Cash a collector received from a driver and still holds: billing confirms receipt from them
      fromCollectors: fromCollectors.map((h) => this.handoverView(h, handoverTrips, names)),
      closed: !!closing,
      closing: closing ? this.closingView(closing, day) : null,
      // What the office holds now, and the day's petty vouchers that drew on it
      officeCash: toNumber(officeCash),
      pettyToday: pettyToday.map((e) => ({ id: e.id, ref: e.ref, narration: e.narration, amount: toNumber(e.cashOut) })),
      history: history.map((c) => this.closingView(c, fromDbDate(c.date))),
    };
  }

  /** Billing counts the change float by denomination; it must total the float exactly. */
  async openCounter(companyId: string, user: RequestUser, dto: OpenCounterDto) {
    this.assertBilling(user, 'Only billing opens the counter.');
    const today = businessToday();
    const day = dto.date ?? today;
    if (day > today) {
      throw new BadRequestException({ error: ERROR_CODES.FUTURE_DATE, message: 'Cannot open a day that has not happened yet.' });
    }
    const dbDate = toDbDate(day);
    const key = { companyId_date_counterId: { companyId, date: dbDate, counterId: COUNTER_ID } };

    const [existing, closed] = await Promise.all([
      this.prisma.counterOpening.findUnique({ where: key }),
      this.prisma.counterClosing.findUnique({ where: key, select: { id: true } }),
    ]);
    if (existing) {
      throw new ConflictException({ error: ERROR_CODES.COUNTER_ALREADY_OPEN, message: `The counter for ${day} is already open.` });
    }
    if (closed) {
      throw new ConflictException({ error: ERROR_CODES.COUNTER_ALREADY_CLOSED, message: `The counter for ${day} is already closed.` });
    }
    this.assertValidDenominations(dto.denominations);

    // A change takes effect from the next opening: the day keeps the float it was opened with
    const { changeFloat: float } = await this.settings.getSettings(companyId);
    const counted = sumDenominations(dto.denominations);
    if (!counted.equals(float)) {
      throw new BadRequestException({
        error: ERROR_CODES.COUNTER_FLOAT_MISMATCH,
        message: `The float count is ${formatInr(counted)}; the change float is ${formatInr(float)}. Recount before opening.`,
        details: { countedFloat: toNumber(counted), requiredFloat: toNumber(float) },
      });
    }

    const denominations = nonZero(dto.denominations);
    try {
      const opening = await this.prisma.$transaction(async (tx) => {
        const row = await tx.counterOpening.create({
          data: { companyId, date: dbDate, counterId: COUNTER_ID, changeFloat: float, denominations, openedBy: user.id },
        });
        await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.COUNTER_OPENED, `${day}: change float ${formatInr(float)} counted (${denominationText(denominations)}); kept out of the books`, {
          openingId: row.id,
          closingDate: day,
          opening: true,
          amount: toNumber(float),
        });
        return row;
      });

      return {
        id: opening.id,
        date: day,
        counterId: opening.counterId,
        changeFloat: toNumber(opening.changeFloat),
        denominations: opening.denominations,
        openedBy: opening.openedBy,
        openedAt: opening.openedAt.toISOString(),
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({ error: ERROR_CODES.COUNTER_ALREADY_OPEN, message: `The counter for ${day} is already open.` });
      }
      throw err;
    }
  }

  /**
   * Step 1: the trip's collector receives the driver's cash (and checks the cheques) after the trip closes. For the
   * billing counter this is also billing's receipt, one step; a named collector holds it until billing receives it.
   */
  async receiveDriverHandover(companyId: string, user: RequestUser, dto: DriverHandoverDto) {
    const trip = (await this.logistics.tripsOf(companyId, [dto.tripId])).get(dto.tripId);
    if (!trip) {
      throw new NotFoundException({ error: ERROR_CODES.TRIP_NOT_FOUND, message: `Trip ${dto.tripId} does not exist` });
    }
    const names = await this.staff.namesOf([trip.driverId, trip.collectorId ?? '', user.id]);
    const counter = !trip.collectorId;
    if (trip.collectorId) {
      if (trip.collectorId !== user.id) {
        throw new ForbiddenException({
          error: ERROR_CODES.NOT_THE_COLLECTOR,
          message: `${trip.tripNumber}'s cash goes to ${shortName(names.get(trip.collectorId), trip.collectorId)}, the collector billing chose for this trip.`,
        });
      }
    } else {
      this.assertBilling(user, `${trip.tripNumber}'s cash comes to the billing counter.`);
    }
    if (trip.status !== TRIP_CLOSED) {
      throw new ConflictException({ error: ERROR_CODES.TRIP_OPEN, message: `${trip.tripNumber} is still on the road; close the trip first.` });
    }
    const already = await this.prisma.cashHandover.findUnique({ where: { tripId: trip.id }, select: { id: true } });
    if (already) {
      throw new ConflictException({ error: ERROR_CODES.ALREADY_HANDED_OVER, message: `Cash for ${trip.tripNumber} was already received.` });
    }
    if (counter) await this.assertNotClosedToday(companyId);

    const { cash: expected, cheques } = await this.tripTakings(companyId, trip.id);
    if (expected.lte(0) && cheques.length === 0) {
      throw new BadRequestException({ error: ERROR_CODES.NO_CASH, message: `No cash or cheques were collected on ${trip.tripNumber}.` });
    }
    const amount = dec(dto.amount);
    const diff = amount.minus(expected);
    const note = dto.note?.trim() || null;
    if (!diff.isZero() && !note) {
      throw new BadRequestException({
        error: ERROR_CODES.NOTE_REQUIRED,
        message: `${formatInr(amount)} differs from the ${formatInr(expected)} collected; add a note explaining the difference.`,
      });
    }

    const now = new Date();
    const driver = shortName(names.get(trip.driverId), trip.driverId);
    const me = shortName(names.get(user.id), user.id);
    const chequeText = cheques.length ? `; ${countOf(cheques.length, 'cheque')} ${cheques.map((c) => `${c.number} ${formatInr(c.amount)}`).join(', ')} checked (not cash)` : '';
    const detail = `${driver} handed over ${formatInr(amount)} for ${trip.tripNumber}${counter ? '' : ` to ${me} (collector), who holds it until billing receives it`}${
      !diff.isZero() ? ` — ${diff.lt(0) ? 'short' : 'excess'} ${formatInr(diff.abs())}: ${note}` : ''
    }${chequeText}`;

    try {
      const handover = await this.prisma.$transaction(async (tx) => {
        // Cash into the drawer only while today's counter is open, never across its close (0.2.0 F11)
        if (counter) await holdOpenCounterDay(tx, companyId, CLOSED_FOR_HANDOVER);
        const row = await tx.cashHandover.create({
          data: {
            companyId,
            sourceType: HANDOVER_SOURCE.DRIVER_TRIP,
            tripId: trip.id,
            tripNumber: trip.tripNumber,
            driverId: trip.driverId,
            collectorId: trip.collectorId,
            expected,
            amount,
            note,
            receivedBy: user.id,
            receivedAt: now,
            billingAmount: counter ? amount : null,
            billingNote: counter ? note : null,
            billingReceivedBy: counter ? user.id : null,
            billingAt: counter ? now : null,
          },
        });
        await tx.receipt.updateMany({
          where: { companyId, tripId: trip.id, context: RECEIPT_CONTEXT.DELIVERY, cashCustody: CASH_CUSTODY.HELD },
          data: { cashCustody: CASH_CUSTODY.HANDED_OVER, handoverId: row.id },
        });
        await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.CASH_HANDOVER, detail, {
          tripId: trip.id,
          collectorId: trip.collectorId,
          amount: toNumber(amount),
        });
        return row;
      });
      return this.handoverRow(handover);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({ error: ERROR_CODES.ALREADY_HANDED_OVER, message: `Cash for ${trip.tripNumber} was already received.` });
      }
      throw err;
    }
  }

  /** Step 2: billing confirms the cash a trip's collector hands over. Extra: a field collector's old-bill cash, by receipts. */
  async receiveCollectorHandover(companyId: string, user: RequestUser, dto: CollectorHandoverDto) {
    this.assertBilling(user, 'Only billing receives cash from a collector.');
    return dto.tripId ? this.receiveFromTripCollector(companyId, user, dto.tripId, dto) : this.receiveFromFieldCollector(companyId, user, dto);
  }

  private async receiveFromTripCollector(companyId: string, user: RequestUser, tripId: string, dto: CollectorHandoverDto) {
    const h = await this.prisma.cashHandover.findFirst({ where: { tripId, companyId } });
    if (!h) {
      throw new NotFoundException({ error: ERROR_CODES.TRIP_NOT_FOUND, message: `Collector cash for trip ${tripId} does not exist` });
    }
    const trip = h.tripNumber ?? tripId;
    if (!h.collectorId) {
      throw new ConflictException({ error: ERROR_CODES.NO_COLLECTOR, message: `${trip}'s cash was received at the counter directly.` });
    }
    const names = await this.staff.namesOf([h.collectorId, h.driverId ?? '']);
    const collector = shortName(names.get(h.collectorId), h.collectorId);
    if (h.billingAt) {
      throw new ConflictException({ error: ERROR_CODES.ALREADY_HANDED_OVER, message: `Billing already received ${trip}'s cash from ${collector}.` });
    }
    await this.assertNotClosedToday(companyId);

    const amount = dec(dto.amount);
    const diff = amount.minus(h.amount);
    const note = dto.note?.trim() || null;
    if (!diff.isZero() && !note) {
      throw new BadRequestException({
        error: ERROR_CODES.NOTE_REQUIRED,
        message: `${formatInr(amount)} differs from the ${formatInr(h.amount)} ${collector} received from the driver; add a note explaining the difference.`,
      });
    }
    const { cheques } = await this.tripTakings(companyId, tripId);
    const driver = shortName(names.get(h.driverId ?? ''), h.driverId ?? 'the driver');

    const updated = await this.prisma.$transaction(async (tx) => {
      await holdOpenCounterDay(tx, companyId, CLOSED_FOR_HANDOVER);
      const res = await tx.cashHandover.updateMany({
        where: { id: h.id, billingAt: null },
        data: { billingAmount: amount, billingNote: note, billingReceivedBy: user.id, billingAt: new Date() },
      });
      if (res.count !== 1) {
        throw new ConflictException({ error: ERROR_CODES.ALREADY_HANDED_OVER, message: `Billing already received ${trip}'s cash from ${collector}.` });
      }
      await this.audit(
        tx,
        companyId,
        user,
        CUSTOMER_AUDIT_ACTIONS.COLLECTOR_CASH_RECEIVED,
        `${collector} handed ${formatInr(amount)} to billing for ${trip} (collected from ${driver})${
          !diff.isZero() ? ` — ${diff.lt(0) ? 'short' : 'excess'} ${formatInr(diff.abs())}: ${note}` : ''
        }${cheques.length ? `; ${countOf(cheques.length, 'cheque')} passed on` : ''}`,
        { tripId, collectorId: h.collectorId, amount: toNumber(amount) },
      );
      return tx.cashHandover.findUniqueOrThrow({ where: { id: h.id } });
    });
    return this.handoverRow(updated);
  }

  private async receiveFromFieldCollector(companyId: string, user: RequestUser, dto: CollectorHandoverDto) {
    const collectorId = dto.collectorId!;
    const receiptIds = dto.receiptIds ?? [];
    const amount = dec(dto.amount);
    const note = dto.note?.trim() || null;
    return this.prisma.$transaction(async (tx) => {
      await holdOpenCounterDay(tx, companyId, CLOSED_FOR_HANDOVER);
      // Up to 5,000 receipts (CollectorHandoverDto): MAX_BINDS of them a statement
      const receipts = await inChunks(receiptIds, (ids) =>
        tx.receipt.findMany({
          // A receipt whose reversal waits for Tally (0.2.0 piece 13a) stays with the collector until Tally answers
          where: { id: { in: ids }, companyId, createdBy: collectorId, cashCustody: CASH_CUSTODY.HELD, tallyRequest: null },
          select: { id: true, cashAmount: true },
          take: ids.length,
        }),
      );
      if (receipts.length !== receiptIds.length) {
        const valid = new Set(receipts.map((r) => r.id));
        throw new UnprocessableEntityException({
          error: ERROR_CODES.INVALID_HANDOVER_RECEIPTS,
          message: 'Some receipts are not held by this collector or were already handed over',
          details: { invalidReceiptIds: receiptIds.filter((id) => !valid.has(id)) },
        });
      }
      const expected = receipts.reduce((acc, r) => acc.plus(r.cashAmount), ZERO);
      const now = new Date();
      const handover = await tx.cashHandover.create({
        data: {
          companyId,
          sourceType: HANDOVER_SOURCE.FIELD_COLLECTOR,
          collectorId,
          expected,
          amount,
          receiptIds,
          note,
          receivedBy: user.id,
          receivedAt: now,
          billingAmount: amount,
          billingNote: note,
          billingReceivedBy: user.id,
          billingAt: now,
        },
      });

      // Guarded on custody so a concurrent handover of the same receipts cannot double-count
      const updated = await inChunks(receiptIds, async (ids) => [
        await tx.receipt.updateMany({
          where: { id: { in: ids }, cashCustody: CASH_CUSTODY.HELD, tallyRequest: null },
          data: { cashCustody: CASH_CUSTODY.HANDED_OVER, handoverId: handover.id },
        }),
      ]);
      if (updated.reduce((n, u) => n + u.count, 0) !== receiptIds.length) {
        throw new ConflictException({
          error: ERROR_CODES.INVALID_HANDOVER_RECEIPTS,
          message: 'Receipts were handed over concurrently; retry the handover',
        });
      }
      await this.audit(tx, companyId, user, CUSTOMER_AUDIT_ACTIONS.COLLECTOR_CASH_RECEIVED, `Field collections of ${formatInr(amount)} handed to billing (${countOf(receiptIds.length, 'receipt')})${note ? `: ${note}` : ''}`, {
        collectorId,
        amount: toNumber(amount),
      });
      return this.handoverRow(handover);
    });
  }

  /**
   * A person's own screen: drivers' cash to receive, trips on the road, cash they hold for billing, what they hold themselves,
   * and (driverTrips) each of their own trips as the driver with whether its cash is handed over. Every trip in toReceive, onRoad
   * and holding is a whole CounterTripView, closedAt included: the lists are built from the trips already read, so none is null.
   */
  async getMyCash(companyId: string, userId: string) {
    const where: Prisma.ReceiptWhereInput = {
      companyId,
      createdBy: userId,
      cashCustody: CASH_CUSTODY.HELD,
      cashAmount: { gt: 0 },
    };

    const [summary, receipts, holding, withDrivers, trips, driverTrips] = await Promise.all([
      this.prisma.receipt.aggregate({ where, _sum: { cashAmount: true }, _count: { _all: true } }),
      this.prisma.receipt.findMany({ where, select: { id: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100 }),
      this.prisma.cashHandover.findMany({
        where: { companyId, sourceType: HANDOVER_SOURCE.DRIVER_TRIP, collectorId: userId, billingAt: null },
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        take: DAY_ROWS,
      }),
      this.tripsWithDriverCash(companyId),
      this.logistics.countCollectorTrips(companyId, userId),
      this.driverTrips(companyId, userId),
    ]);
    const mine = withDrivers.filter((t) => t.collectorId === userId);
    const [views, holdingTrips] = await Promise.all([this.tripViews(companyId, mine), this.handoverTripViews(companyId, holding)]);
    const names = await this.staff.namesOf(holding.flatMap((h) => [h.driverId ?? '', h.collectorId ?? '']));
    const viewOf = (t: CrewTrip) => views.get(t.id)!;

    return {
      userId,
      toReceive: mine.filter((t) => t.status === TRIP_CLOSED).map(viewOf),
      onRoad: mine.filter((t) => t.status === OUT_FOR_DELIVERY).map(viewOf),
      holding: holding.map((h) => this.handoverView(h, holdingTrips, names)),
      // The trips naming the caller as collector, counted to 1,000 at most (0.2.0 Q10); tripsCapped: there are more
      trips: trips.count,
      tripsCapped: trips.capped,
      unhandedAmount: toNumber(summary._sum.cashAmount),
      receiptCount: summary._count._all,
      receipts: receipts.map((r) => r.id),
      driverTrips,
    };
  }

  /**
   * The caller's own trips as the driver (DriverTripCash), newest first: from their delivery receipts, which they took
   * (createdBy) as the trip's driver, and the trip's handover. A trip with only UPI, card or bank tenders has nothing to hand
   * over, so it is left out.
   */
  private async driverTrips(companyId: string, userId: string): Promise<DriverTripCash[]> {
    const since = new Date(Date.now() - MY_TRIP_DAYS * 24 * 60 * 60 * 1000);
    // Two reads, each a range of its own index: the last days' on (createdBy, createdAt), and what is still held from before them on
    // (createdBy, cashCustody). An OR of the two could be read as everything the driver ever took
    const readTaken = (where: Prisma.ReceiptWhereInput) =>
      this.prisma.receipt.findMany({
        where: { companyId, createdBy: userId, context: RECEIPT_CONTEXT.DELIVERY, tripId: { not: null }, ...where },
        select: { tripId: true, cashAmount: true, cashCustody: true, components: { where: { mode: TenderMode.CHEQUE }, select: { amount: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: MY_TRIP_RECEIPTS,
      });
    const [recent, heldBefore] = await Promise.all([readTaken({ createdAt: { gte: since } }), readTaken({ cashCustody: CASH_CUSTODY.HELD, createdAt: { lt: since } })]);
    const taken = [...recent, ...heldBefore];

    // Newest trip first: the order its newest receipt came in
    const byTrip = new Map<string, { cash: Prisma.Decimal; held: Prisma.Decimal; cheques: number; chequeTotal: Prisma.Decimal }>();
    for (const r of taken) {
      const t = byTrip.get(r.tripId!) ?? { cash: ZERO, held: ZERO, cheques: 0, chequeTotal: ZERO };
      t.cash = t.cash.plus(r.cashAmount);
      if (r.cashCustody === CASH_CUSTODY.HELD) t.held = t.held.plus(r.cashAmount);
      for (const c of r.components ?? []) {
        t.cheques += 1;
        t.chequeTotal = t.chequeTotal.plus(c.amount);
      }
      byTrip.set(r.tripId!, t);
    }
    const tripIds = [...byTrip.entries()]
      .filter(([, t]) => t.cash.gt(0) || t.cheques > 0)
      .map(([id]) => id)
      .slice(0, MY_TRIP_MAX);
    if (tripIds.length === 0) return [];

    const [found, handovers] = await Promise.all([
      this.logistics.tripsOf(companyId, tripIds),
      this.prisma.cashHandover.findMany({ where: { companyId, tripId: { in: tripIds } }, take: MY_TRIP_MAX }),
    ]);
    const handoverOf = new Map(handovers.map((h) => [h.tripId as string, h]));
    const names = await this.staff.namesOf(handovers.flatMap((h) => [h.receivedBy, h.billingReceivedBy ?? '']));
    const person = (id: string): StaffRef => ({ id, fullName: names.get(id) ?? id });

    return tripIds.map((tripId) => {
      const t = byTrip.get(tripId)!;
      const trip = found.get(tripId);
      const h = handoverOf.get(tripId);
      return {
        tripId,
        tripNumber: trip?.tripNumber ?? h?.tripNumber ?? null,
        status: trip?.status ?? (h ? TRIP_CLOSED : null),
        closedAt: trip?.closedAt?.toISOString() ?? null,
        cashCollected: toNumber(t.cash),
        cashHeld: toNumber(t.held),
        chequeCount: t.cheques,
        chequeTotal: toNumber(t.chequeTotal),
        handedOver: !!h,
        handover: h
          ? {
              id: h.id,
              receivedAt: h.receivedAt.toISOString(),
              receivedBy: person(h.receivedBy),
              amount: toNumber(h.amount),
              toCollector: h.collectorId !== null,
              billingAt: h.billingAt?.toISOString() ?? null,
              billingReceivedBy: h.billingReceivedBy ? person(h.billingReceivedBy) : null,
            }
          : null,
      };
    });
  }

  /**
   * One closing per business day, after the opening float count. The clerk sets the float aside by denomination and
   * counts the rest as collected cash; a variance needs an explanation. All the collected cash moves to the office cash
   * book in the closing's transaction. A backdated closing keeps its date on the line, and its place in posting order.
   */
  async closeCounter(companyId: string, user: RequestUser, dto: CloseCounterDto) {
    this.assertBilling(user, 'Only billing closes the counter.');
    const today = businessToday();
    const day = dto.date ?? today;
    if (day > today) {
      throw new BadRequestException({ error: ERROR_CODES.FUTURE_DATE, message: 'Cannot close a day that has not happened yet.' });
    }
    const key = { companyId_date_counterId: { companyId, date: toDbDate(day), counterId: COUNTER_ID } };
    const already = await this.prisma.counterClosing.findUnique({ where: key, select: { id: true } });
    if (already) {
      throw new ConflictException({ error: ERROR_CODES.COUNTER_ALREADY_CLOSED, message: `The counter for ${day} is already closed.` });
    }
    this.assertValidDenominations(dto.denominations);
    this.assertValidDenominations(dto.floatDenominations);

    const opening = await this.prisma.counterOpening.findUnique({ where: key });
    if (!opening) {
      const { changeFloat } = await this.settings.getSettings(companyId);
      throw new ConflictException({
        error: ERROR_CODES.COUNTER_NOT_OPEN,
        message: `Count the ${formatInr(changeFloat)} change float to open the counter for ${day} first.`,
      });
    }
    const floatCounted = sumDenominations(dto.floatDenominations);
    if (!floatCounted.equals(opening.changeFloat)) {
      throw new BadRequestException({
        error: ERROR_CODES.COUNTER_FLOAT_MISMATCH,
        message: `Set aside exactly the ${formatInr(opening.changeFloat)} change float; ${formatInr(floatCounted)} is counted as float.`,
        details: { countedFloat: toNumber(floatCounted), requiredFloat: toNumber(opening.changeFloat) },
      });
    }

    // Read before the transaction: procurement's database. The day's cash supplier payments left the drawer: lines the closing
    // adds, labelled with their vouchers. Other expenses are petty cash vouchers, paid from office cash, so they are not on it.
    const expenses = await this.supplierCashLines(companyId, day);
    const supplierCash = expenses.reduce((acc, e) => acc.plus(dec(e.amount)), ZERO);
    const countedCash = sumDenominations(dto.denominations);
    const notes = dto.notes?.trim() || null;

    let closing;
    try {
      closing = await this.prisma.$transaction(async (tx) => {
        // The day alone (0.2.0 F11): cash being recorded commits first and is summed here; cash after this waits, then is
        // refused. So the day is summed inside this transaction, never before it
        await lockCounterDayForClose(tx, companyId, day);
        if (await tx.counterClosing.findUnique({ where: key, select: { id: true } })) {
          throw new ConflictException({ error: ERROR_CODES.COUNTER_ALREADY_CLOSED, message: `The counter for ${day} is already closed.` });
        }
        const totals = await this.computeDayTotals(companyId, day, tx);
        const expectedCash = totals.salesCash.plus(totals.collectionsCash).plus(totals.driverCash).minus(supplierCash);
        const variance = countedCash.minus(expectedCash);
        if (!variance.isZero() && !notes) {
          throw new BadRequestException({
            error: ERROR_CODES.NOTE_REQUIRED,
            message: `Collected cash is ${variance.lt(0) ? 'short' : 'in excess'} by ${formatInr(variance.abs())}; add a closing note before submitting.`,
          });
        }
        const created = await tx.counterClosing.create({
          data: {
            companyId,
            date: toDbDate(day),
            counterId: COUNTER_ID,
            closedBy: user.id,
            changeFloat: opening.changeFloat,
            floatDenominations: nonZero(dto.floatDenominations),
            cashSales: totals.salesCash,
            cashCollections: totals.collectionsCash,
            driverCash: totals.driverCash,
            expenses,
            expectedCash,
            denominations: nonZero(dto.denominations),
            countedCash,
            variance,
            cashToOffice: countedCash,
            notes,
          },
        });
        const refs = { closingId: created.id, closingDate: day };
        const inOffice = countedCash.gt(0)
          ? (
              await this.officeCash.receive(tx, {
                companyId,
                kind: OfficeCashKind.COUNTER_CLOSING,
                ref: day,
                amount: countedCash,
                date: day,
                narration: `Counter closing ${day}: counted collected cash`,
                actorId: user.id,
                closingId: created.id,
              })
            ).balance
          : await this.officeCash.balance(tx, companyId);
        await this.audit(
          tx,
          companyId,
          user,
          CUSTOMER_AUDIT_ACTIONS.COUNTER_CLOSED,
          `${day}: expected ${formatInr(expectedCash)}, counted ${formatInr(countedCash)}; ${formatInr(countedCash)} moved to office cash (now ${formatInr(inOffice)}); change float ${formatInr(opening.changeFloat)} set aside (not in the books)`,
          refs,
        );
        if (!variance.isZero()) {
          await this.audit(
            tx,
            companyId,
            user,
            CUSTOMER_AUDIT_ACTIONS.CASH_VARIANCE,
            `${variance.lt(0) ? 'Shortage' : 'Excess'} of ${formatInr(variance.abs())} in collected cash at ${COUNTER_ID} on ${day} — ${notes}`,
            refs,
          );
        }

        await this.outbox.add(tx, {
          topic: KAFKA_TOPICS.RECEIVABLE_EVENTS,
          key: created.id,
          headers: { eventType: KAFKA_EVENTS.COUNTER_CLOSED },
          value: {
            eventType: KAFKA_EVENTS.COUNTER_CLOSED,
            closingId: created.id,
            companyId,
            date: day,
            expectedCash: toNumber(created.expectedCash),
            countedCash: toNumber(created.countedCash),
            variance: toNumber(created.variance),
            cashToOffice: toNumber(created.cashToOffice),
            closedBy: created.closedBy,
            timestamp: created.closedAt.toISOString(),
          },
        });

        return created;
      }, BOOK_TX_OPTIONS);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({ error: ERROR_CODES.COUNTER_ALREADY_CLOSED, message: `The counter for ${day} is already closed.` });
      }
      throw err;
    }

    if (!dec(closing.variance).isZero()) {
      this.logger.warn(`Counter ${day} of ${companyId} closed with variance ${formatInr(dec(closing.variance))} by ${user.id}`);
    }
    return this.closingView(closing, day);
  }

  private closingView(c: Prisma.CounterClosingGetPayload<object>, date: string) {
    return {
      id: c.id,
      date,
      counterId: c.counterId,
      changeFloat: toNumber(c.changeFloat),
      floatDenominations: c.floatDenominations,
      cashSales: toNumber(c.cashSales),
      cashCollections: toNumber(c.cashCollections),
      driverCash: toNumber(c.driverCash),
      expenses: c.expenses,
      expectedCash: toNumber(c.expectedCash),
      denominations: c.denominations,
      countedCash: toNumber(c.countedCash),
      variance: toNumber(c.variance),
      cashToOffice: toNumber(c.cashToOffice),
      notes: c.notes,
      closedBy: c.closedBy,
      closedAt: c.closedAt.toISOString(),
    };
  }

  private handoverRow(h: CashHandover) {
    return {
      id: h.id,
      sourceType: h.sourceType,
      tripId: h.tripId,
      tripNumber: h.tripNumber,
      driverId: h.driverId,
      collectorId: h.collectorId,
      expected: h.expected === null ? null : toNumber(h.expected),
      amount: toNumber(h.amount),
      variance: h.expected === null ? null : toNumber(h.amount.minus(h.expected)),
      note: h.note,
      receivedBy: h.receivedBy,
      at: h.receivedAt.toISOString(),
      billingAmount: h.billingAmount === null ? null : toNumber(h.billingAmount),
      billingNote: h.billingNote,
      billingReceivedBy: h.billingReceivedBy,
      billingAt: h.billingAt?.toISOString() ?? null,
    };
  }

  /** trip: the driver's trip, always a whole CounterTripView (handoverTripViews); null only for a field collector's cash, which has no trip. */
  private handoverView(h: CashHandover, trips: Map<string, CounterTripView>, names: Map<string, string>) {
    const person = (id: string | null) => (id ? { id, fullName: names.get(id) ?? id } : null);
    return {
      ...this.handoverRow(h),
      trip: h.tripId ? trips.get(h.tripId) ?? null : null,
      driver: person(h.driverId),
      collector: person(h.collectorId),
    };
  }

  /** Billing's own act: the supervisor's wildcard does not stand in for it, as the demo's role check. */
  private assertBilling(user: RequestUser, message: string) {
    if (!(user.permissions ?? []).includes(PERMISSIONS.CASH_DESK_RECONCILE)) {
      throw new ForbiddenException({ error: ERROR_CODES.BILLING_ONLY, message });
    }
  }

  private async assertNotClosedToday(companyId: string) {
    const closed = await this.prisma.counterClosing.findUnique({
      where: { companyId_date_counterId: { companyId, date: toDbDate(businessToday()), counterId: COUNTER_ID } },
      select: { id: true },
    });
    if (closed) {
      throw new ConflictException({
        error: ERROR_CODES.COUNTER_ALREADY_CLOSED,
        message: CLOSED_FOR_HANDOVER,
      });
    }
  }

  private audit(tx: Prisma.TransactionClient, companyId: string, user: RequestUser, action: string, detail: string, refs: Record<string, string | number | boolean | null>) {
    return tx.customerAuditLog.create({
      data: { companyId, action, detail, refs, actorId: user.id, actorRole: user.roleCode ?? 'UNKNOWN' },
    });
  }

  /** Cash and cheques on one trip's delivery receipts. */
  private async tripTakings(companyId: string, tripId: string) {
    return (await this.takingsOf(companyId, [tripId])).get(tripId)!;
  }

  /** The same for each of these trips (open work), read together: their receipts by the tripId index, and of those the cheques alone. */
  private async takingsOf(companyId: string, tripIds: string[]): Promise<Map<string, { cash: Prisma.Decimal; cheques: TripCheque[] }>> {
    const ids = [...new Set(tripIds)];
    const takings = new Map<string, { cash: Prisma.Decimal; cheques: TripCheque[] }>(ids.map((id) => [id, { cash: ZERO, cheques: [] }]));
    const [cash, cheques] = await Promise.all([
      inChunks(ids, (some) => this.prisma.$queryRaw<{ tripId: string; cash: Prisma.Decimal }[]>`
        SELECT r."tripId", SUM(r."cashAmount") AS cash FROM receipts r
         WHERE r."tripId" = ANY(${some}::uuid[]) AND r."companyId" = ${companyId} AND r.context = 'DELIVERY'
         GROUP BY r."tripId"`),
      inChunks(ids, (some) => this.prisma.$queryRaw<(Pick<Receipt, 'receiptNo' | 'orderId'> & Pick<PaymentComponent, 'reference' | 'bankName' | 'chequeDate' | 'amount' | 'photoUrl'> & { tripId: string; receiptId: string })[]>`
        SELECT r."tripId", r.id AS "receiptId", r."receiptNo", r."orderId", p.reference, p."bankName", p."chequeDate", p.amount, p."photoUrl"
          FROM receipts r JOIN payment_components p ON p."receiptId" = r.id AND p.mode = 'CHEQUE'
         WHERE r."tripId" = ANY(${some}::uuid[]) AND r."companyId" = ${companyId} AND r.context = 'DELIVERY'
         ORDER BY r."createdAt", r.id, p.id`),
    ]);
    for (const t of cash) takings.get(t.tripId)!.cash = t.cash;
    for (const c of cheques) {
      takings.get(c.tripId)!.cheques.push({
        receiptId: c.receiptId,
        receiptNo: c.receiptNo,
        orderId: c.orderId,
        number: c.reference ?? '',
        bankName: c.bankName ?? '',
        chequeDate: c.chequeDate ? fromDbDate(c.chequeDate) : '',
        amount: toNumber(c.amount),
        photoUrl: c.photoUrl ?? '',
      });
    }
    return takings;
  }

  /**
   * Closed or on-the-road trips whose driver still has cash or cheques no one has received yet. Only open work is HELD, and only it is
   * in the partial index ("companyId", "tripId"), whose condition is written out. DISTINCT is PostgreSQL's, over that index: Prisma's
   * own reads every row and drops the repeats in memory.
   */
  private async tripsWithDriverCash(companyId: string): Promise<CrewTrip[]> {
    const held = await this.prisma.$queryRaw<{ tripId: string }[]>`
      SELECT DISTINCT r."tripId" FROM receipts r
       WHERE r."companyId" = ${companyId} AND r.context = 'DELIVERY' AND r."cashCustody" = 'HELD' AND r."tripId" IS NOT NULL
         AND (r."cashAmount" > 0 OR EXISTS (SELECT 1 FROM payment_components p WHERE p."receiptId" = r.id AND p.mode = 'CHEQUE'))
       ORDER BY r."tripId" LIMIT ${MAX_HELD_TRIPS}`;
    const trips = await this.logistics.tripsOf(companyId, held.map((r) => r.tripId));
    return [...trips.values()].filter((t) => t.status === OUT_FOR_DELIVERY || t.status === TRIP_CLOSED);
  }

  /**
   * Views of trips already read from logistics, keyed by id: built from those rows, never read again, so every trip given has a
   * view (a second read could miss one, and the list would carry a null).
   */
  private async tripViews(companyId: string, trips: CrewTrip[]): Promise<Map<string, CounterTripView>> {
    const unique = [...new Map(trips.map((t) => [t.id, t])).values()];
    const [names, takings] = await Promise.all([
      this.staff.namesOf(unique.flatMap((t) => [t.driverId, t.collectorId ?? ''])),
      this.takingsOf(companyId, unique.map((t) => t.id)),
    ]);
    return new Map(
      unique.map((t): [string, CounterTripView] => {
        const { cash, cheques } = takings.get(t.id)!;
        return [
          t.id,
          {
            id: t.id,
            tripNumber: t.tripNumber,
            status: t.status,
            closedAt: t.closedAt?.toISOString() ?? null,
            routeName: t.routeName,
            vehicle: { regNumber: t.vehicleReg },
            driverId: t.driverId,
            driver: { id: t.driverId, fullName: names.get(t.driverId) ?? t.driverId },
            collectorId: t.collectorId,
            collector: t.collectorId ? { id: t.collectorId, fullName: names.get(t.collectorId) ?? t.collectorId } : null,
            cashCollected: toNumber(cash),
            cheques,
            chequeTotal: cheques.reduce((s, c) => s + c.amount, 0),
          },
        ];
      }),
    );
  }

  /**
   * The trips of drivers' handovers. A trip the logistics view no longer finds still gets a whole view, from what the handover
   * recorded: its number, driver and collector, TRIP_CLOSED (cash is received only after a trip closes), and closedAt, route and
   * vehicle null because they are not known. A field collector's handover has no trip.
   */
  private async handoverTripViews(companyId: string, handovers: CashHandover[]): Promise<Map<string, CounterTripView>> {
    const withTrip = handovers.filter((h) => h.tripId);
    const found = await this.logistics.tripsOf(companyId, [...new Set(withTrip.map((h) => h.tripId as string))]);
    const trips = withTrip.map(
      (h): CrewTrip =>
        found.get(h.tripId as string) ?? {
          id: h.tripId as string,
          companyId,
          tripNumber: h.tripNumber ?? (h.tripId as string),
          status: TRIP_CLOSED,
          routeName: null,
          vehicleReg: null,
          // Set on every driver's handover (receiveDriverHandover copies the trip's driver)
          driverId: h.driverId as string,
          collectorId: h.collectorId,
          closedAt: null,
        },
    );
    return this.tripViews(companyId, trips);
  }

  /** The day's cash supplier payments as counter expense lines, labelled with the PAY voucher. */
  private async supplierCashLines(companyId: string, day: string) {
    const payments = await this.procurement.counterPayments(companyId, day);
    return payments.map((p) => ({ note: `Supplier payment ${p.voucherNo ?? NUMBER_PENDING_TEXT} · ${p.supplierName}`, amount: toNumber(p.amount), paymentId: p.paymentId }));
  }

  /**
   * Cash that reached the drawer during a business day. The change float is never included, and neither is cash a driver
   * or collector still holds. Receipts carry the cash kept, change already out of it.
   */
  private async computeDayTotals(companyId: string, day: string, db: Prisma.TransactionClient = this.prisma): Promise<DayTotals> {
    const start = startOfBusinessDay(day);
    const end = startOfBusinessDay(addDays(day, 1));
    const createdAt = { gte: start, lt: end };

    const [sales, deskCollections, collectorHandovers, driverHandovers] = await Promise.all([
      db.receipt.aggregate({
        where: { companyId, context: RECEIPT_CONTEXT.COUNTER, createdAt },
        _sum: { cashAmount: true },
      }),
      db.receipt.aggregate({
        where: { companyId, context: RECEIPT_CONTEXT.COLLECTION, cashCustody: CASH_CUSTODY.DESK, createdAt },
        _sum: { cashAmount: true },
      }),
      db.cashHandover.aggregate({
        where: { companyId, sourceType: HANDOVER_SOURCE.FIELD_COLLECTOR, billingAt: createdAt },
        _sum: { billingAmount: true },
      }),
      db.cashHandover.aggregate({
        where: { companyId, sourceType: HANDOVER_SOURCE.DRIVER_TRIP, billingAt: createdAt },
        _sum: { billingAmount: true },
      }),
    ]);

    return {
      salesCash: dec(sales._sum.cashAmount),
      collectionsCash: dec(deskCollections._sum.cashAmount).plus(dec(collectorHandovers._sum.billingAmount)),
      driverCash: dec(driverHandovers._sum.billingAmount),
    };
  }

  private assertValidDenominations(denominations: DenominationMap) {
    const unknown = Object.keys(denominations).filter((note) => !COUNTER_RULES.VALID_DENOMINATIONS.includes(note));
    if (unknown.length > 0) {
      throw new BadRequestException({ error: ERROR_CODES.INVALID_DENOMINATIONS, message: `Unknown denomination ₹${unknown[0]}.` });
    }
    const bad = Object.entries(denominations).filter(([, count]) => typeof count !== 'number' || !Number.isInteger(count) || count < 0);
    if (bad.length > 0) {
      throw new BadRequestException({
        error: ERROR_CODES.INVALID_DENOMINATIONS,
        message: 'Counts are whole notes / coins',
        details: { invalid: Object.fromEntries(bad) },
      });
    }
  }
}
