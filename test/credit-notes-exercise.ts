/**
 * Credit notes on a real PostgreSQL: the demo's a4.test.ts cases that apply to this service, its Scenario 22 figures, the reversal the
 * demo does not have, idempotency, company scope and concurrency. The other services are stood in for: the order view, the catalog
 * view, settings and the inventory client. What each sends and reads is checked in that service's own exercise.
 *
 * Throwaway databases only: this deletes every row. It refuses port 5432 and any database whose name does not say it is throwaway, unless
 * CREDIT_NOTE_TEST_I_MEAN_IT names it. Apply the migrations and the contract views first:
 *
 *   CUSTOMER_DATABASE_URL=<url> npx prisma migrate deploy
 *   CUSTOMER_DATABASE_URL=<url> npm run db:views
 *   CREDIT_NOTE_TEST_DATABASE_URL=<url> npx ts-node test/credit-notes-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ConflictException, ForbiddenException, Logger, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Prisma, PrismaClient } from '@prisma/client';
import { dec, ZERO } from '../src/common/utils/money.util';
import { addDays, BUSINESS_ZONE, businessDateOf, businessToday, fromDbDate, toDbDate, wallClock } from '../src/common/utils/date.util';
import { maskBankName } from '../src/common/utils/mask.util';
import { lineAmounts, orderTotals } from '../src/common/utils/gst-calc.util';
import { documentNumberYear, nextCreditNoteNo } from '../src/common/utils/document-sequence.util';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { assessCredit, CreditStandingService } from '../src/modules/customers/credit-standing.service';
import { CustomersService } from '../src/modules/customers/customers.service';
import { CreditNotesController } from '../src/modules/credit-notes/credit-notes.controller';
import { CreditNotesService } from '../src/modules/credit-notes/credit-notes.service';
import { ApproveCreditNoteDto, ListCreditNotesQueryDto, RaiseCreditNoteDto, RejectCreditNoteDto, ReverseCreditNoteDto, SetOffCreditDto, TallyCreditNoteDto } from '../src/modules/credit-notes/dto/credit-note.dto';
import { OfficeCashBookService } from '../src/modules/office-cash/office-cash-book.service';
import { OfficeCashService } from '../src/modules/office-cash/office-cash.service';
import { OfficeCashController } from '../src/modules/office-cash/office-cash.controller';
import { TallyCashLineDto, TallyContraDto, TallyMdDto, TallyPettyDto } from '../src/modules/office-cash/dto/office-cash.dto';
import { ReceivablesController } from '../src/modules/receivables/receivables.controller';
import { ReceiptLedgerService } from '../src/modules/receivables/receipt-ledger.service';
import { TallyReceiptService } from '../src/modules/receivables/tally-receipt.service';
import { ReceivablesOverviewQueryDto, TallyReceiptDto } from '../src/modules/receivables/dto/receivables.dto';
import { ReceivablesService } from '../src/modules/receivables/receivables.service';
import { AGE_BUCKETS } from '../src/modules/customers/ageing.util';
import { CustomerLedgerQueryDto } from '../src/modules/customers/dto/customer.dto';
import { CreditableInvoice } from '../src/infrastructure/readers/order-reader.service';
import { seedId } from '../prisma/seed-ids';
import { financialYearOf } from '../src/common/utils/financial-year.util';

// Who numbers each series (0.2.0 step 4-3): the ERP, so receipts, credit notes and office cash vouchers are minted as before
const ERP_NUMBERING: any = { numberedBy: async () => 'ERP' };

/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:${name}`);

Logger.overrideLogger(false);

const url = process.env.CREDIT_NOTE_TEST_DATABASE_URL;
const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;

function refuseUnsafeDatabase() {
  if (!url) {
    console.error('Set CREDIT_NOTE_TEST_DATABASE_URL to a throwaway database.');
    process.exit(2);
  }
  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  if ((parsed.port || '5432') === '5432') {
    console.error('Refused: this test never runs against port 5432.');
    process.exit(2);
  }
  if (!THROWAWAY.test(database) && process.env.CREDIT_NOTE_TEST_I_MEAN_IT !== database) {
    console.error(`Refused: "${database}" does not look like a throwaway database. Set CREDIT_NOTE_TEST_I_MEAN_IT to its name if it is.`);
    process.exit(2);
  }
}

const results: { name: string; ok: boolean; error?: string }[] = [];

const person = (id: string, permissions: string[], roleCode = 'BILLING'): RequestUser => ({ id, code: id, name: id, email: `${id}@x`, roleId: tid('R'), roleCode, roleName: roleCode, permissions, sessionId: 's', companies: [] });
const ANJALI = person(tid('usr-anjali'), [PERMISSIONS.CREDIT_NOTE_RAISE, PERMISSIONS.CREDIT_NOTE_VIEW, PERMISSIONS.CREDIT_NOTE_SET_OFF]);
const ARUN = person(tid('usr-arun'), ['*'], 'ADMIN');
const FY = documentNumberYear();
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const validate = (dto: new () => object, value: unknown) => pipe.transform(value, { type: 'body', metatype: dto as any });

const codeOf = (err: any) => err?.getResponse?.().error ?? err?.message;
const messageOf = (err: any) => String(err?.getResponse?.().message ?? err?.message);

async function refused(run: Promise<unknown>, code: string, message?: RegExp) {
  let err: any;
  try {
    await run;
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected ${code}, and it passed`);
  assert.strictEqual(codeOf(err), code, `got ${codeOf(err)}: ${messageOf(err)}`);
  if (message) assert.ok(message.test(messageOf(err)), `message was: ${messageOf(err)}`);
}

async function main() {
  refuseUnsafeDatabase();
  const prisma = new PrismaClient({ datasources: { db: { url: url! } } });
  const settingsValue = { warnPct: 80, overdueGraceDays: 30, changeFloat: dec(4000), creditNoteLimit: dec(5000), pettyCashLimit: dec(2000), officeCashLedger: 'CASH IN HAND - OFFICE', mdCashLedger: 'CASH TAKEN BY MD', companyStateCode: '32' };
  const settings: any = { getSettings: async () => settingsValue, creditRulesForDisplay: async () => settingsValue, creditNoteDocuments: async () => documents,
    // The IRN gate of a reverse (0.2.0 piece 13a): a note compliance has no document for reads as cancelled here, unless a check sets irnDefault
    creditNoteDocument: async (id: string) => documents.get(id) ?? (irnDefault ? { creditNoteId: id, documentId: null, status: irnDefault } : null),
  };
  let irnDefault: string | null = 'CANCELLED';
  let documents = new Map<string, any>();
  const staff: any = { namesOf: async () => new Map() };
  const invoices = new Map<string, CreditableInvoice>();
  const orders: any = {
    creditableInvoice: async (id: string) => invoices.get(id) ?? null,
    creditableInvoiceByNo: async (companyId: string, customerId: string, invoiceNo: string) =>
      [...invoices.values()].find((o) => o.companyId === companyId && o.customerId === customerId && o.invoiceNo === invoiceNo) ?? null,
    ordersOf: async (ids: string[]) => new Map(ids.flatMap((id) => (id === tid('ord-draft') ? [[id, { orderId: id, orderNo: 'ORD-DRAFT', invoiceNo: null, companyId: 'CTL', customerId: tid('cust-005'), grandTotal: dec(100) }]] : []))),
    creditableInvoices: async (companyId: string, pattern: string | null, page: { skip: number; limit: number; cursor?: string }) => {
      const all = [...invoices.values()].filter((o) => o.companyId === companyId && o.creditable && (!pattern || (o.invoiceNo ?? '').includes(pattern.replace(/%/g, ''))));
      return { total: all.length, invoices: all.slice(page.skip, page.skip + page.limit), nextCursor: null };
    },
    // The running ledger's invoice reads (OrderReaderService.ledgerInvoices and friends): every fake invoice is settled
    ledgerInvoices: async (_c: string, customerId: string, window: { after?: { at: Date; kind: string; id: string }; from?: Date; before?: Date }, limit: number) =>
      customerInvoicesOf(customerId)
        .filter((o) => !window.from || o.invoicedAt >= window.from)
        .filter((o) => !window.before || o.invoicedAt < window.before)
        .filter((o) => !window.after || ledgerAfter(o, window.after))
        .sort((a, b) => a.invoicedAt.getTime() - b.invoicedAt.getTime() || (a.orderId < b.orderId ? -1 : 1))
        .slice(0, limit),
    // Newest first (entriesOrder=desc): strictly before a position or an end, from a start, in the reverse ledger order
    ledgerInvoicesNewestFirst: async (_c: string, customerId: string, window: { beforePosition?: { at: Date; kind: string; id: string }; before?: Date; from?: Date }, limit: number) =>
      customerInvoicesOf(customerId)
        .filter((o) => !window.from || o.invoicedAt >= window.from)
        .filter((o) => !window.before || o.invoicedAt < window.before)
        .filter((o) => !window.beforePosition || ledgerBefore(o, window.beforePosition))
        .sort((a, b) => b.invoicedAt.getTime() - a.invoicedAt.getTime() || (a.orderId < b.orderId ? 1 : -1))
        .slice(0, limit),
    // What moved after a balance (0.2.0 Q2): from a position (at it or strictly after it) or a moment on
    ledgerInvoicesLater: async (
      _c: string,
      customerId: string,
      since: { atOrAfter?: { at: Date; kind: string; id: string }; after?: { at: Date; kind: string; id: string }; from?: Date },
    ) =>
      !since.atOrAfter && !since.after && !since.from
        ? ZERO
        : customerInvoicesOf(customerId)
            .filter((o) =>
              since.atOrAfter ? !ledgerBefore(o, since.atOrAfter) : since.after ? ledgerAfter(o, since.after) : o.invoicedAt >= (since.from as Date),
            )
            .reduce((acc, o) => acc.plus(o.grandTotal), ZERO),
    unsettledInvoices: async () => [],
    invoiceNosOf: async (_c: string, ids: string[]) => new Map(ids.flatMap((id) => (invoices.get(id) ? [[id, invoices.get(id)!.invoiceNo]] : []))),
  };
  function customerInvoicesOf(customerId: string) {
    return [...invoices.values()]
      .filter((o) => o.customerId === customerId)
      .map((o) => ({ orderId: o.orderId, orderNo: o.orderNo, invoiceNo: o.invoiceNo, invoicedAt: o.invoicedAt as Date, grandTotal: o.grandTotal, amountReceived: o.creditAmount.gt(0) ? ZERO : o.grandTotal, creditAmount: o.creditAmount, deliveryRequired: false, status: o.status }));
  }
  function ledgerAfter(o: { invoicedAt: Date; orderId: string }, p: { at: Date; kind: string; id: string }) {
    const t = o.invoicedAt.getTime() - p.at.getTime();
    return t > 0 || (t === 0 && ('INVOICE' > p.kind || ('INVOICE' === p.kind && o.orderId > p.id)));
  }
  function ledgerBefore(o: { invoicedAt: Date; orderId: string }, p: { at: Date; kind: string; id: string }) {
    const t = o.invoicedAt.getTime() - p.at.getTime();
    return t < 0 || (t === 0 && ('INVOICE' < p.kind || ('INVOICE' === p.kind && o.orderId < p.id)));
  }
  const catalog: any = {
    creditItemFacts: async (ids: string[]) =>
      new Map(ids.filter((id) => id !== 'item-unknown').map((id) => [id, { id, sku: id.toUpperCase(), name: id === tid('item-milk') ? 'UHT Milk' : id, primaryUom: 'Nos', hsnCode: '0401', gstRate: dec(5) }])),
  };
  const reversedReturns: string[] = [];
  let stockGone = false;
  let inventoryDown = false;
  const inventoryClient: any = {
    reverseReturn: async (_token: string, _company: string, id: string) => {
      if (inventoryDown) throw Object.assign(new ConflictException({ error: 'DOWNSTREAM_UNAVAILABLE', message: 'down' }));
      if (stockGone) throw new ConflictException({ error: 'RETURN_STOCK_GONE', message: 'gone' });
      reversedReturns.push(id);
      return { creditNoteId: id, inspectionId: tid('i'), status: 'REVERSED', stockMoved: true };
    },
  };
  const outbox = new OutboxService();
  const book = new OfficeCashBookService(outbox);
  const notes = new CreditNotesService(prisma as any, book, outbox, settings, orders, catalog, staff, inventoryClient, undefined, ERP_NUMBERING);
  const office = new OfficeCashService(prisma as any, book, settings, staff, outbox, undefined, ERP_NUMBERING);
  const tallyReceipts = new TallyReceiptService(prisma as any, new ReceiptLedgerService(outbox), book);
  const standing = new CreditStandingService(prisma as any, outbox, settings);
  const customers = new CustomersService(prisma as any, standing, orders, {} as any);
  const receivables = new ReceivablesService(prisma as any, new ReceiptLedgerService(outbox), standing, customers, orders, staff, ERP_NUMBERING);

  let keys = 0;
  const key = () => `k-${++keys}`;
  let orderSeq = 0;

  const reset = async () => {
    // DELETE, not TRUNCATE: on Windows a TRUNCATE of this many tables takes minutes
    await prisma.creditNoteRequestedAllocation.deleteMany();
    await prisma.creditNoteAllocation.deleteMany();
    await prisma.creditNoteLine.deleteMany();
    await prisma.creditNote.deleteMany();
    await prisma.$executeRaw`DELETE FROM office_cash_entries WHERE "reversesEntryId" IS NOT NULL`;
    await prisma.officeCashEntry.deleteMany();
    await prisma.officeCashBook.deleteMany();
    await prisma.pettyVoucher.deleteMany();
    await prisma.contraVoucher.deleteMany();
    await prisma.mdCashVoucher.deleteMany();
    await prisma.expenseHead.deleteMany();
    await prisma.bankAccount.deleteMany();
    await prisma.billAllocation.deleteMany();
    await prisma.paymentComponent.deleteMany();
    await prisma.receipt.deleteMany();
    await prisma.customerBill.deleteMany();
    await prisma.customerAuditLog.deleteMany();
    await prisma.customer.deleteMany();
    await prisma.documentSequence.deleteMany();
    await prisma.outboxEvent.deleteMany();
    invoices.clear();
    documents = new Map();
    irnDefault = 'CANCELLED';
    settingsValue.creditNoteLimit = dec(5000);
    stockGone = false;
    inventoryDown = false;
    reversedReturns.length = 0;
    const customer = (id: string, name: string, over: Partial<Prisma.CustomerUncheckedCreateInput> = {}) =>
      prisma.customer.create({
        data: { id, companyId: 'CTL', code: id, name, customerType: 'HORECA', channel: 'INSTITUTIONAL', gstin: '32AAJFO9812K1ZZ', address: 'A', area: 'B', pincode: '695001', distanceKm: 1, phone: '1', stateCode: '32', creditLimit: 500000, currentOutstanding: 0, creditDays: 15, ...over },
      });
    await customer(tid('cust-005'), 'Malabar Caterers');
    await customer(tid('cust-006'), 'Walk-in', { gstin: null, customerType: 'WALKIN', creditLimit: 0 });
    await customer(tid('cust-008'), 'Mangalore Foods', { stateCode: '29', gstin: '29AAJFO9812K1ZZ' });
    await customer(tid('cust-sister-fs'), 'Food Solutions', { sisterCompany: 'FS' });
    await customer(tid('cust-fs'), 'FS customer', { companyId: 'FS' });
    await book.receive(prisma as any, { companyId: 'CTL', kind: 'OPENING', ref: 'OPENING', amount: 10000, narration: 'Opening', actorId: tid('seed') });
  };

  const check = async (name: string, run: () => Promise<unknown>) => {
    try {
      await reset();
      await run();
      results.push({ name, ok: true });
      console.log(`PASS  ${name}`);
    } catch (err: any) {
      results.push({ name, ok: false, error: `${codeOf(err) ?? ''} ${messageOf(err)}`.trim() });
      console.log(`FAIL  ${name}\n      ${codeOf(err) ?? ''} ${messageOf(err)}`);
    }
  };

  /** An invoice the customer already has, as v_creditable_invoice_lines would show it. */
  const sale = (customerId: string, items: { qty: number; rate: number; gst?: number; sku?: string; godownId?: string; batchId?: string }[], opts: { discount?: number; inter?: boolean; status?: string; companyId?: string; credit?: boolean } = {}) => {
    const id = tid(`ord-${++orderSeq}`);
    const inter = !!opts.inter;
    const lines = items.map((l, i) => {
      const amounts = lineAmounts(l.qty, l.rate, l.gst ?? 5, inter);
      return { lineId: tid(`${id}-l${i + 1}`), itemId: tid(`item-${(l.sku ?? 'milk').toLowerCase()}`), sku: l.sku ?? 'MILK-UHT', itemName: l.sku ?? 'UHT Milk', uom: 'Nos', hsnCode: '0401', godownId: l.godownId ?? tid('gdn-chk'), batchId: l.batchId ?? tid('batch-1'), qty: dec(l.qty), unitPrice: dec(l.rate), gstRate: dec(l.gst ?? 5), taxableAmount: amounts.taxableAmount, amounts };
    });
    const totals = orderTotals(lines.map((l) => l.amounts), 0, opts.discount ?? 0);
    const invoice: CreditableInvoice = {
      orderId: id,
      orderNo: `ORD-${orderSeq}`,
      invoiceNo: `CW-${String(orderSeq).padStart(5, '0')}/${FY}`,
      invoicedAt: new Date(),
      companyId: opts.companyId ?? 'CTL',
      customerId,
      customerName: customerId,
      status: opts.status ?? 'COMPLETED_COUNTER',
      creditable: (opts.status ?? 'COMPLETED_COUNTER') === 'COMPLETED_COUNTER' || opts.status === 'DELIVERED',
      placeOfSupply: inter ? '29' : '32',
      isInterState: inter,
      subtotal: totals.subtotal,
      discountAmount: totals.discountAmount,
      grandTotal: totals.grandTotal,
      creditAmount: opts.credit === false ? ZERO : totals.grandTotal,
      lines,
    };
    invoices.set(id, invoice);
    return invoice;
  };
  /** A sale wholly on account: a bill-wise entry, as choice.order.charged_to_account makes. */
  const creditSale = async (customerId: string, items: Parameters<typeof sale>[1], opts: Parameters<typeof sale>[2] = {}) => {
    const invoice = sale(customerId, items, opts);
    await prisma.customerBill.create({ data: { companyId: invoice.companyId, customerId, ref: invoice.invoiceNo, billDate: toDbDate(businessToday()), billedAt: new Date(), dueDate: toDbDate(addDays(businessToday(), 1)), amount: invoice.grandTotal, pending: invoice.grandTotal, orderId: invoice.orderId } });
    await prisma.customer.update({ where: { id: customerId }, data: { currentOutstanding: { increment: invoice.grandTotal } } });
    return invoice;
  };
  /** A sale paid at the counter: a receipt with its tenders, and no bill. */
  const cashSale = async (customerId: string, items: Parameters<typeof sale>[1], tenders?: { mode: 'CASH' | 'UPI'; amount: number }[]) => {
    const invoice = sale(customerId, items, { credit: false });
    await prisma.receipt.create({
      data: {
        companyId: 'CTL',
        receiptNo: `RCT-${invoice.orderNo}`,
        orderId: invoice.orderId,
        customerId,
        total: invoice.grandTotal,
        context: 'COUNTER',
        createdBy: tid('usr-anjali'),
        fy: financialYearOf(new Date()),
        components: { create: (tenders ?? [{ mode: 'CASH', amount: Number(invoice.grandTotal) }]).map((t) => ({ mode: t.mode, amount: t.amount })) },
      },
    });
    return invoice;
  };
  const goods = (o: CreditableInvoice, qty: number[], extra: Partial<RaiseCreditNoteDto> = {}, who = ANJALI, company = 'CTL'): Promise<any> =>
    notes.raise(who, company, { kind: 'GOODS_RETURN', orderId: o.orderId, reason: 'GOODS_RETURNED', sourceRequestId: key(), lines: o.lines.map((l, i) => ({ orderItemId: l.lineId, qty: qty[i] })).filter((l) => (l.qty as number) > 0), ...extra } as any);
  const value = (o: CreditableInvoice, amount: number, extra: Partial<RaiseCreditNoteDto> = {}): Promise<any> =>
    notes.raise(ANJALI, 'CTL', { kind: 'PRICE_CORRECTION', orderId: o.orderId, reason: 'RATE_CORRECTION', sourceRequestId: key(), lines: [{ orderItemId: o.lines[0].lineId, value: amount }], ...extra } as any);
  // A note without reference (0.2.0 D2-52): a value only, no lines and no GST, so the amount is the note's total
  const onAccount = (amount: number, customerId = tid('cust-005'), extra: Partial<RaiseCreditNoteDto> = {}): Promise<any> =>
    notes.raise(ANJALI, 'CTL', { kind: 'ON_ACCOUNT', customerId, reason: 'SCHEME', sourceRequestId: key(), amount, ...extra } as any);
  const onAccountAs = (who: RequestUser, amount: number): Promise<any> =>
    notes.raise(who, 'CTL', { kind: 'ON_ACCOUNT', customerId: tid('cust-005'), reason: 'SCHEME', sourceRequestId: key(), amount } as any);
  const approve = (id: string, who = ARUN, note?: string) => notes.approve(who, 'CTL', id, { sourceRequestId: key(), note });
  const reject = (id: string, note = 'No', who = ARUN) => notes.reject(who, 'CTL', id, { sourceRequestId: key(), note });
  const reverse = (id: string, reason = 'Raised in error', who = ARUN) => notes.reverse(who, 'tok', 'CTL', id, { sourceRequestId: key(), reason });
  const outstanding = async (id = tid('cust-005')) => Number((await prisma.customer.findUniqueOrThrow({ where: { id } })).currentOutstanding);
  const billOf = async (o: CreditableInvoice) => prisma.customerBill.findFirstOrThrow({ where: { orderId: o.orderId } });
  const cash = async (companyId = 'CTL') => Number((await prisma.officeCashBook.findUniqueOrThrow({ where: { companyId } })).balance);
  const ledger = (id = tid('cust-005')): Promise<any> => customers.getLedger('CTL', id, { page: 1, limit: 25, skip: 0 } as any);
  const events = async (type: string) => (await prisma.outboxEvent.findMany({ where: { topic: 'financial-receivable-events' } })).filter((e) => (e.value as any).eventType === type).map((e) => e.value as any);

  // ---------------------------------------------------------------- a4.test.ts: goods returned against an invoice
  await check('Goods: rate and GST from the invoice, CTL/CN-n not zero-filled, 2 x 259.20 gives Rs 544, and the bill falls at once', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const before = await outstanding();
    const n = await goods(o, [2]);
    assert.strictEqual(n.status, 'ISSUED');
    assert.strictEqual(n.kind, 'GOODS_RETURN');
    assert.strictEqual(n.cnNo, `CTL/CN-1/${FY}`);
    assert.strictEqual(n.invoiceNo, o.invoiceNo);
    assert.deepStrictEqual([n.subtotal, n.cgstAmount, n.sgstAmount, n.roundOff, n.total, n.onAccount, n.cashRefunded], [518.4, 12.96, 12.96, -0.32, 544, 0, 0]);
    assert.deepStrictEqual([n.lines[0].qty, n.lines[0].rate, n.lines[0].gstRate, n.lines[0].hsnCode], [2, 259.2, 5, '0401']);
    const bill = await billOf(o);
    assert.deepStrictEqual(n.allocations.map((a: any) => [a.billId, a.ref, a.amount, a.source]), [[bill.id, o.invoiceNo, 544, 'ISSUE']]);
    assert.strictEqual(Number(bill.pending), Number(o.grandTotal) - 544);
    assert.strictEqual(await outstanding(), before - 544);
    assert.strictEqual(n.goodsStage, 'WITH_GODOWN');
    const activity = await prisma.customerAuditLog.findMany({ where: { action: 'CREDIT_NOTE_ISSUED' } });
    assert.strictEqual(activity.length, 1);
    assert.deepStrictEqual([(activity[0].refs as any).creditNoteId, (activity[0].refs as any).cnNo, (activity[0].refs as any).orderId, activity[0].customerId], [n.id, n.cnNo, o.orderId, tid('cust-005')]);
  });
  await check('Goods: refuses more than invoiced less earlier returns; a rejected note frees its quantity', async () => {
    settingsValue.creditNoteLimit = dec(200);
    const o = await creditSale(tid('cust-005'), [{ qty: 5, rate: 259.2 }]);
    await refused(goods(o, [6]), 'OVER_RETURN', /more than the 5 Nos left/);
    const waiting = await goods(o, [3]);
    assert.strictEqual(waiting.status, 'AWAITING_APPROVAL');
    await refused(goods(o, [3]), 'OVER_RETURN', /2 Nos left/);
    await reject(waiting.id, 'Not returned yet');
    assert.strictEqual((await goods(o, [3])).status, 'AWAITING_APPROVAL');
    settingsValue.creditNoteLimit = dec(5000);
    await refused(goods(o, [3]), 'OVER_RETURN', /2 Nos left/);
    assert.strictEqual((await goods(o, [2])).status, 'ISSUED');
    await refused(goods(o, [1]), 'OVER_RETURN', /0 Nos left/);
  });
  await check('Goods: only a delivered invoice or a counter sale, and a reason is required', async () => {
    await refused(notes.raise(ANJALI, 'CTL', { kind: 'GOODS_RETURN', orderId: tid('ord-draft'), reason: 'GOODS_RETURNED', sourceRequestId: key(), lines: [{ orderItemId: tid('x'), qty: 1 }] } as any), 'NOT_INVOICED', /no invoice yet/);
    const onTruck = sale(tid('cust-005'), [{ qty: 1, rate: 100 }], { status: 'OUT_FOR_DELIVERY' });
    await refused(goods(onTruck, [1]), 'NOT_DELIVERED', /has not reached the customer/);
    const delivered = sale(tid('cust-005'), [{ qty: 1, rate: 100 }], { status: 'DELIVERED' });
    assert.strictEqual((await goods(delivered, [1])).status, 'ISSUED');
    const o = await creditSale(tid('cust-005'), [{ qty: 1, rate: 259.2 }]);
    await assert.rejects(validate(RaiseCreditNoteDto, { kind: 'GOODS_RETURN', orderId: o.orderId, sourceRequestId: 'a', lines: [{ orderItemId: tid('x'), qty: 1 }] }));
    await refused(goods(o, [1], { reason: 'OTHER' }), 'NOTE_REQUIRED', /Add a note/);
    assert.strictEqual((await goods(o, [1], { reason: 'OTHER', note: 'Customer changed the menu' })).note, 'Customer changed the menu');
  });
  await check('Only billing raises: the supervisor wildcard cannot raise or auto-issue a note under the limit (a4.test.ts)', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }]);
    const before = await prisma.creditNote.count();
    const issuedBefore = (await events('choice.customer.credit_note_issued')).length;
    await refused(goods(o, [1], {}, ARUN), 'BILLING_ONLY', /Only billing raises credit notes/);
    await refused(onAccountAs(ARUN, 100), 'BILLING_ONLY');
    const driver = person(tid('usr-manoj'), [PERMISSIONS.CREDIT_NOTE_VIEW], 'DRIVER');
    await refused(goods(o, [1], {}, driver), 'BILLING_ONLY');
    assert.strictEqual(await prisma.creditNote.count(), before, 'a refused raise writes nothing');
    assert.strictEqual((await events('choice.customer.credit_note_issued')).length, issuedBefore);
    // Billing still raises and, under the limit, issues alone; approval stays the supervisor's and never one's own (Limit check)
    assert.strictEqual((await goods(o, [1])).status, 'ISSUED');
  });
  await check('Goods: a 4-decimal rate is kept; part returns add up to the invoice line to the paisa, the last takes the rest; on account it is typed', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 10.5263 }]);
    assert.strictEqual(o.lines[0].taxableAmount.toFixed(2), '105.26');
    const parts = [await goods(o, [3]), await goods(o, [3]), await goods(o, [4])];
    assert.deepStrictEqual(parts.map((p) => p.lines[0].taxableAmount), [31.58, 31.58, 42.1], '4 x 10.5263 alone is 42.11');
    assert.strictEqual(parts[0].lines[0].rate, 10.5263);
    const whole = await creditSale(tid('cust-005'), [{ qty: 10, rate: 10.5263 }]);
    assert.deepStrictEqual([(await goods(whole, [10])).lines[0].taxableAmount, Number((await billOf(whole)).pending)], [105.26, 0]);
    // A price correction between two returns is no goods: the rest is the goods' rest
    const mixed = await creditSale(tid('cust-005'), [{ qty: 10, rate: 10.5263 }]);
    await goods(mixed, [3]);
    await value(mixed, 1);
    assert.strictEqual((await goods(mixed, [7])).lines[0].taxableAmount, 73.68);
    // A rate is never typed any more (0.2.0 D2-52): goods take the invoice's rate, and a note without reference has no lines
    await assert.rejects(validate(RaiseCreditNoteDto, { kind: 'ON_ACCOUNT', customerId: tid('c'), reason: 'SCHEME', sourceRequestId: 'k-decimals', lines: [{ itemId: tid('i'), qty: 1, rate: 1.0526 }] }));
  });
  await check('Goods: gives back only the share of an after-tax discount, so a full return nets to the invoice', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }], { discount: 50 });
    assert.strictEqual(Number(o.grandTotal), 2672);
    const half = await goods(o, [5]);
    assert.deepStrictEqual([half.discountAmount, half.total], [25, 1336]);
    const rest = await goods(o, [5]);
    assert.strictEqual(rest.total, 1336);
    assert.strictEqual(Number((await billOf(o)).pending), 0);
  });
  await check('Goods: IGST for an inter-state invoice, and no IRN for an unregistered customer', async () => {
    const o = await creditSale(tid('cust-008'), [{ qty: 2, rate: 250 }], { inter: true });
    const n = await goods(o, [1]);
    assert.deepStrictEqual([n.isInterState, n.cgstAmount, n.sgstAmount, n.igstAmount], [true, 0, 0, 12.5]);
    assert.strictEqual(n.einvoiceStatus, 'PENDING');
    const walkIn = await cashSale(tid('cust-006'), [{ qty: 1, rate: 259.2 }]);
    const w = await goods(walkIn, [1]);
    assert.strictEqual(w.einvoice, null);
    assert.strictEqual(w.einvoiceStatus, 'NOT_APPLICABLE');
  });
  await check('Goods: a sale to the sister company is an ordinary note in the seller book', async () => {
    const o = await creditSale(tid('cust-sister-fs'), [{ qty: 2, rate: 259.2 }]);
    const n = await goods(o, [1]);
    assert.strictEqual(n.status, 'ISSUED');
    assert.strictEqual(n.cnNo, `CTL/CN-1/${FY}`);
    assert.strictEqual(await outstanding(tid('cust-sister-fs')), Number(o.grandTotal) - n.total);
  });

  // ---------------------------------------------------------------- The supervisor above the limit
  await check('Limit: waits with no number and no credit; approval issues it; rejection leaves everything alone; no gap in the series', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 25, rate: 259.2 }]);
    const before = await outstanding();
    const n = await goods(o, [25]);
    assert.strictEqual(n.status, 'AWAITING_APPROVAL');
    assert.strictEqual(n.cnNo, null);
    assert.deepStrictEqual(n.approvalReasons, ["Above billing's ₹5,000.00 limit"]);
    assert.strictEqual(await outstanding(), before);
    assert.strictEqual((await events('choice.customer.credit_note_issued')).length, 0);
    assert.strictEqual((await events('choice.customer.credit_note_raised')).length, 1);
    await assert.rejects(approve(n.id, ANJALI), ForbiddenException);
    await refused(approve(n.id, ANJALI), 'SELF_APPROVAL');
    await refused(reject(n.id, 'x', ANJALI), 'SELF_APPROVAL');
    const done = await approve(n.id, ARUN, 'Spoke to the chef');
    assert.strictEqual(done.status, 'ISSUED');
    assert.strictEqual(done.cnNo, `CTL/CN-1/${FY}`);
    assert.strictEqual(done.decidedBy, ARUN.id);
    assert.strictEqual(done.decisionNote, 'Spoke to the chef');
    assert.strictEqual(await outstanding(), before - done.total);
    assert.strictEqual((await events('choice.customer.credit_note_issued')).length, 1);
    await refused(approve(n.id), 'INVALID_STATE', /not waiting/);

    const o2 = await creditSale(tid('cust-005'), [{ qty: 25, rate: 259.2 }]);
    const n2 = await goods(o2, [25]);
    await assert.rejects(validate(RejectCreditNoteDto, { sourceRequestId: 'r', note: ' ' }));
    const rejected = await reject(n2.id, 'Goods never came back');
    assert.strictEqual(rejected.status, 'REJECTED');
    assert.strictEqual(rejected.cnNo, null);
    assert.strictEqual((await goods(o2, [1])).cnNo, `CTL/CN-2/${FY}`);
  });
  await check('Limit: comes from settings', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    settingsValue.creditNoteLimit = dec(500);
    assert.strictEqual((await goods(o, [2])).status, 'AWAITING_APPROVAL');
    settingsValue.creditNoteLimit = dec(5000);
    assert.strictEqual((await goods(o, [2])).status, 'ISSUED');
  });

  // ---------------------------------------------------------------- Price correction and on account
  await check('Price correction: by value only, GST at the invoice rate, no stock, capped at the line', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    await refused(value(o, 3000), 'OVER_CREDIT', /more than the ₹2,592.00/);
    const n = await value(o, 100);
    assert.deepStrictEqual([n.status, n.subtotal, n.cgstAmount, n.sgstAmount, n.total, n.hasGoods, n.goodsStage], ['ISSUED', 100, 2.5, 2.5, 105, false, 'NONE']);
    assert.deepStrictEqual([n.lines[0].qty, n.lines[0].rate], [null, null]);
    // Value and goods on one line share the same room
    await refused(value(o, 2500), 'OVER_CREDIT', /₹2,492.00 of taxable value/);
  });
  await check('On account: nets the outstanding, reduces no bill, shows in the ledger and overview, and sets off later', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const before = await outstanding();
    const n = await onAccount(1050);
    assert.deepStrictEqual([n.status, n.invoiceNo, n.orderId, n.onAccount, n.total, n.allocations.length], ['ISSUED', null, null, 1050, 1050, 0]);
    assert.strictEqual(await outstanding(), before - 1050);
    assert.strictEqual(Number((await billOf(o)).pending), Number(o.grandTotal));

    const l = await ledger();
    assert.strictEqual(l.closingBalance, await outstanding());
    const entry = l.entries.find((e: any) => e.kind === 'CREDIT_NOTE');
    assert.deepStrictEqual([entry.ref, entry.credit, entry.creditNoteId], [n.cnNo, 1050, n.id]);
    assert.deepStrictEqual(l.credits, [{ id: n.id, cnNo: n.cnNo, issuedAt: n.issuedAt, total: 1050, onAccount: 1050 }]);
    assert.strictEqual(l.creditOnAccount, 1050);

    const after = await outstanding();
    const set = await notes.setOff(ANJALI, 'CTL', n.id, { sourceRequestId: 'set-1', amount: 300 });
    assert.strictEqual(set.onAccount, 750);
    assert.strictEqual(set.allocations[0].amount, 300);
    assert.strictEqual(set.allocations[0].source, 'SET_OFF');
    assert.strictEqual(await outstanding(), after);
    // The same request again changes nothing
    assert.strictEqual((await notes.setOff(ANJALI, 'CTL', n.id, { sourceRequestId: 'set-1', amount: 300 })).onAccount, 750);
    await refused(notes.setOff(ANJALI, 'CTL', n.id, { sourceRequestId: key(), amount: 800 }), 'OVER_SET_OFF', /up to the ₹750.00/);
    assert.strictEqual((await notes.setOff(ANJALI, 'CTL', n.id, { sourceRequestId: key() })).onAccount, 0);
    await refused(notes.setOff(ANJALI, 'CTL', n.id, { sourceRequestId: key() }), 'NO_CREDIT', /no credit left/);
    const closed = await ledger();
    assert.deepStrictEqual(closed.credits, []);
    assert.strictEqual(closed.closingBalance, after);
    assert.strictEqual(Number((await billOf(o)).pending), Number(o.grandTotal) - 1050);
  });
  await check('On account: outstanding can go below zero, and the credit policy reads that as room, not as a block', async () => {
    const n = await onAccount(1050);
    assert.strictEqual(await outstanding(), -1050);
    const customer = await prisma.customer.findUniqueOrThrow({ where: { id: tid('cust-005') } });
    const none = assessCredit(customer, [], settingsValue, dec(0), 'CREDIT');
    assert.deepStrictEqual([none.stage, none.outstanding, none.available], ['GOOD', -1050, 501050]);
    const order = assessCredit(customer, [], settingsValue, dec(2000), 'CREDIT');
    assert.deepStrictEqual([order.stage, order.projected], ['GOOD', 950]);
    assert.ok(order.utilisationPct !== null && order.utilisationPct > 0);
    assert.strictEqual(assessCredit({ ...customer, creditLimit: dec(0) }, [], settingsValue, dec(0), null).utilisationPct, 0);
    assert.strictEqual(n.customerHasOpenBills, false);
    await refused(notes.setOff(ANJALI, 'CTL', n.id, { sourceRequestId: key() }), 'NO_OPEN_BILLS', /no open bills/);
  });
  await check('Without reference (D2-52): a value only, no lines, no GST, no goods; goods or an item line must name the invoice; the customer is required', async () => {
    const count = await prisma.creditNote.count();
    const n = await onAccount(500.5);
    assert.deepStrictEqual(
      [n.kind, n.kindLabel, n.withReference, n.gstNote, n.subtotal, n.cgstAmount, n.sgstAmount, n.igstAmount, n.roundOff, n.total, n.lines.length, n.hasGoods, n.goodsStage, n.invoiceNo],
      ['ON_ACCOUNT', 'Without reference', false, 'Credit note (without reference): reduces the balance; no GST', 500.5, 0, 0, 0, 0, 500.5, 0, false, 'NONE', null],
    );
    // Not a GST document: the event says so, no lines go with it, and a GSTIN holder gets no IRN either
    const issued = (await events('choice.customer.credit_note_issued')).find((e) => e.creditNoteId === n.id);
    assert.deepStrictEqual([issued.withReference, issued.gstDocument, issued.lines, issued.cgstAmount, issued.igstAmount, issued.hasGoods], [false, false, [], 0, 0, false]);
    assert.strictEqual(n.einvoiceStatus, 'NOT_APPLICABLE');
    const goodsBack = { kind: 'ON_ACCOUNT', customerId: tid('cust-005'), reason: 'GOODS_RETURNED', sourceRequestId: key(), amount: 525, lines: [{ itemId: tid('item-milk'), qty: 2, rate: 250 }] } as any;
    await refused(notes.raise(ANJALI, 'CTL', goodsBack), 'GOODS_NEED_INVOICE', /must name the invoice/);
    await refused(notes.raise(ANJALI, 'CTL', { ...goodsBack, sourceRequestId: key(), lines: [{ value: 10 }] }), 'GOODS_NEED_INVOICE');
    await refused(notes.raise(ANJALI, 'CTL', { kind: 'ON_ACCOUNT', customerId: tid('cust-005'), reason: 'SCHEME', sourceRequestId: key() } as any), 'VALUE_REQUIRED', /Enter the amount/);
    await refused(notes.raise(ANJALI, 'CTL', { kind: 'ON_ACCOUNT', reason: 'SCHEME', sourceRequestId: key(), amount: 10 } as any), 'CUSTOMER_REQUIRED', /Choose the customer/);
    assert.strictEqual(await prisma.creditNote.count(), count + 1);
    // Another state: still no tax of any kind
    const inter = await onAccount(100, tid('cust-008'));
    assert.deepStrictEqual([inter.isInterState, inter.igstAmount, inter.cgstAmount, inter.total, inter.placeOfSupply, inter.einvoiceStatus], [true, 0, 0, 100, '29', 'NOT_APPLICABLE'], 'a GSTIN holder gets no IRN on it');
    // A note with reference is as before: GST on the invoice's lines
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 100 }]);
    const withRef = await goods(o, [2]);
    assert.deepStrictEqual([withRef.withReference, withRef.gstNote, withRef.subtotal, withRef.cgstAmount, withRef.sgstAmount, withRef.total], [true, null, 200, 5, 5, 210]);
    const withRefEvent = (await events('choice.customer.credit_note_issued')).find((e) => e.creditNoteId === withRef.id);
    assert.deepStrictEqual([withRefEvent.withReference, withRefEvent.gstDocument, withRefEvent.lines.length], [true, true, 1]);
    await refused(notes.raise(ANJALI, 'CTL', { kind: 'GOODS_RETURN', orderId: o.orderId, reason: 'GOODS_RETURNED', sourceRequestId: key(), lines: [] } as any), 'LINE_REQUIRED');
  });
  await check('Credit above the bill goes on account, and all of it when the invoice was already paid', async () => {
    const paid = await cashSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }]);
    const n = await goods(paid, [1]);
    assert.deepStrictEqual([n.allocations.length, n.onAccount], [0, 272]);
    assert.strictEqual(n.customerHasOpenBills, false);
    const o = await creditSale(tid('cust-005'), [{ qty: 4, rate: 259.2 }]);
    await prisma.customerBill.updateMany({ where: { orderId: o.orderId }, data: { pending: 100 } });
    const m = await goods(o, [2]);
    assert.deepStrictEqual([m.allocations[0].amount, m.onAccount], [100, 444]);
  });
  await check('Tally-era bill with no order line: an on-account note, and it can be set against that bill', async () => {
    await prisma.customerBill.create({ data: { companyId: 'CTL', customerId: tid('cust-005'), ref: 'CW-OLD/25-26', opening: true, billDate: toDbDate('2026-01-01'), dueDate: toDbDate('2026-01-31'), amount: 2000, pending: 2000 } });
    await prisma.customer.update({ where: { id: tid('cust-005') }, data: { currentOutstanding: { increment: 2000 } } });
    const n = await onAccount(1050);
    const set = await notes.setOff(ANJALI, 'CTL', n.id, { sourceRequestId: key() });
    assert.strictEqual(set.allocations[0].ref, 'CW-OLD/25-26');
    assert.strictEqual(await outstanding(), 950);
  });

  // ---------------------------------------------------------------- Cash goes back only for a cash sale
  await check('Refund: always needs the supervisor, is paid from office cash, leaves the balance unchanged', async () => {
    const o = await cashSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }]);
    const before = await outstanding();
    const n = await goods(o, [1], { refundCash: true });
    assert.strictEqual(n.status, 'AWAITING_APPROVAL');
    assert.deepStrictEqual(n.approvalReasons, ['Cash goes back to the customer']);
    assert.strictEqual(await cash(), 10000);
    const done = await approve(n.id);
    assert.deepStrictEqual([done.cashRefunded, done.onAccount, done.allocations.length], [272, 0, 0]);
    assert.strictEqual(await cash(), 10000 - 272);
    assert.strictEqual(await outstanding(), before);
    const l = await ledger();
    assert.deepStrictEqual(l.entries.filter((e: any) => e.ref === done.cnNo).map((e: any) => [e.kind, e.debit, e.credit]), [['CASH_REFUND', 272, 0], ['CREDIT_NOTE', 0, 272]]);
    assert.strictEqual(l.closingBalance, before);
    const entry = await prisma.officeCashEntry.findFirstOrThrow({ where: { creditNoteId: n.id } });
    assert.deepStrictEqual([entry.kind, entry.ref, Number(entry.cashOut)], ['CREDIT_NOTE_REFUND', done.cnNo, 272]);
  });
  await check('Refund: refused on a credit invoice, above the cash received, and with no invoice', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }]);
    await refused(goods(o, [1], { refundCash: true }), 'NOT_CASH_SALE', /billed on account/);
    const split = await cashSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }], [{ mode: 'CASH', amount: 100 }, { mode: 'UPI', amount: 444 }]);
    await refused(goods(split, [1], { refundCash: true }), 'REFUND_ABOVE_CASH', /₹100.00 of cash received/);
    await refused(onAccount(10, tid('cust-005'), { refundCash: true }), 'REFUND_INVOICE', /only against a cash sale/);
  });
  await check('Refund: earlier refunds count, waiting ones too, and a rejected one frees the cash', async () => {
    const o = await cashSale(tid('cust-005'), [{ qty: 4, rate: 259.2 }], [{ mode: 'CASH', amount: 1000 }, { mode: 'UPI', amount: 89 }]);
    const a = await goods(o, [3], { refundCash: true });
    await refused(goods(o, [1], { refundCash: true }), 'REFUND_ABOVE_CASH');
    await reject(a.id);
    assert.strictEqual((await goods(o, [1], { refundCash: true })).status, 'AWAITING_APPROVAL');
  });
  await check('Refund: office cash too low is 409 and the note keeps waiting, with no number and no gap', async () => {
    const o = await cashSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }]);
    await office.cashToMd('CTL', ANJALI, { sourceRequestId: key(), amount: 10000 });
    const n = await goods(o, [1], { refundCash: true });
    await refused(approve(n.id), 'OFFICE_CASH_SHORT', /Office cash holds ₹0.00/);
    const still = await notes.get('CTL', n.id);
    assert.deepStrictEqual([still.status, still.cnNo, still.decidedBy], ['AWAITING_APPROVAL', null, null]);
    const row = await prisma.documentSequence.findUnique({ where: { key: `CN:CTL:${FY}` } });
    assert.ok(!row || row.lastValue === 0, 'the number rolled back');
    await prisma.officeCashBook.update({ where: { companyId: 'CTL' }, data: { balance: 500 } });
    assert.strictEqual((await approve(n.id)).cnNo, `CTL/CN-1/${FY}`);
  });

  // ---------------------------------------------------------------- Events, idempotency, company scope
  await check('The event: goes to compliance and inventory with the number, keyed by the note, and carries no cost and no balance', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const n = await goods(o, [2]);
    const [event] = await events('choice.customer.credit_note_issued');
    assert.strictEqual(event.creditNoteId, n.id);
    assert.strictEqual(event.cnNo, n.cnNo);
    assert.deepStrictEqual([event.customerName, event.orderId, event.invoiceNo, event.total, event.hasGoods], ['Malabar Caterers', o.orderId, o.invoiceNo, 544, true]);
    assert.ok(event.lines[0].creditNoteLineId);
    assert.deepStrictEqual([event.lines[0].godownId, event.lines[0].batchId, event.lines[0].qty], [tid('gdn-chk'), tid('batch-1'), 2]);
    const row = await prisma.outboxEvent.findFirstOrThrow({ where: { key: n.id } });
    assert.strictEqual((row.headers as any).eventType, 'choice.customer.credit_note_issued');
    const everything = JSON.stringify([(await prisma.outboxEvent.findMany()).map((o) => o.value), await prisma.customerAuditLog.findMany(), n]);
    assert.ok(!/costRate|lastPurchaseRate|cost_value/i.test(everything), 'no cost anywhere');
    assert.ok(!/currentOutstanding|creditLimit/.test(JSON.stringify(event)), 'no balance in the event');
  });
  await check('The invoice date (D2-48): held on the note as the invoice\'s business date, sent in the events and the view; none known refuses the raise and the issue', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const day = businessDateOf(o.invoicedAt as Date);
    const n = await goods(o, [2]);
    const row = await prisma.creditNote.findUniqueOrThrow({ where: { id: n.id } });
    assert.deepStrictEqual([fromDbDate(row.invoiceDate), n.invoiceDate], [day, day]);
    const [event] = await events('choice.customer.credit_note_issued');
    assert.deepStrictEqual([event.invoiceNo, event.invoiceDate], [o.invoiceNo, day]);
    // A waiting note (above billing's limit) announces it too
    const waiting = await goods(await creditSale(tid('cust-005'), [{ qty: 25, rate: 259.2 }]), [25]);
    assert.strictEqual(waiting.status, 'AWAITING_APPROVAL');
    assert.strictEqual((await events('choice.customer.credit_note_raised'))[0].invoiceDate, day);
    // On account: no invoice, no date
    const free = await onAccount(100);
    assert.deepStrictEqual([free.invoiceNo, free.invoiceDate], [null, null]);
    // An invoice with no date: refused, nothing written
    const undated = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    (undated as any).invoicedAt = null;
    const count = await prisma.creditNote.count();
    await refused(goods(undated, [1]), 'ORIGINAL_INVOICE_DATE_MISSING', /has no invoice date in the app/);
    assert.strictEqual(await prisma.creditNote.count(), count);
    // A waiting note that lost its date is never issued: the approval is refused and it keeps waiting with no number
    await prisma.creditNote.update({ where: { id: waiting.id }, data: { invoiceDate: null } });
    await refused(approve(waiting.id), 'ORIGINAL_INVOICE_DATE_MISSING', /cannot be issued/);
    const still = await notes.get('CTL', waiting.id);
    assert.deepStrictEqual([still.status, still.cnNo], ['AWAITING_APPROVAL', null]);
  });
  await check('Without reference (D2-52): the customer\'s state is kept for the record; a customer with none is not refused, as the note has no GST', async () => {
    const across = await onAccount(100, tid('cust-008'));
    assert.deepStrictEqual([across.placeOfSupply, across.isInterState], ['29', true]);
    await prisma.customer.update({ where: { id: tid('cust-008') }, data: { stateCode: '' } });
    const none = await onAccount(100, tid('cust-008'));
    assert.deepStrictEqual([none.placeOfSupply, none.isInterState, none.total, none.igstAmount], [null, false, 100, 0]);
  });
  await check('Idempotency: the same key returns the note, a different request on the key is refused, and nothing posts twice', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const body = { kind: 'GOODS_RETURN', orderId: o.orderId, reason: 'GOODS_RETURNED', sourceRequestId: 'same', lines: [{ orderItemId: o.lines[0].lineId, qty: 2 }] } as any;
    const first = await notes.raise(ANJALI, 'CTL', body);
    const before = await outstanding();
    const second = await notes.raise(ANJALI, 'CTL', body);
    assert.strictEqual(second.id, first.id);
    assert.strictEqual(await outstanding(), before);
    assert.strictEqual(await prisma.creditNote.count(), 1);
    await refused(notes.raise(ANJALI, 'CTL', { ...body, kind: 'PRICE_CORRECTION', lines: [{ orderItemId: o.lines[0].lineId, value: 1 }] }), 'REQUEST_KEY_REUSED');
    // The same kind and invoice with other lines is another request too (API test, 11 Nov 2026: it returned the 2-back note)
    await refused(notes.raise(ANJALI, 'CTL', { ...body, lines: [{ orderItemId: o.lines[0].lineId, qty: 1 }] }), 'REQUEST_KEY_REUSED');
    await refused(notes.raise(ANJALI, 'CTL', { ...body, reason: 'DAMAGED_IN_TRANSIT' }), 'REQUEST_KEY_REUSED');
    assert.strictEqual(await prisma.creditNote.count(), 1);
    const otherBilling = person(tid('usr-meera'), [PERMISSIONS.CREDIT_NOTE_RAISE]);
    await refused(notes.raise(otherBilling, 'CTL', body), 'REQUEST_KEY_REUSED');
    // Without reference (D2-52): the same amount on the key is the same note; another amount is another request
    const plain = { kind: 'ON_ACCOUNT', customerId: tid('cust-005'), reason: 'SCHEME', sourceRequestId: 'same-plain', amount: 75 } as any;
    const p1 = await notes.raise(ANJALI, 'CTL', plain);
    assert.strictEqual((await notes.raise(ANJALI, 'CTL', plain)).id, p1.id);
    await refused(notes.raise(ANJALI, 'CTL', { ...plain, amount: 76 }), 'REQUEST_KEY_REUSED');
    assert.strictEqual(await prisma.creditNote.count(), 2);

    const big = await goods(await creditSale(tid('cust-005'), [{ qty: 25, rate: 259.2 }]), [25]);
    const approval = { sourceRequestId: 'appr-1' };
    const a1 = await notes.approve(ARUN, 'CTL', big.id, approval);
    const a2 = await notes.approve(ARUN, 'CTL', big.id, approval);
    assert.strictEqual(a2.cnNo, a1.cnNo);
    assert.strictEqual((await events('choice.customer.credit_note_issued')).length, 3);
  });
  await check('Company scope: another book\'s note, invoice and customer answer as unknown, and each book numbers its own', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const n = await goods(o, [2]);
    await refused(notes.get('FS', n.id), 'CREDIT_NOTE_NOT_FOUND');
    await refused(notes.approve(ARUN, 'FS', n.id, { sourceRequestId: key() }), 'CREDIT_NOTE_NOT_FOUND');
    await refused(notes.reject(ARUN, 'FS', n.id, { sourceRequestId: key(), note: 'x' }), 'CREDIT_NOTE_NOT_FOUND');
    await refused(notes.setOff(ARUN, 'FS', n.id, { sourceRequestId: key() }), 'CREDIT_NOTE_NOT_FOUND');
    await refused(notes.reverse(ARUN, 't', 'FS', n.id, { sourceRequestId: key(), reason: 'x' }), 'CREDIT_NOTE_NOT_FOUND');
    await refused(goods(o, [1], {}, ANJALI, 'FS'), 'ORDER_NOT_FOUND');
    await refused(notes.raise(ANJALI, 'FS', { kind: 'ON_ACCOUNT', customerId: tid('cust-005'), reason: 'SCHEME', sourceRequestId: key(), amount: 10 } as any), 'CUSTOMER_NOT_FOUND');
    assert.strictEqual((await notes.list('FS', { page: 1, limit: 25, skip: 0 } as any)).items.length, 0);
    const fs = await notes.raise(ANJALI, 'FS', { kind: 'ON_ACCOUNT', customerId: tid('cust-fs'), reason: 'SCHEME', sourceRequestId: key(), amount: 10 } as any);
    assert.strictEqual(fs.cnNo, `FS/CN-1/${FY}`);
  });
  await check('The godown\'s sign-off copies back: the credit never changes, the same event twice does nothing', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const n = await goods(o, [6]);
    const before = await outstanding();
    const event = { inspectionId: tid('ins-1'), creditNoteId: n.id, notReceivedQty: 1, inspectedAt: new Date().toISOString(), lines: [{ creditNoteLineId: n.lines[0].id, goodQty: 3, damagedQty: 2, notReceivedQty: 1 }] };
    await notes.handleReturnInspected(event);
    let view = await notes.get('CTL', n.id);
    assert.deepStrictEqual([view.lines[0].goodQty, view.lines[0].damagedQty, view.lines[0].notReceivedQty, view.goodsStage, view.inspectionId], [3, 2, 1, 'NOT_RECEIVED', tid('ins-1')]);
    assert.strictEqual(await outstanding(), before);
    await notes.handleReturnInspected({ ...event, notReceivedQty: 0, lines: [{ creditNoteLineId: n.lines[0].id, goodQty: 6, damagedQty: 0, notReceivedQty: 0 }] });
    assert.strictEqual((await notes.get('CTL', n.id)).lines[0].goodQty, 3, 'a replay changes nothing');
    await notes.handleReturnFlagAcknowledged({ creditNoteId: n.id, acknowledgedAt: new Date().toISOString() });
    view = await notes.get('CTL', n.id);
    assert.ok(view.flagAckAt);
  });
  await check('The series: unpadded, yearly per company, and moved by compliance\'s numbering event above what was used', async () => {
    await prisma.documentSequence.create({ data: { key: `CN:CTL:${FY}`, lastValue: 280, highestIssued: 280 } });
    const n = await onAccount(10);
    assert.strictEqual(n.cnNo, `CTL/CN-281/${FY}`);
    const seq = await prisma.documentSequence.findUniqueOrThrow({ where: { key: `CN:CTL:${FY}` } });
    assert.deepStrictEqual([seq.lastValue, seq.highestIssued], [281, 281]);
    const later = await prisma.$transaction((tx) => nextCreditNoteNo(tx, 'CTL', new Date('2031-04-02T06:00:00Z')));
    assert.strictEqual(later, 'CTL/CN-1/31-32');
    // Rule 46(b): a 17-character number is refused, and the counter rolls back with it
    await prisma.documentSequence.update({ where: { key: `CN:CTL:${FY}` }, data: { lastValue: 999, highestIssued: 999 } });
    await refused(onAccount(10), 'DOC_NO_TOO_LONG');
    assert.strictEqual((await prisma.documentSequence.findUniqueOrThrow({ where: { key: `CN:CTL:${FY}` } })).lastValue, 999);
    assert.strictEqual(await prisma.creditNote.count({ where: { status: 'ISSUED' } }), 1);
  });

  // ---------------------------------------------------------------- Reversal (added to the demo)
  await check('Reversal: opposite entries, keeps the number, deletes nothing, restores the bill and balance, frees the room, no double', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const before = await outstanding();
    const n = await goods(o, [2]);
    const r = await reverse(n.id, 'Wrong invoice');
    assert.deepStrictEqual([r.status, r.cnNo, r.total, r.reversalReason, r.reversedBy, r.onAccount, r.goodsStage], ['REVERSED', n.cnNo, 544, 'Wrong invoice', ARUN.id, 0, 'REVERSED']);
    assert.strictEqual(await outstanding(), before);
    assert.strictEqual(Number((await billOf(o)).pending), Number(o.grandTotal));
    assert.deepStrictEqual(r.allocations.map((a: any) => [a.amount, a.source]), [[544, 'ISSUE'], [-544, 'REVERSAL']]);
    assert.deepStrictEqual(reversedReturns, [n.id], 'goods asked of inventory first');
    assert.strictEqual(await prisma.creditNote.count(), 1);
    assert.strictEqual((await prisma.customerAuditLog.findMany({ where: { action: 'CREDIT_NOTE_REVERSED' } })).length, 1);
    assert.strictEqual((await events('choice.customer.credit_note_reversed')).length, 1);
    const l = await ledger();
    assert.deepStrictEqual(l.entries.filter((e: any) => e.ref === n.cnNo).map((e: any) => [e.kind, e.debit, e.credit]), [['CREDIT_NOTE', 0, 544], ['CREDIT_NOTE', 544, 0]]);
    assert.strictEqual(l.closingBalance, before);
    await refused(reverse(n.id), 'CANCEL_FINAL');
    // Its quantity is free again, and the next note takes the next number
    assert.strictEqual((await goods(o, [10])).cnNo, `CTL/CN-2/${FY}`);
  });
  await check('Reversal: the same key returns the note; a waiting or rejected note cannot be reversed; reason required', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const n = await goods(o, [2]);
    const body = { sourceRequestId: 'rev-1', reason: 'Oops' };
    const first = await notes.reverse(ARUN, 't', 'CTL', n.id, body);
    const again = await notes.reverse(ARUN, 't', 'CTL', n.id, body);
    assert.strictEqual(again.reversedAt, first.reversedAt);
    assert.strictEqual((await events('choice.customer.credit_note_reversed')).length, 1);
    await assert.rejects(validate(ReverseCreditNoteDto, { sourceRequestId: 'x', reason: ' ' }));
    const waiting = await goods(await creditSale(tid('cust-005'), [{ qty: 25, rate: 259.2 }]), [25]);
    await refused(reverse(waiting.id), 'INVALID_STATE');
    await reject(waiting.id);
    await refused(reverse(waiting.id), 'INVALID_STATE');
  });
  await check('Reversal: stock that cannot come back is 409 and nothing moves; a bill that cannot take it back is 409 too', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const n = await goods(o, [2]);
    const before = await outstanding();
    stockGone = true;
    await refused(reverse(n.id), 'RETURN_STOCK_GONE');
    stockGone = false;
    assert.strictEqual((await notes.get('CTL', n.id)).status, 'ISSUED');
    assert.strictEqual(await outstanding(), before);

    const m = await value(o, 100);
    await prisma.customerBill.updateMany({ where: { orderId: o.orderId }, data: { amount: 1 } });
    reversedReturns.length = 0;
    await refused(reverse(m.id), 'BALANCE_NOT_RESTORABLE');
    assert.strictEqual((await notes.get('CTL', m.id)).status, 'ISSUED');
  });
  await check('Reversal: a value-only note never asks inventory; on-account credit goes; a set-off note is 409 SET_AGAINST (F-d)', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const before = await outstanding();
    const plain = await onAccount(400);
    const r = await reverse(plain.id);
    assert.deepStrictEqual(reversedReturns, []);
    assert.strictEqual(r.onAccount, 0);
    assert.strictEqual(await outstanding(), before);
    assert.deepStrictEqual((await ledger()).credits, []);
    // 0.2.0 piece 13a (F-d): a note set against a bill is not reversed; the bill keeps what it took
    const n = await onAccount(1000);
    await notes.setOff(ANJALI, 'CTL', n.id, { sourceRequestId: key(), amount: 300 });
    await refused(reverse(n.id), 'SET_AGAINST', /set against/i);
    assert.strictEqual((await notes.get('CTL', n.id)).status, 'ISSUED');
    assert.strictEqual(Number((await billOf(o)).pending), Number(o.grandTotal) - 300);
  });
  await check('Reversal of a refunded note: 409 SET_AGAINST (F-d), no cash moves', async () => {
    const o = await cashSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }]);
    const n = await goods(o, [1], { refundCash: true });
    const done = await approve(n.id);
    const before = await outstanding();
    const cashBefore = await cash();
    await refused(reverse(done.id), 'SET_AGAINST', /refunded in cash/);
    assert.strictEqual((await notes.get('CTL', n.id)).status, 'ISSUED');
    assert.strictEqual(await cash(), cashBefore);
    assert.strictEqual(await outstanding(), before);
    assert.deepStrictEqual(reversedReturns, [], 'inventory never asked');
  });
  await check('Reversal: 409 IRN_ACTIVE while the e-Invoice is live or still being registered; a cancelled or refused one lets it go', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const n = await value(o, 100);
    irnDefault = null;
    await refused(reverse(n.id), 'IRN_ACTIVE', /still being registered/);
    documents.set(n.id, { creditNoteId: n.id, documentId: tid('doc-irn'), status: 'GENERATED' });
    await refused(reverse(n.id), 'IRN_ACTIVE', /Cancel the e-Invoice first/);
    documents.set(n.id, { creditNoteId: n.id, documentId: tid('doc-irn'), status: 'PENDING_RETRY' });
    await refused(reverse(n.id), 'IRN_ACTIVE');
    assert.strictEqual((await notes.get('CTL', n.id)).status, 'ISSUED');
    documents.set(n.id, { creditNoteId: n.id, documentId: tid('doc-irn'), status: 'CANCELLED' });
    assert.strictEqual((await reverse(n.id)).status, 'REVERSED');
    // A walk-in (no GSTIN) owes no IRN: no document reads as not applicable
    const w = await cashSale(tid('cust-006'), [{ qty: 2, rate: 259.2 }]);
    const m = await goods(w, [1]);
    assert.strictEqual((await reverse(m.id)).status, 'REVERSED');
  });

  // ---------------------------------------------------------------- Lists, preview and invoices
  await check('Preview writes nothing; the invoice list shows what is left; lists filter', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const p: any = await notes.preview('CTL', { kind: 'GOODS_RETURN', orderId: o.orderId, reason: 'GOODS_RETURNED', lines: [{ orderItemId: o.lines[0].lineId, qty: 2 }] } as any);
    assert.deepStrictEqual([p.grandTotal, p.subtotal, p.roundOff, p.approvalReasons.length, p.invoiceNo], [544, 518.4, -0.32, 0, o.invoiceNo]);
    assert.strictEqual(await prisma.creditNote.count(), 0);
    await goods(o, [2]);
    const paid = await cashSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }]);
    const list: any = await notes.invoices('CTL', { page: 1, limit: 25, skip: 0 } as any);
    const row = list.items.find((i: any) => i.id === o.orderId);
    assert.deepStrictEqual([row.lineCount, row.roomLeft, row.openOnBill, row.isCashSale, row.refundable], [1, 2178, 2178, false, 0]);
    // A list row carries no lines since step 2a-2 (0.2.0 A8): one invoice's, with what is left on each, from GET .../invoices/:orderId
    assert.ok(!('lines' in row), 'a list row has lineCount, not the lines');
    const one: any = await notes.invoice('CTL', o.orderId);
    assert.deepStrictEqual([one.lines[0].qtyLeft, one.lines[0].valueLeft, one.roomLeft, one.lineCount], [8, 2073.6, 2178, 1]);
    const cashRow = list.items.find((i: any) => i.id === paid.orderId);
    assert.deepStrictEqual([cashRow.isCashSale, cashRow.refundable], [true, 544]);
    const filtered: any = await notes.list('CTL', { page: 1, limit: 25, skip: 0, status: ['ISSUED'], search: 'CN-1', kind: ['GOODS_RETURN'], customerId: tid('cust-005') } as any);
    assert.strictEqual(filtered.items.length, 1);
    assert.strictEqual(filtered.pagination.totalItems, 1);
    // A list row counts its lines and allocations, one note carries them (0.2.0 A8, off the rows since step 2a-2)
    assert.deepStrictEqual([filtered.items[0].lineCount, 'lines' in filtered.items[0], 'allocations' in filtered.items[0]], [1, false, false]);
    assert.strictEqual((await notes.get('CTL', filtered.items[0].id)).lines.length, 1);
    assert.strictEqual((await notes.list('CTL', { page: 1, limit: 25, skip: 0, status: ['REJECTED'] } as any)).items.length, 0);
    documents.set((filtered.items[0] as any).id, { creditNoteId: filtered.items[0].id, documentId: tid('doc-1'), status: 'DEAD_LETTER', irn: null, ackNo: null, ackDate: null, signedQr: null, isSandbox: true, lastError: 'IRP_VALIDATION_FAILED', reversalFlag: null });
    const flagged = await notes.get('CTL', filtered.items[0].id);
    assert.deepStrictEqual([flagged.einvoiceStatus, flagged.irnFlagged, flagged.einvoice], ['DEAD_LETTER', true, null]);
  });

  // ---------------------------------------------------------------- Concurrency: real row locks
  await check('Concurrency: two notes on one order cannot over-credit, and the numbers stay gapless', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 100 }]);
    const started = await Promise.allSettled(Array.from({ length: 8 }, () => goods(o, [6])));
    const ok = started.filter((s): s is PromiseFulfilledResult<any> => s.status === 'fulfilled');
    const bad = started.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
    assert.strictEqual(ok.length, 1, `${bad.map((b) => codeOf(b.reason)).join(',')}`);
    for (const b of bad) assert.strictEqual(codeOf(b.reason), 'OVER_RETURN', String(b.reason));
    const bill = await billOf(o);
    assert.ok(Number(bill.pending) >= 0);
    assert.strictEqual(Number(bill.pending), Number(o.grandTotal) - ok[0].value.total);

    const v = await creditSale(tid('cust-005'), [{ qty: 10, rate: 100 }]);
    const values = await Promise.allSettled(Array.from({ length: 6 }, () => value(v, 400)));
    const passed = values.filter((s) => s.status === 'fulfilled');
    assert.strictEqual(passed.length, 2, 'only 800 of the 1000 taxable fits two notes of 400');
    const seq = await prisma.documentSequence.findUniqueOrThrow({ where: { key: `CN:CTL:${FY}` } });
    const nos = (await prisma.creditNote.findMany({ where: { cnNo: { not: null } } })).map((n) => Number((n.cnNo as string).split('-')[1].split('/')[0])).sort((a, b) => a - b);
    assert.deepStrictEqual(nos, Array.from({ length: seq.lastValue }, (_, i) => i + 1), 'no gap and no repeat');
    const c = await prisma.customer.findUniqueOrThrow({ where: { id: tid('cust-005') } });
    const open = await prisma.customerBill.aggregate({ where: { customerId: tid('cust-005') }, _sum: { pending: true } });
    const left = await prisma.creditNote.aggregate({ where: { customerId: tid('cust-005'), status: 'ISSUED' }, _sum: { onAccount: true } });
    assert.ok(c.currentOutstanding.equals(dec(open._sum.pending).minus(dec(left._sum.onAccount))), 'outstanding = open bills - credit on account');
    // loadOpenBills is raw SQL with the literal pending > 0 (the partial index's predicate): the same bills Prisma finds, as Decimals
    const open5 = (await standing.loadOpenBills([tid('cust-005')], undefined, 20)).get(tid('cust-005'));
    const raw = open5?.bills ?? [];
    const viaPrisma = await prisma.customerBill.findMany({ where: { customerId: tid('cust-005'), pending: { gt: 0 } }, select: { id: true, pending: true } });
    assert.deepStrictEqual(raw.map((b) => b.id).sort(), viaPrisma.map((b) => b.id).sort());
    // 0.2.0 A1: the figures are PostgreSQL's sums over the same bills
    assert.strictEqual(open5?.totals?.count ?? 0, viaPrisma.length, 'billsTotal counts every open bill');
    assert.ok(raw.every((b) => b.pending instanceof Prisma.Decimal && b.pending.gt(0) && b.dueDate instanceof Date), 'Decimal pending above zero, a Date due date');
  });
  await check('Concurrency: double approval and double reversal post once; refunds never take office cash below zero', async () => {
    const big = await goods(await creditSale(tid('cust-005'), [{ qty: 25, rate: 259.2 }]), [25]);
    const before = await outstanding();
    const approved = await Promise.allSettled([approve(big.id), approve(big.id), approve(big.id)]);
    assert.strictEqual(approved.filter((s) => s.status === 'fulfilled').length, 1);
    assert.strictEqual(await outstanding(), before - big.total);
    const reversals = await Promise.allSettled([reverse(big.id), reverse(big.id), reverse(big.id)]);
    assert.strictEqual(reversals.filter((s) => s.status === 'fulfilled').length, 1);
    assert.strictEqual(await outstanding(), before);

    await prisma.officeCashBook.update({ where: { companyId: 'CTL' }, data: { balance: 600 } });
    const waiting: any[] = [];
    for (let i = 0; i < 5; i += 1) waiting.push(await goods(await cashSale(tid('cust-006'), [{ qty: 2, rate: 259.2 }]), [2], { refundCash: true }));
    const paid = await Promise.allSettled(waiting.map((w) => approve(w.id)));
    const passed = paid.filter((s) => s.status === 'fulfilled');
    assert.strictEqual(passed.length, 1);
    for (const p of paid) if (p.status === 'rejected') assert.strictEqual(codeOf(p.reason), 'OFFICE_CASH_SHORT');
    assert.ok((await cash()) >= 0);
  });

  // ---------------------------------------------------------------- Demo Scenario 22 (testing-and-demo-script.md 15h), the money side
  await check('Scenario 22: CN Rs 544, then 1,050 and 105, a refund of 272, office cash 7,422, net sales 1,295, returns 1,971', async () => {
    const head = (name: string) => prisma.expenseHead.create({ data: { companyId: 'CTL', name } });
    const [tea, loading, anantha, malabar] = await Promise.all([
      head('Tea and snacks'),
      head('Loading and unloading'),
      prisma.bankAccount.create({ data: { companyId: 'CTL', name: 'Anantha' } }),
      prisma.bankAccount.create({ data: { companyId: 'CTL', name: 'Malabar' } }),
    ]);
    const billing = person(tid('usr-anjali'), [PERMISSIONS.PETTY_CASH_RAISE]);
    // Steps 1 and 2: petty cash, cash to the MD and Contra
    await office.raisePetty('CTL', billing, { sourceRequestId: key(), headId: tea.id, paidTo: 'Tea stall', amount: 350 });
    assert.strictEqual(await cash(), 9650);
    const big: any = await office.raisePetty('CTL', billing, { sourceRequestId: key(), headId: loading.id, paidTo: 'Loading crew', amount: 2500 });
    assert.strictEqual(big.status, 'AWAITING_APPROVAL');
    await office.approvePetty('CTL', ARUN, big.id, { sourceRequestId: key(), note: 'Festival load' });
    assert.strictEqual(await cash(), 7150);
    await office.cashToMd('CTL', billing, { sourceRequestId: key(), amount: 5000 });
    assert.strictEqual(await cash(), 2150);
    await office.recordContra('CTL', billing, { sourceRequestId: key(), type: 'WITHDRAWAL', amount: 8000, fromBankId: anantha.id });
    assert.strictEqual(await cash(), 10150);
    await office.recordContra('CTL', billing, { sourceRequestId: key(), type: 'DEPOSIT', amount: 3000, toBankId: malabar.id });
    assert.strictEqual(await cash(), 7150);
    await office.recordContra('CTL', billing, { sourceRequestId: key(), type: 'BANK_TO_BANK', amount: 1000, fromBankId: anantha.id, toBankId: malabar.id });
    assert.strictEqual(await cash(), 7150);

    // Step 3: goods returned against an invoice
    const before = await outstanding();
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    assert.strictEqual(Number(o.grandTotal), 2722);
    const n1 = await goods(o, [2]);
    assert.deepStrictEqual([n1.cnNo, n1.subtotal, n1.total, n1.status], [`CTL/CN-1/${FY}`, 518.4, 544, 'ISSUED']);
    assert.strictEqual(await outstanding(), before + 2722 - 544);

    // Step 4: above the limit, rejected; on account, set off; a price correction
    const held = await onAccount(6300);
    assert.deepStrictEqual([held.status, held.cnNo, held.total], ['AWAITING_APPROVAL', null, 6300]);
    await reject(held.id, 'Scheme not agreed');
    const n2 = await onAccount(1050);
    assert.deepStrictEqual([n2.cnNo, n2.total, n2.onAccount], [`CTL/CN-2/${FY}`, 1050, 1050]);
    assert.strictEqual((await notes.setOff(ANJALI, 'CTL', n2.id, { sourceRequestId: key() })).onAccount, 0);
    const n3 = await value(o, 100);
    assert.deepStrictEqual([n3.cnNo, n3.total], [`CTL/CN-3/${FY}`, 105]);
    assert.strictEqual(await outstanding(), before + 2722 - 544 - 1050 - 105);

    // Step 5: a cash refund on a cash sale
    const cashInvoice = await cashSale(tid('cust-006'), [{ qty: 2, rate: 259.2 }]);
    assert.strictEqual(Number(cashInvoice.grandTotal), 544);
    const refund = await goods(cashInvoice, [1], { refundCash: true });
    assert.deepStrictEqual([refund.status, refund.cnNo, refund.total], ['AWAITING_APPROVAL', null, 272]);
    const paid = await approve(refund.id);
    assert.deepStrictEqual([paid.cnNo, paid.cashRefunded], [`CTL/CN-4/${FY}`, 272]);
    assert.strictEqual(await cash(), 6878);

    // Step 7: the closing moves the counted cash to office cash (its own code is tested in exercise.ts)
    await book.receive(prisma as any, { companyId: 'CTL', kind: 'COUNTER_CLOSING', ref: 'closing', amount: 544, narration: 'Counter closing', actorId: tid('usr-anjali') });
    assert.strictEqual(await cash(), 7422);

    // Step 8: the figures Phase 7's report and dashboard read, from the contract views
    const [totals] = await prisma.$queryRaw<any[]>`
      SELECT SUM(total)::float8 AS total, SUM(to_bills)::float8 AS to_bills, SUM(on_account)::float8 AS on_account, SUM(cash_refunded)::float8 AS cash_refunded, COUNT(*)::int AS notes
        FROM v_analytics_credit_notes WHERE company_id = 'CTL' AND status = 'ISSUED'`;
    assert.deepStrictEqual(totals, { total: 1971, to_bills: 1699, on_account: 0, cash_refunded: 272, notes: 4 });
    const gross = Number(o.grandTotal) + Number(cashInvoice.grandTotal);
    assert.strictEqual(gross, 3266);
    assert.strictEqual(gross - totals.total, 1295, 'net sales');
    const byKind = await prisma.$queryRaw<any[]>`SELECT kind, COUNT(*)::int AS count, SUM(total)::float8 AS value FROM v_analytics_credit_notes WHERE status = 'ISSUED' GROUP BY kind ORDER BY kind`;
    assert.deepStrictEqual(byKind.map((r) => [r.kind, r.count, r.value]), [['GOODS_RETURN', 2, 816], ['ON_ACCOUNT', 1, 1050], ['PRICE_CORRECTION', 1, 105]]);
  });

  // ---------------------------------------------------------------- The contract views
  await check('Views: ledger moves add up to the outstanding, the number shows on v_document_sequences, activity carries the order, no cost column', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 10, rate: 259.2 }]);
    const n = await goods(o, [2]);
    const refundSale = await cashSale(tid('cust-005'), [{ qty: 2, rate: 259.2 }]);
    const refund = await approve((await goods(refundSale, [1], { refundCash: true })).id);
    const undone = await reverse((await value(o, 100)).id);
    const [moves] = await prisma.$queryRaw<{ sum: number }[]>`SELECT SUM(amount)::float8 AS sum FROM v_customer_ledger_moves WHERE customer_id = ${tid('cust-005')}::uuid`;
    assert.strictEqual(moves.sum, await outstanding());
    const seq = await prisma.$queryRaw<any[]>`SELECT series_key, company_id, next_value, highest_issued FROM v_document_sequences WHERE series_key = 'CN'`;
    assert.deepStrictEqual(seq.map((r) => [r.series_key, r.company_id, Number(r.next_value), Number(r.highest_issued)]), [['CN', 'CTL', 4, 3]]);
    const [row] = await prisma.$queryRaw<any[]>`SELECT cn_no, status, on_account FROM v_credit_notes WHERE credit_note_id = ${n.id}::uuid`;
    assert.strictEqual(row.cn_no, n.cnNo);
    const [line] = await prisma.$queryRaw<any[]>`SELECT qty::float8 AS qty, taxable::float8 AS taxable, hsn_code, good_qty FROM v_analytics_credit_note_lines WHERE credit_note_id = ${n.id}::uuid`;
    assert.deepStrictEqual([line.qty, line.taxable, line.hsn_code, line.good_qty], [2, 518.4, '0401', null]);
    const [analytic] = await prisma.$queryRaw<any[]>`SELECT customer_name, goods_stage, against_bills, to_bills::float8 AS to_bills FROM v_analytics_credit_notes WHERE credit_note_id = ${n.id}::uuid`;
    assert.deepStrictEqual([analytic.customer_name, analytic.goods_stage, analytic.against_bills, analytic.to_bills], ['Malabar Caterers', 'WITH_GODOWN', o.invoiceNo, 544]);
    const [reversedRow] = await prisma.$queryRaw<any[]>`SELECT to_bills::float8 AS to_bills, status FROM v_analytics_credit_notes WHERE credit_note_id = ${undone.id}::uuid`;
    assert.deepStrictEqual([reversedRow.to_bills, reversedRow.status], [0, 'REVERSED']);
    const activity = await prisma.$queryRaw<any[]>`SELECT action, order_id, refs FROM v_activity_customer WHERE action LIKE 'CREDIT_NOTE%' ORDER BY at`;
    assert.ok(activity.some((a) => a.action === 'CREDIT_NOTE_ISSUED' && a.order_id === o.orderId && a.refs.creditNoteId === n.id && a.refs.customerName === 'Malabar Caterers'));
    assert.ok(activity.some((a) => a.action === 'CREDIT_NOTE_APPROVED' && a.refs.cnNo === refund.cnNo));
    assert.ok(activity.some((a) => a.action === 'CREDIT_NOTE_REVERSED' && a.refs.creditNoteId === undone.id));
    const columns = await prisma.$queryRaw<any[]>`SELECT table_name, column_name FROM information_schema.columns WHERE table_name IN ('v_credit_notes', 'v_analytics_credit_notes', 'v_analytics_credit_note_lines') AND column_name ILIKE '%cost%'`;
    assert.deepStrictEqual(columns, []);
    const grants = await prisma.$queryRaw<any[]>`SELECT table_name FROM information_schema.role_table_grants WHERE grantee = 'choice_customer_reader' AND table_name IN ('v_credit_notes', 'v_analytics_credit_notes', 'v_analytics_credit_note_lines')`;
    assert.strictEqual(grants.length, 3);
  });

  await check('Ledger by keyset: pages of 2 walk the same entries and balances as one page, opening balance carried, closing = outstanding', async () => {
    const whole = await customers.getLedger('CTL', tid('cust-005'), { page: 1, limit: 100, skip: 0 } as any);
    const walked: any[] = [];
    let page: any = await customers.getLedger('CTL', tid('cust-005'), { page: 1, limit: 2, skip: 0 } as any);
    assert.strictEqual(page.openingBalance, 0);
    for (let guard = 0; guard < 200; guard += 1) {
      if (walked.length) assert.strictEqual(page.openingBalance, walked[walked.length - 1].balance, 'each page starts where the last ended');
      walked.push(...page.entries);
      if (!page.nextCursor) break;
      page = await customers.getLedger('CTL', tid('cust-005'), { page: 1, limit: 2, skip: 0, cursor: page.nextCursor } as any);
    }
    assert.deepStrictEqual(walked.map((e) => [e.id, e.balance]), whole.entries.map((e: any) => [e.id, e.balance]));
    assert.strictEqual(whole.closingBalance, await outstanding());
    if (whole.entries.length) assert.strictEqual(whole.entries[whole.entries.length - 1].balance, whole.closingBalance);
    await assert.rejects(customers.getLedger('CTL', tid('cust-005'), { page: 1, limit: 2, skip: 0, cursor: 'eyJ2IjoxfQ' } as any), (e: any) => e.response?.error === 'INVALID_CURSOR');
  });

  // ---------------------------------------------------------------- The web client review of 19 Nov 2026: filters, totals and reads on the server
  /** The godown's sign-off of a one-line goods note, with some quantity not received. */
  const inspect = (n: any, notReceived: number) =>
    notes.handleReturnInspected({
      inspectionId: tid(`ins-${n.id}`),
      creditNoteId: n.id,
      notReceivedQty: notReceived,
      inspectedAt: new Date().toISOString(),
      lines: [{ creditNoteLineId: n.lines[0].id, goodQty: Number(n.lines[0].qty) - notReceived, damagedQty: 0, notReceivedQty: notReceived }],
    });
  const idsOf = (page: any) => page.items.map((i: any) => i.id).sort();
  const sumOf = (ns: any[]) => Math.round(ns.reduce((s, n) => s + n.total, 0) * 100) / 100;

  await check('Credit notes flag=OPEN (A1): goods credited, found not received and not acknowledged, filtered in the database; ACKNOWLEDGED apart', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 30, rate: 100 }]);
    const withGodown = await goods(o, [1]);
    const open = await goods(o, [2]);
    const back = await goods(o, [3]);
    const acked = await goods(o, [4]);
    const undone = await goods(o, [5]);
    const plain = await onAccount(50);
    await inspect(open, 1);
    await inspect(back, 0);
    await inspect(acked, 2);
    await notes.handleReturnFlagAcknowledged({ creditNoteId: acked.id, acknowledgedAt: new Date().toISOString() });
    await inspect(undone, 1);
    await reverse(undone.id);
    const page = (extra: object): Promise<any> => notes.list('CTL', { page: 1, limit: 25, skip: 0, ...extra } as any);
    const opened = await page({ flag: 'OPEN' });
    assert.deepStrictEqual(idsOf(opened), [open.id]);
    assert.deepStrictEqual([opened.items[0].goodsStage, opened.items[0].flagAckAt, opened.pagination.totalItems], ['NOT_RECEIVED', null, 1]);
    assert.deepStrictEqual(opened.summary, { count: 1, total: open.total, capped: false });
    // Left out, each for its reason: still with the godown, all back, acknowledged, reversed, no goods
    const stages = new Map((await page({})).items.map((n: any) => [n.id, n.goodsStage]));
    assert.deepStrictEqual([withGodown, back, acked, undone, plain].map((n) => stages.get(n.id)), ['WITH_GODOWN', 'BACK', 'NOT_RECEIVED', 'REVERSED', 'NONE']);
    assert.deepStrictEqual(idsOf(await page({ flag: 'ACKNOWLEDGED' })), [acked.id]);
    assert.strictEqual((await page({ flag: 'OPEN', status: ['REJECTED'] })).items.length, 0);
    assert.deepStrictEqual(idsOf(await page({ flag: 'OPEN', search: open.cnNo })), [open.id]);
    // Paged like any other filter: the cursor carries on inside the filter
    const first = await page({ flag: 'OPEN', limit: 1 });
    assert.strictEqual(first.nextCursor, null);
    await validate(ListCreditNotesQueryDto, { flag: 'OPEN' });
    await validate(ListCreditNotesQueryDto, { flag: 'ACKNOWLEDGED' });
    await assert.rejects(validate(ListCreditNotesQueryDto, { flag: 'PENDING' }));
  });

  await check('Credit notes summary (B14): count and total of every note the filters match, from the database; null on the cursor path', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 30, rate: 100 }]);
    const a = await goods(o, [2]);
    const b = await value(o, 100);
    const c = await onAccount(80, tid('cust-008'));
    settingsValue.creditNoteLimit = dec(10);
    const waiting = await onAccount(60);
    settingsValue.creditNoteLimit = dec(5000);
    assert.strictEqual(waiting.status, 'AWAITING_APPROVAL');
    const all: any = await notes.list('CTL', { page: 1, limit: 2, skip: 0 } as any);
    assert.strictEqual(all.items.length, 2, 'the page is 2 notes');
    assert.deepStrictEqual(all.summary, { count: 4, total: sumOf([a, b, c, waiting]), capped: false }, 'the summary is every match, not the page');
    const summaryOf = async (company: string, extra: object) => (await notes.list(company, { page: 1, limit: 25, skip: 0, ...extra } as any)).summary;
    assert.deepStrictEqual(await summaryOf('CTL', { status: ['ISSUED'] }), { count: 3, total: sumOf([a, b, c]), capped: false });
    assert.deepStrictEqual(await summaryOf('CTL', { status: ['ISSUED', 'AWAITING_APPROVAL'], limit: 1 }), { count: 4, total: sumOf([a, b, c, waiting]), capped: false }, 'a status at a time, summed');
    assert.deepStrictEqual(await summaryOf('CTL', { customerId: tid('cust-008') }), { count: 1, total: c.total, capped: false });
    assert.deepStrictEqual(await summaryOf('CTL', { status: ['REJECTED'] }), { count: 0, total: 0, capped: false });
    assert.deepStrictEqual(await summaryOf('FS', {}), { count: 0, total: 0, capped: false });
    assert.strictEqual(await summaryOf('CTL', { limit: 2, page: 2, skip: 2 }), null, 'a later page has none');
    const next: any = await notes.list('CTL', { page: 1, limit: 2, skip: 0, cursor: all.nextCursor } as any);
    assert.deepStrictEqual([next.items.length, next.summary], [2, null]);
  });

  await check('GET /receivables/receipts/:id (B8): one receipt as the list shows it; another book\'s or an unknown id is 404 RECEIPT_NOT_FOUND', async () => {
    const paid = await cashSale(tid('cust-005'), [{ qty: 2, rate: 100 }]);
    const listed: any = (await receivables.listReceipts('CTL', { page: 1, limit: 25, skip: 0 } as any)).items.find((r: any) => r.orderId === paid.orderId);
    assert.ok(listed, 'the sale has a receipt');
    assert.deepStrictEqual(await receivables.getReceipt('CTL', listed.id), listed);
    for (const [company, id] of [['FS', listed.id], ['CTL', tid('rct-unknown')]]) {
      let err: any;
      try {
        await receivables.getReceipt(company, id);
      } catch (e) {
        err = e;
      }
      assert.strictEqual(err?.getStatus?.(), 404, `${company} ${id}`);
      assert.strictEqual(codeOf(err), 'RECEIPT_NOT_FOUND');
      assert.strictEqual(messageOf(err), `Receipt ${id} does not exist`);
    }
    const reflector = new Reflector();
    const perm = (name: 'getReceipt' | 'listReceipts') => reflector.get<string[]>(PERMISSIONS_KEY, ReceivablesController.prototype[name] as any);
    assert.deepStrictEqual(perm('getReceipt'), perm('listReceipts'));
    assert.deepStrictEqual(perm('getReceipt'), ['customer:ledger_view', 'receivables:collect']);
  });

  await check('Ledger newest first (B7): entriesOrder=desc pages the same rows backwards, each row with the balance after it', async () => {
    const threeDaysAgo = addDays(businessToday(), -3);
    await prisma.customerBill.create({ data: { companyId: 'CTL', customerId: tid('cust-005'), ref: 'OB-1', opening: true, billDate: toDbDate(threeDaysAgo), dueDate: toDbDate(threeDaysAgo), amount: 700, pending: 700 } });
    // As the opening service does: an opening bill raises the customer's outstanding (the ledger's total is the outstanding, 0.2.0 Q2)
    await prisma.customer.update({ where: { id: tid('cust-005') }, data: { currentOutstanding: { increment: 700 } } });
    const o1 = await creditSale(tid('cust-005'), [{ qty: 5, rate: 100 }]);
    await cashSale(tid('cust-005'), [{ qty: 1, rate: 100 }]);
    await goods(o1, [2]);
    await creditSale(tid('cust-005'), [{ qty: 3, rate: 50 }]);
    await onAccount(40);
    const q = (extra: object): Promise<any> => customers.getLedger('CTL', tid('cust-005'), { page: 1, limit: 100, skip: 0, ...extra } as any);
    const rows = (r: any) => r.entries.map((e: any) => [e.id, e.balance]);
    const oldest = await q({});
    assert.ok(oldest.entries.length >= 7, `${oldest.entries.length} entries`);
    const newest = await q({ entriesOrder: 'desc' });
    assert.deepStrictEqual(rows(newest), [...rows(oldest)].reverse());
    assert.deepStrictEqual([newest.openingBalance, newest.nextCursor], [0, null]);
    // Pages of 2, newest first: the next page's newest row ends on the balance this page's oldest row started from
    const walked: any[] = [];
    let page: any = await q({ limit: 2, entriesOrder: 'desc' });
    for (let guard = 0; guard < 50; guard += 1) {
      walked.push(...rows(page));
      if (!page.nextCursor) break;
      const next: any = await q({ limit: 2, entriesOrder: 'desc', cursor: page.nextCursor });
      assert.strictEqual(next.entries[0].balance, page.openingBalance, 'pages join on the balance');
      page = next;
    }
    assert.deepStrictEqual(walked, rows(newest));
    assert.strictEqual(page.openingBalance, 0, 'the last page starts from nothing');
    // A window: from today leaves out the opening bill; its 700 is the balance before the oldest row, in either order
    const today = businessToday();
    const ascToday = await q({ from: today });
    const descToday = await q({ from: today, entriesOrder: 'desc' });
    assert.deepStrictEqual([ascToday.openingBalance, descToday.openingBalance], [700, 700]);
    assert.deepStrictEqual(rows(descToday), [...rows(ascToday)].reverse());
    const upToYesterday = await q({ to: addDays(businessToday(), -1), entriesOrder: 'desc' });
    assert.deepStrictEqual(upToYesterday.entries.map((e: any) => [e.kind, e.balance]), [['OPENING_BILL', 700]]);
    assert.strictEqual(upToYesterday.openingBalance, 0);
    // A cursor works only in the order it was made in
    const firstAsc = await q({ limit: 2 });
    await refused(q({ limit: 2, entriesOrder: 'desc', cursor: firstAsc.nextCursor }), 'INVALID_CURSOR', /different sort order/);
    await validate(CustomerLedgerQueryDto, { entriesOrder: 'desc' });
    await assert.rejects(validate(CustomerLedgerQueryDto, { entriesOrder: 'newest' }));
  });

  await check('Customers overview (B6): age bucket and overdue filtered in the database with the paging; a summary for the filters in force', async () => {
    // 0.1.0: "dueDate" is a DATE, written as the business date's UTC midnight
    const due = (daysAgo: number) => toDbDate(addDays(businessToday(), -daysAgo));
    const bill = (customerId: string, ref: string, dueDate: Date, pending: number, companyId = 'CTL') =>
      prisma.customerBill.create({ data: { companyId, customerId, ref, opening: true, billDate: toDbDate(addDays(fromDbDate(dueDate), -15)), dueDate, amount: Math.max(pending, 100), pending } });
    await bill(tid('cust-005'), 'OB-OLD', due(40), 1000);
    await bill(tid('cust-005'), 'OB-NEXT', due(-1), 500);
    await bill(tid('cust-008'), 'OB-RECENT', due(3), 200);
    await bill(tid('cust-008'), 'OB-WEEK', due(8), 150);
    await bill(tid('cust-006'), 'OB-PAID', due(10), 0);
    await bill(tid('cust-fs'), 'OB-FS', due(40), 900, 'FS');
    for (const [id, owed] of [[tid('cust-005'), 1500], [tid('cust-008'), 350], [tid('cust-fs'), 900]] as const) await prisma.customer.update({ where: { id }, data: { currentOutstanding: owed } });
    const overview = (extra: object): Promise<any> => receivables.getOverview('CTL', { page: 1, limit: 25, skip: 0, ...extra } as any);
    const ids = (r: any) => r.items.map((i: any) => i.customerId);

    const everyone = await overview({});
    // Those who owe the same are in the order of their ids, in the sort's direction
    assert.deepStrictEqual(ids(everyone), [tid('cust-005'), tid('cust-008'), ...[tid('cust-sister-fs'), tid('cust-006')].sort().reverse()]);
    // The server's bucket filter keeps exactly the customers whose own row shows money in that bucket
    for (const { key } of AGE_BUCKETS) {
      const expected = everyone.items.filter((r: any) => r.buckets.find((b: any) => b.key === key).amount > 0).map((r: any) => r.customerId);
      const got = await overview({ bucket: [key] });
      assert.deepStrictEqual(ids(got), expected, key);
      assert.deepStrictEqual([got.pagination.totalItems, got.filtered.customers], [expected.length, expected.length], key);
    }
    assert.deepStrictEqual(ids(await overview({ bucket: ['D30_PLUS'] })), [tid('cust-005')]);
    assert.deepStrictEqual(ids(await overview({ bucket: ['D0_7', 'D8_15'] })), [tid('cust-008')]);
    assert.deepStrictEqual(ids(await overview({ overdue: true })), everyone.items.filter((r: any) => r.overdueAmount > 0).map((r: any) => r.customerId));
    assert.deepStrictEqual(ids(await overview({ overdue: true })), [tid('cust-005'), tid('cust-008')]);
    assert.deepStrictEqual(ids(await overview({ overdue: false })), [tid('cust-sister-fs'), tid('cust-006')].sort().reverse(), 'owing the same: by id, in the sort direction');
    assert.deepStrictEqual(ids(await overview({ overdue: true, search: 'malabar' })), [tid('cust-005')]);
    assert.deepStrictEqual(ids(await overview({ overdue: true, bucket: ['CURRENT'] })), [tid('cust-005')]);
    assert.deepStrictEqual(ids(await overview({ search: '%' })), [], 'a wildcard is searched for as text');

    const old = await overview({ bucket: ['D30_PLUS'] });
    assert.deepStrictEqual(
      [old.filtered.customers, old.filtered.totalOutstanding, old.filtered.customersWithOutstanding, old.filtered.overdueCustomers, old.filtered.overdueTotal],
      [1, 1500, 1, 1, 1000],
    );
    assert.deepStrictEqual(old.filtered.buckets.map((b: any) => [b.key, b.amount, b.bills, b.customers]), [
      ['CURRENT', 500, 1, 1],
      ['D0_7', 0, 0, 0],
      ['D8_15', 0, 0, 0],
      ['D16_30', 0, 0, 0],
      ['D30_PLUS', 1000, 1, 1],
    ]);
    // The whole book's summary does not move with the filters; with none in force the filtered one says the same
    assert.deepStrictEqual(old.summary, everyone.summary);
    assert.deepStrictEqual(everyone.filtered.buckets.map((b: any) => [b.key, b.amount, b.bills]), everyone.summary.buckets.map((b: any) => [b.key, b.amount, b.bills]));
    assert.deepStrictEqual(
      [everyone.filtered.customers, everyone.filtered.totalOutstanding, everyone.filtered.customersWithOutstanding, everyone.filtered.overdueTotal, everyone.filtered.overdueCustomers],
      [4, 1850, 2, 1350, 2],
    );
    assert.deepStrictEqual([everyone.summary.totalOutstanding, everyone.summary.overdueTotal], [1850, 1350]);
    // Paging and order stay on the server
    const second = await overview({ sortBy: 'name', sortOrder: 'asc', limit: 1, page: 2, skip: 1 });
    // A later numbered page counts nothing it has not read (Q3, step 2a-2): the rows seen so far and one more while more follow,
    // marked "at least"; the summaries are page 1's alone
    assert.deepStrictEqual([ids(second), second.pagination.totalItems, second.pagination.totalCapped], [[tid('cust-005')], 3, true]);
    assert.deepStrictEqual([second.summary, second.filtered], [null, null]);
    assert.deepStrictEqual(ids(await overview({ ownerId: 'UNASSIGNED' })), [tid('cust-005'), tid('cust-008'), tid('cust-006')]);
    const parsed: any = await validate(ReceivablesOverviewQueryDto, { bucket: 'D0_7,D30_PLUS', overdue: 'true' });
    assert.deepStrictEqual([parsed.bucket, parsed.overdue], [['D0_7', 'D30_PLUS'], true]);
    assert.strictEqual(((await validate(ReceivablesOverviewQueryDto, { overdue: 'false' })) as any).overdue, false);
    await assert.rejects(validate(ReceivablesOverviewQueryDto, { bucket: 'D60_PLUS' }));
    await assert.rejects(validate(ReceivablesOverviewQueryDto, { overdue: 'yes' }));
  });

  // ---------------------------------------------------------------- Release 0.1.0, S2 and M3 (S2-BUILD-CONTRACT.md section 2)
  await check('0.1.0: due dates are DATEs; due today is not overdue, yesterday is, in the views and the code alike', async () => {
    const today = businessToday();
    const bill = (customerId: string, ref: string, due: string, pending: number) =>
      prisma.customerBill.create({ data: { companyId: 'CTL', customerId, ref, opening: true, billDate: toDbDate(addDays(due, -15)), dueDate: toDbDate(due), amount: pending, pending } });
    await bill(tid('cust-005'), 'DUE-TODAY', today, 100);
    await bill(tid('cust-005'), 'DUE-YESTERDAY', addDays(today, -1), 200);
    await bill(tid('cust-005'), 'DUE-TOMORROW', addDays(today, 1), 400);
    await prisma.customer.update({ where: { id: tid('cust-005') }, data: { currentOutstanding: 700 } });
    // A bill from order-sales' event keeps the date it carries, whatever this process's time zone
    await receivables.handleChargedToAccount({ orderId: tid('ord-due'), companyId: 'CTL', customerId: tid('cust-008'), invoiceNo: `CW-09999/${FY}`, amount: 300, billedAt: new Date().toISOString(), dueDate: addDays(today, 30) });
    const stored = await prisma.$queryRaw<{ ref: string; due: string; type: string }[]>`SELECT ref, "dueDate"::text AS due, pg_typeof("dueDate")::text AS type FROM customer_bills ORDER BY ref`;
    assert.deepStrictEqual(stored.map((b) => [b.ref, b.due, b.type]), [
      [`CW-09999/${FY}`, addDays(today, 30), 'date'],
      ['DUE-TODAY', today, 'date'],
      ['DUE-TOMORROW', addDays(today, 1), 'date'],
      ['DUE-YESTERDAY', addDays(today, -1), 'date'],
    ]);
    const [snap] = await prisma.$queryRaw<any[]>`SELECT overdue_amount::float8 AS overdue, oldest_overdue_due_date::text AS oldest, pg_typeof(oldest_overdue_due_date)::text AS type, oldest_overdue_ref, credit_cycle, active FROM v_customer_credit_snapshot WHERE customer_id = ${tid('cust-005')}::uuid`;
    assert.deepStrictEqual([snap.overdue, snap.oldest, snap.type, snap.oldest_overdue_ref, snap.credit_cycle, snap.active], [200, addDays(today, -1), 'date', 'DUE-YESTERDAY', null, true]);
    const days = await prisma.$queryRaw<{ bill_id: string; overdue_days: number }[]>`SELECT b.ref AS bill_id, v.overdue_days FROM v_analytics_open_bills v JOIN customer_bills b ON b.id = v.bill_id WHERE v.customer_id = ${tid('cust-005')}::uuid ORDER BY b.ref`;
    assert.deepStrictEqual(days.map((d) => [d.bill_id, Number(d.overdue_days)]), [['DUE-TODAY', 0], ['DUE-TOMORROW', 0], ['DUE-YESTERDAY', 1]]);
    const [aged] = await prisma.$queryRaw<any[]>`SELECT not_due::float8 AS not_due, d0_7::float8 AS d0_7, overdue::float8 AS overdue, oldest_days, credit_cycle FROM v_analytics_customers WHERE customer_id = ${tid('cust-005')}::uuid`;
    assert.deepStrictEqual([aged.not_due, aged.d0_7, aged.overdue, aged.oldest_days, aged.credit_cycle], [500, 200, 200, 1, null]);
    // The code reads the same DATE the same way: the open-bills overdue filter (0.2.0 A3), ageing and the credit check
    const ledger = (overdue?: boolean): Promise<any> => customers.getOpenBills('CTL', tid('cust-005'), { page: 1, limit: 25, skip: 0, overdue } as any);
    assert.deepStrictEqual((await ledger(true)).items.map((b: any) => [b.ref, b.dueDate, b.daysOverdue, b.bucket]), [['DUE-YESTERDAY', addDays(today, -1), 1, 'D0_7']]);
    assert.deepStrictEqual((await ledger(false)).items.map((b: any) => [b.ref, b.dueDate, b.daysOverdue]), [['DUE-TODAY', today, 0], ['DUE-TOMORROW', addDays(today, 1), 0]]);
    const credit: any = await standing.checkCredit('CTL', tid('cust-005'), 0);
    assert.deepStrictEqual([credit.standing.overdueAmount, credit.standing.oldestOverdueDays, credit.customer.creditCycle, credit.customer.active], [200, 1, null, true]);
    const overview = (extra: object): Promise<any> => receivables.getOverview('CTL', { page: 1, limit: 25, skip: 0, ...extra } as any);
    const row = (await overview({ overdue: true })).items.find((r: any) => r.customerId === tid('cust-005'));
    assert.deepStrictEqual(row.buckets.map((b: any) => [b.key, b.amount]), [['CURRENT', 500], ['D0_7', 200], ['D8_15', 0], ['D16_30', 0], ['D30_PLUS', 0]]);
    assert.deepStrictEqual((await overview({ bucket: ['D0_7'] })).items.map((r: any) => r.customerId), [tid('cust-005')]);
  });

  await check('P9: a bill stores its business date and the moment beside it, a cheque date is a date, every instant is timestamptz, and the views take the zone from business_time_zone()', async () => {
    // The event's invoice date is kept; without one, the bill takes billedAt's business date in the business zone (IST midnight)
    await receivables.handleChargedToAccount({ orderId: tid('ord-p9-a'), companyId: 'CTL', customerId: tid('cust-008'), invoiceNo: 'CW-09991/26-27', amount: 100, billedAt: '2026-11-21T19:00:00.000Z', invoiceDate: '2026-11-22', dueDate: '2026-12-22' });
    await receivables.handleChargedToAccount({ orderId: tid('ord-p9-b'), companyId: 'CTL', customerId: tid('cust-008'), invoiceNo: 'CW-09992/26-27', amount: 100, billedAt: '2026-11-21T18:29:59.999Z', dueDate: '2026-12-21' });
    const bills = await prisma.$queryRaw<any[]>`
      SELECT id, ref, "billDate"::text AS bill_date, pg_typeof("billDate")::text AS bill_type, "billedAt", pg_typeof("billedAt")::text AS at_type
        FROM customer_bills WHERE ref IN ('CW-09991/26-27', 'CW-09992/26-27') ORDER BY ref`;
    assert.deepStrictEqual(bills.map((b) => [b.ref, b.bill_date, b.bill_type, b.billedAt.toISOString(), b.at_type]), [
      ['CW-09991/26-27', '2026-11-22', 'date', '2026-11-21T19:00:00.000Z', 'timestamp with time zone'],
      ['CW-09992/26-27', '2026-11-21', 'date', '2026-11-21T18:29:59.999Z', 'timestamp with time zone'],
    ]);
    const [viewed] = await prisma.$queryRaw<any[]>`SELECT bill_date::text AS bill_date, pg_typeof(bill_date)::text AS type FROM v_customer_bills WHERE bill_ref = 'CW-09991/26-27'`;
    assert.deepStrictEqual([viewed.bill_date, viewed.type], ['2026-11-22', 'date']);
    const [open] = await prisma.$queryRaw<any[]>`SELECT bill_date::text AS bill_date, pg_typeof(bill_date)::text AS type FROM v_customer_open_bills WHERE bill_ref = 'CW-09991/26-27'`;
    assert.deepStrictEqual([open.bill_date, open.type], ['2026-11-22', 'date']);
    // The ledger moves keep an instant: a sale's bill when it was raised, an opening bill the start of its day in the business zone
    await prisma.customerBill.create({ data: { companyId: 'CTL', customerId: tid('cust-008'), ref: 'OB-P9', opening: true, billDate: toDbDate('2026-11-01'), dueDate: toDbDate('2026-11-30'), amount: 50, pending: 50 } });
    const moves = await prisma.$queryRaw<any[]>`SELECT ref, at, pg_typeof(at)::text AS type FROM v_customer_ledger_moves WHERE ref IN ('CW-09991/26-27', 'OB-P9') ORDER BY ref`;
    assert.deepStrictEqual(moves.map((m) => [m.ref, m.at.toISOString(), m.type]), [
      ['CW-09991/26-27', '2026-11-21T19:00:00.000Z', 'timestamp with time zone'],
      ['OB-P9', '2026-10-31T18:30:00.000Z', 'timestamp with time zone'],
    ]);
    // A cheque collected against the bill keeps the date written on it, as a date, in the API answer and the Tally view
    const paid: any = await receivables.recordCollection(ARUN, 'CTL', {
      customerId: tid('cust-008'),
      allocation: 'SELECTED',
      billIds: [bills[0].id],
      components: [{ mode: 'CHEQUE', amount: 100, reference: '004512', bankName: 'Demo Bank', chequeDate: '2026-11-25' }],
    } as any);
    assert.strictEqual(paid.receipt.components[0].chequeDate, '2026-11-25');
    const [tender] = await prisma.$queryRaw<any[]>`SELECT cheque_date::text AS cheque_date, pg_typeof(cheque_date)::text AS type FROM v_tally_receipt_tenders WHERE doc_id = ${paid.receipt.id}::uuid`;
    assert.deepStrictEqual([tender.cheque_date, tender.type], ['2026-11-25', 'date']);
    // The zone the views use is the deployment's, written by scripts/set-business-zone.js, and "today" there is the module's
    const [zone] = await prisma.$queryRaw<{ zone: string; today: string }[]>`SELECT business_time_zone() AS zone, (now() AT TIME ZONE business_time_zone())::date::text AS today`;
    assert.deepStrictEqual([zone.zone, zone.today], [BUSINESS_ZONE, businessToday()]);
    // No column, in a table or a view, is left as timestamp without time zone
    const plain = await prisma.$queryRaw<{ col: string }[]>`
      SELECT table_name || '.' || column_name AS col FROM information_schema.columns
       WHERE table_schema = current_schema() AND data_type = 'timestamp without time zone' ORDER BY 1`;
    assert.deepStrictEqual(plain.map((c) => c.col), []);
  });

  await check('0.1.0: a terms change reaches the contract views and the Tally key; deactivation leaves lists; the owner view names its login', async () => {
    const today = businessToday();
    await prisma.customerBill.create({ data: { companyId: 'CTL', customerId: tid('cust-005'), ref: 'OPEN-1', opening: true, billDate: toDbDate(today), dueDate: toDbDate(addDays(today, 15)), amount: 100, pending: 100 } });
    await prisma.customer.update({ where: { id: tid('cust-005') }, data: { currentOutstanding: 100 } });
    const key = async () => (await prisma.$queryRaw<{ key: string; credit_cycle: unknown }[]>`SELECT key, credit_cycle FROM v_tally_customers WHERE customer_id = ${tid('cust-005')}::uuid`)[0];
    const before = await key();
    assert.deepStrictEqual(before, { key: '|15|', credit_cycle: null });
    await customers.updateCreditTerms(ARUN, 'CTL', tid('cust-005'), { creditCycle: { kind: 'MONTHLY', payDay: 5 }, reason: 'Pays on the 5th' } as any);
    const after = await key();
    assert.deepStrictEqual(after, { key: '|15|{"kind": "MONTHLY", "payDay": 5}', credit_cycle: { kind: 'MONTHLY', payDay: 5 } }, 'a new key queues the ledger ALTER');
    const [snap] = await prisma.$queryRaw<any[]>`SELECT credit_cycle, credit_days FROM v_customer_credit_snapshot WHERE customer_id = ${tid('cust-005')}::uuid`;
    assert.deepStrictEqual([snap.credit_cycle, snap.credit_days], [{ kind: 'MONTHLY', payDay: 5 }, 15]);
    const [analytics] = await prisma.$queryRaw<any[]>`SELECT credit_cycle FROM v_analytics_customers WHERE customer_id = ${tid('cust-005')}::uuid`;
    assert.deepStrictEqual(analytics.credit_cycle, { kind: 'MONTHLY', payDay: 5 });
    const [kept] = await prisma.$queryRaw<{ due: string }[]>`SELECT "dueDate"::text AS due FROM customer_bills WHERE ref = 'OPEN-1'`;
    assert.strictEqual(kept.due, addDays(today, 15), 'the open bill keeps its due date');
    const [audit] = await prisma.customerAuditLog.findMany({ where: { customerId: tid('cust-005'), action: 'CUSTOMER_CREDIT_TERMS_CHANGED' } });
    assert.deepStrictEqual([audit.reason, audit.detail], ['Pays on the 5th', `Malabar Caterers (${tid('cust-005')}): Credit cycle Days → Monthly, due 5th (1 open bill keeps its due date): Pays on the 5th`]);
    // Back to Days: a database NULL, so the key ends empty again
    await customers.updateCreditTerms(ARUN, 'CTL', tid('cust-005'), { creditCycle: null, creditDays: 21, reason: 'Back to days' } as any);
    assert.deepStrictEqual(await key(), { key: '|21|', credit_cycle: null });
    // M3: deactivated, out of the customer list and the snapshot's active; back with includeInactive
    await customers.setActive(ARUN, 'CTL', tid('cust-005'), false, { reason: 'Closed' });
    await customers.setActive(ARUN, 'CTL', tid('cust-006'), false, { reason: 'Walk-in counter retired' });
    const [inactive] = await prisma.$queryRaw<any[]>`SELECT active FROM v_customer_credit_snapshot WHERE customer_id = ${tid('cust-005')}::uuid`;
    assert.strictEqual(inactive.active, false);
    const list = async (extra: object) => ((await customers.searchCustomers('CTL', { page: 1, limit: 25, skip: 0, ...extra } as any)) as any).items.map((c: any) => c.id);
    assert.ok(!(await list({})).includes(tid('cust-005')) && !(await list({})).includes(tid('cust-006')));
    assert.ok((await list({ includeInactive: true })).includes(tid('cust-005')));
    // The receivables overview never hides a debt: cust-005 owes ₹100.00 on an open bill and stays, marked inactive; cust-006
    // owes nothing and is left out unless includeInactive
    const overview = (extra: object): Promise<any> => receivables.getOverview('CTL', { page: 1, limit: 25, skip: 0, ...extra } as any);
    const shown = await overview({});
    assert.deepStrictEqual(shown.items.filter((r: any) => !r.active).map((r: any) => [r.customerId, r.currentOutstanding, r.openBills, r.customer.active]), [[tid('cust-005'), 100, 1, false]]);
    assert.ok(!shown.items.some((r: any) => r.customerId === tid('cust-006')), 'an inactive customer owing nothing is left out');
    assert.ok(shown.filtered.totalOutstanding >= 100 && shown.filtered.buckets[0].amount >= 100, 'its debt is in the filtered summary');
    assert.deepStrictEqual((await overview({ includeInactive: true })).items.filter((r: any) => !r.active).map((r: any) => r.customerId).sort(), [tid('cust-005'), tid('cust-006')]);
    assert.strictEqual(((await customers.getCustomer('CTL', tid('cust-005'))) as any).active, false, 'one customer still reads by id');
    // The owner's login on the analytics owner view
    await prisma.collectionOwner.deleteMany({ where: { id: { in: [tid('own-db-1'), tid('own-db-2')] } } });
    await prisma.collectionOwner.create({ data: { id: tid('own-db-1'), companyId: 'CTL', name: 'Divya', nameKey: 'divya', tallyGroup: 'DB-DIVYA', staffUserId: tid('usr-divya') } });
    await prisma.collectionOwner.create({ data: { id: tid('own-db-2'), companyId: 'CTL', name: 'Lekha', nameKey: 'lekha', tallyGroup: 'DB-LEKHA' } });
    const owners = await prisma.$queryRaw<{ owner_id: string; staff_user_id: string | null }[]>`SELECT owner_id, staff_user_id FROM v_analytics_collection_owners WHERE owner_id IN (${tid('own-db-1')}::uuid, ${tid('own-db-2')}::uuid) ORDER BY owner_id`;
    assert.deepStrictEqual(owners, [{ owner_id: tid('own-db-1'), staff_user_id: tid('usr-divya') }, { owner_id: tid('own-db-2'), staff_user_id: null }]);
    await prisma.collectionOwner.deleteMany({ where: { id: { in: [tid('own-db-1'), tid('own-db-2')] } } });
    // The new columns come last, and the reader may read every one of these views
    const last = async (view: string, n: number) =>
      (await prisma.$queryRaw<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = ${view} ORDER BY ordinal_position`).slice(-n).map((c) => c.column_name);
    assert.deepStrictEqual(await last('v_customer_credit_snapshot', 5), ['credit_cycle', 'active', 'min_shelf_life_days', 'price_level_id', 'price_level_code']);
    assert.deepStrictEqual(await last('v_analytics_customers', 2), ['credit_cycle', 'channel_key']);
    assert.deepStrictEqual(await last('v_analytics_collection_owners', 1), ['staff_user_id']);
    assert.deepStrictEqual(await last('v_tally_customers', 2), ['credit_cycle', 'price_level_code']);
    const grants = await prisma.$queryRaw<{ table_name: string }[]>`SELECT DISTINCT table_name FROM information_schema.role_table_grants WHERE grantee = 'choice_customer_reader' AND privilege_type = 'SELECT' AND table_name IN ('v_customer_credit_snapshot', 'v_analytics_customers', 'v_analytics_collection_owners', 'v_tally_customers', 'v_customer_open_bills') ORDER BY table_name`;
    assert.deepStrictEqual(grants.map((g) => g.table_name), ['v_analytics_collection_owners', 'v_analytics_customers', 'v_customer_credit_snapshot', 'v_customer_open_bills', 'v_tally_customers']);
  });

  await check('0.1.0 A7: a minimum shelf life is saved under the row lock with its audit line, reaches the snapshot order-sales reads, and the database refuses one past 365', async () => {
    const snapshot = async () => (await prisma.$queryRaw<{ days: number }[]>`SELECT min_shelf_life_days AS days FROM v_customer_credit_snapshot WHERE customer_id = ${tid('cust-006')}::uuid`)[0].days;
    assert.strictEqual(await snapshot(), 0, 'no minimum by default');
    const view: any = await customers.updateShelfLife(ARUN, 'CTL', tid('cust-006'), { minShelfLifeDays: 30, reason: 'Takes a month of shelf life' } as any);
    assert.strictEqual(view.minShelfLifeDays, 30);
    assert.strictEqual(await snapshot(), 30);
    const lines = await prisma.customerAuditLog.findMany({ where: { customerId: tid('cust-006'), action: 'CUSTOMER_SHELF_LIFE_CHANGED' } });
    assert.deepStrictEqual(lines.map((l) => [l.reason, l.actorId]), [['Takes a month of shelf life', ARUN.id]]);
    assert.match(lines[0].detail, /: minimum shelf life none → 30 days: Takes a month of shelf life$/);
    // The same value again writes nothing; the CHECK keeps the column in range whatever writes it
    await customers.updateShelfLife(ARUN, 'CTL', tid('cust-006'), { minShelfLifeDays: 30, reason: 'Again' } as any);
    assert.strictEqual(await prisma.customerAuditLog.count({ where: { customerId: tid('cust-006'), action: 'CUSTOMER_SHELF_LIFE_CHANGED' } }), 1);
    await assert.rejects(prisma.$executeRaw`UPDATE customers SET "minShelfLifeDays" = 366 WHERE id = ${tid('cust-006')}::uuid`, /customers_min_shelf_life_days_range/);
    await assert.rejects(prisma.$executeRaw`UPDATE customers SET "minShelfLifeDays" = -1 WHERE id = ${tid('cust-006')}::uuid`, /customers_min_shelf_life_days_range/);
    await customers.updateShelfLife(ARUN, 'CTL', tid('cust-006'), { minShelfLifeDays: 0, reason: 'Back to none' } as any);
    assert.strictEqual(await snapshot(), 0);
  });

  // ---------------------------------------------------------------- Stage 3: bring-in from Tally (tally-bring-in-contract.md, demo a5)
  const origin = (masterId: number, voucherNo: string | null = null, voucherDate = businessToday()) => ({ masterId, voucherNo, voucherDate });
  const tallyKey = (step: string) => `tally-bring-in:diff-${++keys}:${step}`;
  /** 409 BRING_IN_REFUSED with the rule's own code in details.reason, and the demo's words. */
  async function bringInRefusedAs(run: Promise<unknown>, reason: string, message?: RegExp) {
    let err: any;
    try {
      await run;
    } catch (e) {
      err = e;
    }
    assert.ok(err, `expected BRING_IN_REFUSED (${reason}), and it passed`);
    assert.strictEqual(err.getStatus?.(), 409, `got ${codeOf(err)}: ${messageOf(err)}`);
    assert.strictEqual(codeOf(err), 'BRING_IN_REFUSED', `got ${codeOf(err)}: ${messageOf(err)}`);
    assert.strictEqual(err.getResponse().details.reason, reason, `reason was ${err.getResponse().details.reason}: ${messageOf(err)}`);
    if (message) assert.ok(message.test(messageOf(err)), `message was: ${messageOf(err)}`);
  }
  const receiptIn = (body: Record<string, unknown>) =>
    tallyReceipts.bringIn(ARUN, 'CTL', { dryRun: false, sourceRequestId: tallyKey('receipt'), tallyOrigin: origin(4471, 'R-12'), ...body } as any) as Promise<any>;
  const noteIn = (body: Record<string, unknown>) =>
    notes.bringInFromTally(ARUN, 'CTL', { dryRun: false, sourceRequestId: tallyKey('credit-note'), tallyOrigin: origin(5100, 'CN-300'), ...body } as any) as Promise<any>;

  await check("Tally receipt: Agst Ref bills fall, the outstanding falls, Tally's number kept, cash lands in office cash as FROM_TALLY", async () => {
    const a = await creditSale(tid('cust-005'), [{ qty: 10, rate: 100 }]);
    const b = await creditSale(tid('cust-005'), [{ qty: 4, rate: 100 }]);
    const before = await outstanding();
    const yesterday = addDays(businessToday(), -1);
    const k = tallyKey('receipt');
    const body = { dryRun: false, sourceRequestId: k, tallyOrigin: origin(4471, 'R-12', yesterday), customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 600 }, { billRef: b.invoiceNo, amount: 420 }], tenders: [{ mode: 'CASH', amount: 300 }, { mode: 'BANK', amount: 720 }] };
    const done: any = await tallyReceipts.bringIn(ARUN, 'CTL', body as any);
    // S1-17: Tally's number, kept as issued (not on the RCT series), and the series untouched
    assert.strictEqual(done.docNo, 'R-12');
    assert.strictEqual(await prisma.documentSequence.count({ where: { key: { startsWith: 'RCT:' } } }), 0);
    assert.strictEqual(Number((await billOf(a)).pending), Number(a.grandTotal) - 600);
    assert.strictEqual(Number((await billOf(b)).pending), 0);
    assert.strictEqual(await outstanding(), before - 1020);
    const r = await prisma.receipt.findUniqueOrThrow({ where: { id: done.docId }, include: { components: true, allocations: true } });
    assert.deepStrictEqual([r.context, r.cashCustody, Number(r.cashAmount), Number(r.total), r.tallyMasterId, r.tallyVoucherNo, r.tallyBroughtInBy, r.sourceRequestId], ['COLLECTION', 'OFFICE', 300, 1020, 4471, 'R-12', ARUN.id, k]);
    assert.strictEqual(r.origin, 'TALLY', 'D2-40: brought in from Tally');
    assert.deepStrictEqual(wallClock(BUSINESS_ZONE, r.createdAt), { date: yesterday, minutes: 12 * 60 }, 'an earlier voucher date is 12:00 that day in the business zone');
    assert.deepStrictEqual(r.components.map((c) => [c.mode, Number(c.amount), c.reference]).sort(), [['BANK', 720, 'Tally 4471'], ['CASH', 300, null]]);
    const line = await prisma.officeCashEntry.findFirstOrThrow({ where: { kind: 'FROM_TALLY' } });
    assert.deepStrictEqual([line.ref, Number(line.cashIn), line.narration, line.voucherId], [done.docNo, 300, 'Receipt from Malabar Caterers entered in Tally', done.docId]);
    // As the demo's postOfficeCash: the book line is dated when it is posted, while the receipt keeps the voucher's date
    assert.strictEqual(fromDbDate(line.date), businessToday(), 'the office cash line is dated today, not the voucher date');
    assert.strictEqual(await cash(), 10300);
    const minted = (await events('choice.customer.receipt_minted')).find((e) => e.receiptId === done.docId);
    assert.deepStrictEqual([minted.fromTally, minted.tallyMasterId], [true, 4471]);
    const audit = await prisma.customerAuditLog.findFirstOrThrow({ where: { action: 'COLLECTION' } });
    assert.ok(/brought in from Tally voucher R-12 \(master id 4471/.test(audit.detail), audit.detail);
    assert.strictEqual((audit.refs as any).fromTally, true);
    // A repeat returns the first result; a dry run of a step already applied passes with it
    assert.deepStrictEqual(await tallyReceipts.bringIn(ARUN, 'CTL', body as any), done);
    assert.deepStrictEqual(await tallyReceipts.bringIn(ARUN, 'CTL', { ...body, dryRun: true } as any), { ok: true, ...done });
    assert.strictEqual(await prisma.receipt.count(), 1);
    await refused(tallyReceipts.bringIn(ARUN, 'CTL', { ...body, allocations: [{ billRef: a.invoiceNo, amount: 1 }], tenders: [{ mode: 'CASH', amount: 1 }] } as any), 'REQUEST_KEY_REUSED');
  });

  await check('Tally receipt: a dry run checks every rule and keeps nothing, not even a number', async () => {
    const a = await creditSale(tid('cust-005'), [{ qty: 10, rate: 100 }]);
    const ok = await receiptIn({ dryRun: true, customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 500 }], tenders: [{ mode: 'CASH', amount: 500 }] });
    assert.deepStrictEqual(ok, { ok: true });
    assert.deepStrictEqual([await prisma.receipt.count(), await prisma.officeCashEntry.count({ where: { kind: 'FROM_TALLY' } }), await cash(), Number((await billOf(a)).pending)], [0, 0, 10000, Number(a.grandTotal)]);
    assert.strictEqual(await prisma.documentSequence.count({ where: { key: { startsWith: 'RCT:' } } }), 0);
    await bringInRefusedAs(receiptIn({ dryRun: true, customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 5000 }], tenders: [{ mode: 'CASH', amount: 5000 }] }), 'OVERPAYMENT', /has only .* open in the app, and Tally received/);
    assert.strictEqual((await receiptIn({ customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 500 }], tenders: [{ mode: 'CASH', amount: 500 }] })).docNo, 'R-12');
  });

  await check("Tally receipt keeps Tally's number (S1-17): on the RCT series the series moves past it, a number already used is refused, never renumbered", async () => {
    const a = await creditSale(tid('cust-005'), [{ qty: 10, rate: 100 }]);
    const take = (voucherNo: string | null, amount: number) =>
      tallyReceipts.bringIn(ARUN, 'CTL', { dryRun: false, sourceRequestId: tallyKey('receipt'), tallyOrigin: origin(4480 + amount, voucherNo), customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount }], tenders: [{ mode: 'CASH', amount }] } as any) as Promise<any>;
    // Written as Tally may write it: held in the series' own spelling (Tally's text in tallyVoucherNo), the series moved past 7
    const kept = await take(`rct-7/${FY}`, 10);
    assert.strictEqual(kept.docNo, `RCT-00007/${FY}`);
    assert.strictEqual((await prisma.receipt.findUniqueOrThrow({ where: { id: kept.docId } })).tallyVoucherNo, `rct-7/${FY}`);
    const seq = await prisma.documentSequence.findUniqueOrThrow({ where: { key: `RCT:CTL:${FY}` } });
    assert.deepStrictEqual([seq.lastValue, seq.highestIssued], [7, 7]);
    // The same number spelt or padded otherwise is the same number: refused, nothing written
    await bringInRefusedAs(take(`RCT-00007/${FY}`, 20), 'NUMBER_USED', new RegExp(`already has receipt RCT-00007/${FY}\\. Two documents cannot share a number`));
    await bringInRefusedAs(take(`Rct-007/${FY}`, 25), 'NUMBER_USED', new RegExp(`already has receipt Rct-007/${FY} \\(as RCT-00007/${FY}\\)`));
    assert.strictEqual(await prisma.receipt.count(), 1);
    // No number in Tally (0.2.0 step 4-4): kept without one, never minted; the series stays at 7, the text says so (never "null")
    const bare = await take(null, 30);
    assert.strictEqual(bare.docNo, null);
    const bareRow = await prisma.receipt.findUniqueOrThrow({ where: { id: bare.docId } });
    assert.deepStrictEqual([bareRow.receiptNo, bareRow.origin, bareRow.tallyVoucherNo], [null, 'TALLY', null]);
    const after = await prisma.documentSequence.findUniqueOrThrow({ where: { key: `RCT:CTL:${FY}` } });
    assert.deepStrictEqual([after.lastValue, after.highestIssued], [7, 7]);
    const bareLine = await prisma.customerAuditLog.findFirstOrThrow({ where: { action: 'COLLECTION', refs: { path: ['receiptId'], equals: bare.docId } } });
    assert.ok(bareLine.detail.startsWith('Receipt (no number in Tally): ') && bareLine.detail.includes('Tally gave it no number: kept without one') && !bareLine.detail.includes('null'), bareLine.detail);
    // A repeat answers the same receipt, still without a number
    assert.deepStrictEqual(await tallyReceipts.bringIn(ARUN, 'CTL', { dryRun: false, sourceRequestId: bareRow.sourceRequestId, tallyOrigin: origin(4510, null), customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 30 }], tenders: [{ mode: 'CASH', amount: 30 }] } as any), { docId: bare.docId, docNo: null });
  });

  await check('Tally receipt refusals: bill not open for the customer, more than pending, tenders not the bills, unknown customer; nothing written', async () => {
    const a = await creditSale(tid('cust-005'), [{ qty: 2, rate: 100 }]);
    await creditSale(tid('cust-008'), [{ qty: 2, rate: 100 }]);
    await bringInRefusedAs(receiptIn({ customerId: tid('cust-005'), allocations: [{ billRef: 'CW-99999/26-27', amount: 10 }], tenders: [{ mode: 'CASH', amount: 10 }] }), 'BILL_NOT_OPEN', /Bill CW-99999\/26-27 is not open for Malabar Caterers in the app/);
    await bringInRefusedAs(receiptIn({ customerId: tid('cust-008'), allocations: [{ billRef: a.invoiceNo, amount: 10 }], tenders: [{ mode: 'CASH', amount: 10 }] }), 'BILL_NOT_OPEN', /not open for Mangalore Foods/);
    await bringInRefusedAs(receiptIn({ customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 211 }], tenders: [{ mode: 'CASH', amount: 211 }] }), 'OVERPAYMENT', /has only ₹210\.00 open/);
    await bringInRefusedAs(receiptIn({ customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 100 }], tenders: [{ mode: 'CASH', amount: 90 }] }), 'COLLECTION_AMOUNT_MISMATCH');
    await bringInRefusedAs(receiptIn({ customerId: tid('cust-nobody'), allocations: [{ billRef: a.invoiceNo, amount: 100 }], tenders: [{ mode: 'CASH', amount: 100 }] }), 'CUSTOMER_NOT_FOUND', /not in the app/);
    await bringInRefusedAs(receiptIn({ customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 100 }], tenders: [{ mode: 'BANK', bankId: tid('bank-none'), amount: 100 }] }), 'BANK_NOT_FOUND');
    assert.deepStrictEqual([await prisma.receipt.count(), Number((await billOf(a)).pending), await cash()], [0, 210, 10000]);
  });

  await check('Tally receipt cash never reaches the counter drawer: the custody is OFFICE, so the closing does not expect it', async () => {
    const a = await creditSale(tid('cust-005'), [{ qty: 2, rate: 100 }]);
    await receiptIn({ customerId: tid('cust-005'), allocations: [{ billRef: a.invoiceNo, amount: 210 }], tenders: [{ mode: 'CASH', amount: 210 }] });
    const desk = await prisma.receipt.aggregate({ where: { companyId: 'CTL', context: 'COLLECTION', cashCustody: 'DESK' }, _sum: { cashAmount: true } });
    assert.strictEqual(Number(desk._sum.cashAmount ?? 0), 0);
    const drawer = await prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`SELECT SUM(amount) AS amount FROM v_analytics_drawer_cash WHERE company_id = 'CTL'`;
    assert.strictEqual(Number(drawer[0]?.amount ?? 0), 0);
  });

  await check("Tally credit note against an invoice: Tally's number, issued at once, no approval even above the limit, the series continues after it", async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 100, rate: 100 }]);
    const before = await outstanding();
    const cnNo = `CTL/CN-300/${FY}`;
    const done = await noteIn({ customerId: tid('cust-005'), cnNo, invoiceNo: o.invoiceNo, lines: [{ itemId: tid('item-milk'), qty: 60 }], tallyTotal: 6300 });
    assert.strictEqual(done.docNo, cnNo);
    const n = await notes.get('CTL', done.docId);
    assert.deepStrictEqual([n.status, n.kind, n.cnNo, n.total, n.approvalReasons, n.reason, n.note, n.hasGoods, n.goodsStage, n.fromTally, n.tallyMasterId], ['ISSUED', 'GOODS_RETURN', cnNo, 6300, [], 'OTHER', 'Entered directly in Tally', true, 'WITH_GODOWN', true, 5100]);
    assert.strictEqual(n.einvoiceStatus, 'NOT_APPLICABLE', 'no IRN for a note brought in from Tally');
    assert.strictEqual(n.origin, 'TALLY', 'D2-40: the API shows origin; fromTally is worked out from it');
    assert.strictEqual(Number((await billOf(o)).pending), Number(o.grandTotal) - 6300);
    assert.strictEqual(await outstanding(), before - 6300);
    const issued = (await events('choice.customer.credit_note_issued')).find((e) => e.creditNoteId === done.docId);
    assert.deepStrictEqual([issued.fromTally, issued.tallyMasterId, issued.tallyVoucherNo, issued.cnNo, issued.hasGoods], [true, 5100, 'CN-300', cnNo, true]);
    assert.strictEqual((await events('choice.customer.credit_note_raised')).length, 0, 'nobody is asked to approve it');
    const seq = await prisma.documentSequence.findUniqueOrThrow({ where: { key: `CN:CTL:${FY}` } });
    assert.deepStrictEqual([seq.lastValue, seq.highestIssued], [300, 300]);
    assert.strictEqual((await onAccount(100)).cnNo, `CTL/CN-301/${FY}`, "the next note the app mints follows Tally's");
    const audit = await prisma.customerAuditLog.findFirstOrThrow({ where: { action: 'CREDIT_NOTE_ISSUED', customerId: tid('cust-005') }, orderBy: { createdAt: 'asc' } });
    assert.ok(/brought in from Tally voucher CN-300 .*no approval, no IRN/.test(audit.detail), audit.detail);
  });

  await check('Tally credit note refusals: number used, total differs, item not on the invoice, no such invoice, over-return; nothing written', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 5, rate: 100 }]);
    const first = await noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-40/${FY}`, invoiceNo: o.invoiceNo, lines: [{ itemId: tid('item-milk'), qty: 1 }], tallyTotal: 105 });
    const count = await prisma.creditNote.count();
    await bringInRefusedAs(noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-40/${FY}`, invoiceNo: o.invoiceNo, lines: [{ itemId: tid('item-milk'), qty: 1 }], tallyTotal: 105 }), 'CREDIT_NOTE_NUMBER_USED', /already has credit note CTL\/CN-40/);
    await bringInRefusedAs(noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-41/${FY}`, invoiceNo: o.invoiceNo, lines: [{ itemId: tid('item-milk'), qty: 1 }], tallyTotal: 110 }), 'TALLY_TOTAL_DIFFERS', /The app's arithmetic gives ₹105\.00 for this note, Tally says ₹110\.00/);
    await bringInRefusedAs(noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-41/${FY}`, invoiceNo: o.invoiceNo, lines: [{ itemId: tid('item-ghee'), qty: 1 }], tallyTotal: 105 }), 'LINE_REQUIRED', new RegExp(`${tid('item-ghee')} is not on CW-`));
    await bringInRefusedAs(noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-41/${FY}`, invoiceNo: 'CW-77777/26-27', lines: [{ itemId: tid('item-milk'), qty: 1 }], tallyTotal: 105 }), 'ORDER_NOT_FOUND', /no such invoice for Malabar Caterers/);
    await bringInRefusedAs(noteIn({ customerId: tid('cust-008'), cnNo: `CTL/CN-41/${FY}`, invoiceNo: o.invoiceNo, lines: [{ itemId: tid('item-milk'), qty: 1 }], tallyTotal: 105 }), 'ORDER_NOT_FOUND');
    await bringInRefusedAs(noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-41/${FY}`, invoiceNo: o.invoiceNo, lines: [{ itemId: tid('item-milk'), qty: 5 }], tallyTotal: 525 }), 'OVER_RETURN', /more than the 4 Nos left/);
    assert.strictEqual(await prisma.creditNote.count(), count);
    assert.strictEqual((await prisma.documentSequence.findUniqueOrThrow({ where: { key: `CN:CTL:${FY}` } })).lastValue, 40);
    // A dry run: every check, nothing kept, the series not moved
    assert.deepStrictEqual(await noteIn({ dryRun: true, customerId: tid('cust-005'), cnNo: `CTL/CN-90/${FY}`, invoiceNo: o.invoiceNo, lines: [{ itemId: tid('item-milk'), qty: 1 }], tallyTotal: 105 }), { ok: true });
    assert.strictEqual(await prisma.creditNote.count(), count);
    assert.strictEqual((await prisma.documentSequence.findUniqueOrThrow({ where: { key: `CN:CTL:${FY}` } })).lastValue, 40);
    assert.ok(first.docId);
  });

  await check("Tally credit note on Tally's own prefix: kept as issued, the CN series never moved; a number past 16 characters is refused (S1-17)", async () => {
    const done = await noteIn({ customerId: tid('cust-005'), cnNo: 'TCN-900', invoiceNo: null, lines: [], tallyTotal: 105 });
    assert.strictEqual(done.docNo, 'TCN-900');
    assert.strictEqual(await prisma.documentSequence.count({ where: { key: { startsWith: 'CN:' } } }), 0, 'before S1-17 TCN-900 moved the series to 900');
    assert.strictEqual((await onAccount(100)).cnNo, `CTL/CN-1/${FY}`);
    await bringInRefusedAs(noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-12345/${FY}`, invoiceNo: null, lines: [], tallyTotal: 105 }), 'DOC_NO_TOO_LONG', /longer than the 16 characters/);
    // The series' own spelling of a used number is the same number
    await bringInRefusedAs(noteIn({ customerId: tid('cust-005'), cnNo: `ctl/cn-01/${FY}`, invoiceNo: null, lines: [], tallyTotal: 105 }), 'CREDIT_NOTE_NUMBER_USED');
  });

  await check('Tally credit note without reference (D2-52): a financial note is Tally\'s total, no GST, credit left on account; item lines with no invoice are refused', async () => {
    const before = await outstanding();
    const count = await prisma.creditNote.count();
    await bringInRefusedAs(
      noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-12/${FY}`, invoiceNo: null, lines: [{ itemId: tid('item-milk'), value: 100 }, { itemId: tid('item-curd'), qty: 2, rate: 50 }], tallyTotal: 210 }),
      'GOODS_NEED_INVOICE',
      /item lines but is set against no invoice/,
    );
    assert.strictEqual(await prisma.creditNote.count(), count);
    const done = await noteIn({ customerId: tid('cust-005'), cnNo: `CTL/CN-12/${FY}`, invoiceNo: null, lines: [], tallyTotal: 210.5 });
    const n = await notes.get('CTL', done.docId);
    assert.deepStrictEqual([n.kind, n.status, n.total, n.cgstAmount, n.igstAmount, n.onAccount, n.hasGoods, n.orderId, n.lines.length, n.withReference], ['ON_ACCOUNT', 'ISSUED', 210.5, 0, 0, 210.5, false, null, 0, false]);
    assert.strictEqual(await outstanding(), before - 210.5);
  });

  await check("Tally office cash: MD, petty (PAID to 'Entered in Tally', no approval), Contra both ways and bank to bank, Tally's numbers", async () => {
    const bank = await prisma.bankAccount.create({ data: { companyId: 'CTL', name: 'SBI 1234567890', tallyName: 'SBI A/c' } });
    const other = await prisma.bankAccount.create({ data: { companyId: 'CTL', name: 'HDFC', tallyName: 'HDFC A/c' } });
    const head = await prisma.expenseHead.create({ data: { companyId: 'CTL', name: 'Fuel', tallyName: 'FUEL EXPENSES' } });
    const base = (masterId: number) => ({ dryRun: false, sourceRequestId: tallyKey('office'), tallyOrigin: origin(masterId, `P-${masterId}`) });
    const md: any = await office.bringInMd('CTL', ARUN, { ...base(1), amount: 1000 } as any);
    assert.strictEqual(md.docNo, 'P-1', "S1-17: Tally's number, kept as issued");
    const mdRow = await prisma.mdCashVoucher.findUniqueOrThrow({ where: { id: md.docId } });
    assert.deepStrictEqual([mdRow.note, mdRow.debitLedger, mdRow.creditLedger, mdRow.tallyMasterId], ['Brought in from Tally', 'CASH TAKEN BY MD', 'CASH IN HAND - OFFICE', 1]);
    const petty: any = await office.bringInPetty('CTL', ARUN, { ...base(2), headId: head.id, amount: 3000 } as any);
    const pettyRow = await prisma.pettyVoucher.findUniqueOrThrow({ where: { id: petty.docId } });
    assert.deepStrictEqual([petty.docNo, pettyRow.status, pettyRow.paidTo, pettyRow.note, pettyRow.decidedBy, pettyRow.tallyMasterId], ['P-2', 'PAID', 'Entered in Tally', 'Brought in from Tally', null, 2]);
    assert.ok(pettyRow.paidAt, 'paid at once, above the 2000 limit too');
    const dep: any = await office.bringInContra('CTL', ARUN, { ...base(3), type: 'DEPOSIT', toBankId: bank.id, amount: 2000 } as any);
    const wd: any = await office.bringInContra('CTL', ARUN, { ...base(4), type: 'WITHDRAWAL', fromBankId: other.id, amount: 500 } as any);
    const b2b: any = await office.bringInContra('CTL', ARUN, { ...base(5), type: 'BANK_TO_BANK', fromBankId: bank.id, toBankId: other.id, amount: 700 } as any);
    assert.deepStrictEqual([dep.docNo, wd.docNo, b2b.docNo], ['P-3', 'P-4', 'P-5']);
    // A Contra already holding Tally's number: refused, never renumbered; the office cash book untouched
    await bringInRefusedAs(office.bringInContra('CTL', ARUN, { ...base(3), type: 'DEPOSIT', toBankId: bank.id, amount: 1 } as any), 'NUMBER_USED', /already has Contra voucher P-3, brought in from this same Tally voucher/);
    assert.strictEqual(await cash(), 10000 - 1000 - 3000 - 2000 + 500);
    const lines = await prisma.officeCashEntry.findMany({ where: { kind: { not: 'OPENING' } }, orderBy: { seq: 'asc' } });
    assert.deepStrictEqual(lines.map((l) => [l.kind, Number(l.cashIn), Number(l.cashOut), l.narration]), [
      ['CASH_TO_MD', 0, 1000, 'Cash taken by the MD, entered in Tally'],
      ['PETTY_CASH', 0, 3000, 'Fuel: entered in Tally'],
      ['BANK_DEPOSIT', 0, 2000, `Deposited to ${maskBankName('SBI 1234567890')}, entered in Tally`],
      ['BANK_WITHDRAWAL', 500, 0, 'Withdrawn from HDFC, entered in Tally'],
    ]);
    const audits = await prisma.customerAuditLog.findMany({ where: { action: { in: ['CASH_TO_MD', 'PETTY_PAID', 'CONTRA'] } } });
    assert.strictEqual(audits.length, 5);
    assert.ok(audits.every((a) => (a.refs as any).fromTally === true && /brought in from Tally voucher P-/.test(a.detail)));
    const overview: any = await office.overview('CTL');
    assert.ok(overview.mdVouchers[0].fromTally && overview.petty[0].fromTally && overview.contras[0].fromTally);
    assert.deepStrictEqual([overview.mdVouchers[0].origin, overview.petty[0].origin, overview.contras[0].origin], ['TALLY', 'TALLY', 'TALLY']);
    assert.deepStrictEqual([mdRow.origin, pettyRow.origin], ['TALLY', 'TALLY']);
  });

  await check('Tally office cash refusals: office cash never below zero, unknown head or bank; a dry run keeps nothing', async () => {
    const bank = await prisma.bankAccount.create({ data: { companyId: 'CTL', name: 'SBI', tallyName: 'SBI A/c' } });
    const base = () => ({ dryRun: false, sourceRequestId: tallyKey('office'), tallyOrigin: origin(9) });
    await bringInRefusedAs(office.bringInMd('CTL', ARUN, { ...base(), amount: 10001 } as any), 'OFFICE_CASH_SHORT', /Office cash holds ₹10,000\.00/);
    await bringInRefusedAs(office.bringInContra('CTL', ARUN, { ...base(), type: 'DEPOSIT', toBankId: bank.id, amount: 10001 } as any), 'OFFICE_CASH_SHORT');
    await bringInRefusedAs(office.bringInContra('CTL', ARUN, { ...base(), type: 'DEPOSIT', toBankId: tid('bank-none'), amount: 1 } as any), 'BANK_NOT_FOUND', /not on this company's list/);
    await bringInRefusedAs(office.bringInContra('CTL', ARUN, { ...base(), type: 'WITHDRAWAL', amount: 1 } as any), 'BANK_REQUIRED');
    await bringInRefusedAs(office.bringInPetty('CTL', ARUN, { ...base(), headId: tid('head-none'), amount: 1 } as any), 'HEAD_NOT_FOUND');
    await bringInRefusedAs(office.bringInCashLine('CTL', ARUN, { ...base(), direction: 'OUT', amount: 10001, ref: 'PAY-00001/26-27', narration: 'Payment to Kerala Dairy entered in Tally' } as any), 'OFFICE_CASH_SHORT');
    assert.deepStrictEqual(await office.bringInMd('CTL', ARUN, { ...base(), dryRun: true, amount: 500 } as any), { ok: true });
    assert.deepStrictEqual([await cash(), await prisma.mdCashVoucher.count(), await prisma.contraVoucher.count(), await prisma.documentSequence.count()], [10000, 0, 0, 0]);
  });

  await check("Tally cash line: IN and OUT as FROM_TALLY 'Entered in Tally', idempotent on its key", async () => {
    const k = tallyKey('cash-line');
    const body = { dryRun: false, sourceRequestId: k, tallyOrigin: origin(77, 'PV-3'), direction: 'OUT', amount: 400, ref: 'PAY-00012/26-27', narration: 'Payment to Kerala Dairy entered in Tally' };
    const out: any = await office.bringInCashLine('CTL', ARUN, body as any);
    assert.strictEqual(out.docNo, 'PAY-00012/26-27');
    assert.deepStrictEqual(await office.bringInCashLine('CTL', ARUN, body as any), out);
    await refused(office.bringInCashLine('CTL', ARUN, { ...body, amount: 401 } as any), 'REQUEST_KEY_REUSED');
    const back: any = await office.bringInCashLine('CTL', ARUN, { ...body, sourceRequestId: tallyKey('cash-line'), direction: 'IN', amount: 50 } as any);
    const lines = await prisma.officeCashEntry.findMany({ where: { kind: 'FROM_TALLY' }, orderBy: { seq: 'asc' } });
    assert.deepStrictEqual(lines.map((l) => [l.id, Number(l.cashIn), Number(l.cashOut), l.narration, l.sourceRequestId]), [
      [out.docId, 0, 400, 'Payment to Kerala Dairy entered in Tally', k],
      [back.docId, 50, 0, 'Payment to Kerala Dairy entered in Tally', lines[1].sourceRequestId],
    ]);
    assert.strictEqual(await cash(), 9650);
    const overview: any = await office.overview('CTL');
    assert.strictEqual(overview.rows.find((r: any) => r.kind === 'FROM_TALLY').kindLabel, 'Entered in Tally');
    assert.strictEqual((await prisma.customerAuditLog.findMany({ where: { action: 'OFFICE_CASH_FROM_TALLY' } })).length, 2);
  });

  await check('Tally views: tally_master_id, then tally_brought_in_by (10 Nov), are appended last on the five scanned views', async () => {
    for (const view of ['v_tally_receipts', 'v_tally_credit_notes', 'v_tally_md_vouchers', 'v_tally_contra_vouchers', 'v_tally_petty_vouchers']) {
      const cols = await prisma.$queryRaw<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = ${view} ORDER BY ordinal_position`;
      // then changed_at (0.2.0 piece 12) and the core columns (0.2.0 piece 13), cancelled added last where the view had none
      const names = cols.map((c) => c.column_name);
      const tail = ['tally_master_id', 'tally_brought_in_by', 'changed_at', 'erp_ref', 'voucher_kind', 'version', 'invoiced_at', 'tally_number'];
      assert.deepStrictEqual(names.slice(names.indexOf('tally_master_id'), names.indexOf('tally_master_id') + tail.length), tail, view);
      assert.ok(names.includes('cancelled'), view);
    }
  });

  // ---------------------------------------------------------------- Static
  await check('Routes carry exactly the plan\'s permissions; no actor in a body; no raw strings; DTOs refuse what they should', async () => {
    const reflector = new Reflector();
    const perm = (name: keyof CreditNotesController) => reflector.get<string[]>(PERMISSIONS_KEY, CreditNotesController.prototype[name] as any);
    assert.deepStrictEqual(perm('raise'), ['customer:credit_note_raise']);
    assert.deepStrictEqual(perm('preview'), ['customer:credit_note_raise']);
    assert.deepStrictEqual(perm('list'), ['customer:credit_note_view']);
    assert.deepStrictEqual(perm('get'), ['customer:credit_note_view']);
    assert.deepStrictEqual(perm('invoices'), ['customer:credit_note_view']);
    assert.deepStrictEqual(perm('approve'), ['customer:credit_note_approve']);
    assert.deepStrictEqual(perm('reject'), ['customer:credit_note_approve']);
    assert.deepStrictEqual(perm('setOff'), ['customer:credit_note_set_off']);
    assert.deepStrictEqual(perm('reverse'), ['customer:credit_note_reverse']);
    // Stage 3: every bring-in route is the supervisor's Tally console permission, and only that
    assert.deepStrictEqual(perm('bringInFromTally'), ['tally:manage']);
    assert.deepStrictEqual(reflector.get<string[]>(PERMISSIONS_KEY, ReceivablesController.prototype.bringInReceipt as any), ['tally:manage']);
    for (const m of ['bringInMd', 'bringInPetty', 'bringInContra', 'bringInCashLine'] as const) {
      assert.deepStrictEqual(reflector.get<string[]>(PERMISSIONS_KEY, OfficeCashController.prototype[m] as any), ['tally:manage'], m);
    }
    const tally = { dryRun: true, sourceRequestId: 'tally-bring-in:0193a0b2-7c4e-7d1a-9f00-1234567890ab:cash-line', tallyOrigin: { masterId: 4471, voucherNo: null, voucherDate: '2026-11-08' } };
    await validate(TallyMdDto, { ...tally, amount: 10 });
    await assert.rejects(validate(TallyMdDto, { ...tally, amount: 10, tallyOrigin: undefined }));
    await assert.rejects(validate(TallyMdDto, { ...tally, amount: 10, dryRun: undefined }));
    await assert.rejects(validate(TallyMdDto, { ...tally, amount: 10, tallyOrigin: { ...tally.tallyOrigin, voucherDate: '8/11/2026' } }));
    await assert.rejects(validate(TallyMdDto, { ...tally, amount: 10.001 }));
    await validate(TallyPettyDto, { ...tally, headId: tid('head-1'), amount: 10 });
    await assert.rejects(validate(TallyContraDto, { ...tally, type: 'SIDEWAYS', amount: 10 }));
    await assert.rejects(validate(TallyCashLineDto, { ...tally, direction: 'UP', amount: 10, ref: 'PAY-1', narration: 'x' }));
    await validate(TallyReceiptDto, { ...tally, customerId: tid('c'), allocations: [{ billRef: 'CW-1/26-27', amount: 10 }], tenders: [{ mode: 'CASH', amount: 10 }] });
    await assert.rejects(validate(TallyReceiptDto, { ...tally, customerId: tid('c'), allocations: [{ billRef: 'CW-1/26-27', amount: 10 }], tenders: [{ mode: 'UPI', amount: 10 }] }));
    await assert.rejects(validate(TallyReceiptDto, { ...tally, customerId: tid('c'), allocations: [], tenders: [{ mode: 'CASH', amount: 10 }] }));
    await validate(TallyCreditNoteDto, { ...tally, customerId: tid('c'), cnNo: 'CTL/CN-9/26-27', invoiceNo: null, lines: [{ itemId: tid('i'), value: 1 }], tallyTotal: 1.05 });
    await assert.rejects(validate(TallyCreditNoteDto, { ...tally, customerId: tid('c'), cnNo: 'CTL/CN-9/26-27', invoiceNo: null, lines: [{ itemId: tid('i'), value: 1 }] }));
    // A financial note in Tally has no item lines (D2-52): the list may be empty, never missing
    await validate(TallyCreditNoteDto, { ...tally, customerId: tid('c'), cnNo: 'CTL/CN-9/26-27', invoiceNo: null, lines: [], tallyTotal: 1 });
    await assert.rejects(validate(TallyCreditNoteDto, { ...tally, customerId: tid('c'), cnNo: 'CTL/CN-9/26-27', invoiceNo: null, tallyTotal: 1 }));
    // Without reference: a value and a reason, no lines (D2-52)
    const base = { kind: 'ON_ACCOUNT', customerId: tid('c'), reason: 'SCHEME', sourceRequestId: 'k', amount: 1 };
    await validate(RaiseCreditNoteDto, base);
    await assert.rejects(validate(RaiseCreditNoteDto, { ...base, actorId: tid('usr-arun') }));
    await assert.rejects(validate(RaiseCreditNoteDto, { ...base, reason: 'NOPE' }));
    await assert.rejects(validate(RaiseCreditNoteDto, { ...base, kind: 'NOPE' }));
    await assert.rejects(validate(RaiseCreditNoteDto, { ...base, sourceRequestId: undefined }));
    await assert.rejects(validate(RaiseCreditNoteDto, { ...base, amount: 1.001 }));
    await assert.rejects(validate(RaiseCreditNoteDto, { ...base, lines: [{ itemId: tid('i'), value: 1 }] }), 'an item is no field of a line any more');
    // With reference: invoice lines
    const withRef = { kind: 'GOODS_RETURN', orderId: tid('o'), reason: 'GOODS_RETURNED', sourceRequestId: 'k', lines: [{ orderItemId: tid('l'), qty: 1 }] };
    await validate(RaiseCreditNoteDto, withRef);
    await assert.rejects(validate(RaiseCreditNoteDto, { ...withRef, lines: [{ orderItemId: tid('l'), qty: 1.2345 }] }));
    await assert.rejects(validate(ApproveCreditNoteDto, { note: 'x' }));
    await assert.rejects(validate(SetOffCreditDto, { sourceRequestId: 'k', amount: 0 }));
    const text = readFileSync(join(process.cwd(), 'src/modules/credit-notes/credit-notes.service.ts'), 'utf8');
    assert.ok(!/choice:\$\{/.test(text), 'no Redis keys built here');
    assert.ok(!/actorId:\s*dto/.test(text), 'the actor comes from the token');
  });

  await check('C2: a note keeps the customer it was made for; a later change to the customer does not reach it', async () => {
    const o = await creditSale(tid('cust-005'), [{ qty: 4, rate: 100 }]);
    const n = await goods(o, [1]);
    const was = await prisma.customer.findUniqueOrThrow({ where: { id: tid('cust-005') } });
    await prisma.customer.update({ where: { id: was.id }, data: { name: 'Renamed later', address: 'Moved later' } });
    try {
      const view = await notes.get('CTL', n.id);
      assert.deepStrictEqual([view.customer.name, view.customer.address], [was.name, was.address]);
      assert.strictEqual(view.customer.id, was.id, 'what was not frozen comes from the live row');
    } finally {
      await prisma.customer.update({ where: { id: was.id }, data: { name: was.name, address: was.address } });
    }
  });

  await prisma.$disconnect();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
