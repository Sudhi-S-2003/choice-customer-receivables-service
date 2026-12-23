/**
 * Receivables' printed documents when the print fails (0.2.0 D2-48): the render client itself, with fetch stubbed (the render
 * service's 400 or 422 is 500 RENDER_REFUSED, a fault in this service's data; no answer, a timeout, any other answer and no service
 * key are 503 RENDER_UNAVAILABLE), compliance's seller block unreadable (503 RENDER_UNAVAILABLE), and each printing route
 * (GET /receivables/receipts/:id/pdf, GET /customers/:id/statement/pdf, GET /office-cash/vouchers/:kind/:id/pdf) letting that
 * error through unchanged, with nothing written and no PDF sent. The records are faked (read calls only); no database, Redis or
 * Kafka. What a drawn document holds is in test/desk-cash-db.ts and the render service's own tests.
 *
 *   npx ts-node test/documents-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { generateKeyPairSync } from 'crypto';
import { HttpException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as jwt from 'jsonwebtoken';
import { ComplianceSettingsReaderService } from '../src/infrastructure/readers/compliance-settings-reader.service';
import { DocumentRenderClient } from '../src/infrastructure/render/document-render.client';
import { DocumentsController } from '../src/modules/documents/documents.controller';
import { ReceivablesDocumentsService } from '../src/modules/documents/receivables-documents.service';

Logger.overrideLogger(false);

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => unknown | Promise<unknown>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack?.split('\n').slice(0, 4).join(' | ') ?? String(err)]);
  }
}

// The service's own key pair, made here: the client signs its service token with it
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
process.env.SERVICE_JWT_PRIVATE_KEY = PRIVATE_PEM;

const BOOK = 'CTL';
const RENDER_URL = 'http://render.test';
const config = (over: Record<string, string> = {}): any => {
  const values: Record<string, string> = { DOCUMENT_RENDER_URL: RENDER_URL, DOCUMENT_RENDER_TIMEOUT_MS: '50', ...over };
  return { get: (k: string, d?: string) => values[k] ?? d };
};

// fetch as the render service would answer it: each call recorded
type Answer = (url: string, init: any) => Promise<Response>;
const calls: { url: string; init: any }[] = [];
const realFetch = globalThis.fetch;
function answer(with_: Answer) {
  calls.length = 0;
  (globalThis as any).fetch = (url: string, init: any) => (calls.push({ url, init }), with_(url, init));
}
const status = (code: number) => answer(async () => new Response(JSON.stringify({ error: 'X', message: 'from the render service' }), { status: code, headers: { 'Content-Type': 'application/json' } }));
const pdfAnswer = () =>
  answer(async () => new Response(Buffer.from('%PDF-1.7 test'), { status: 200, headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="receipt-R1.pdf"', 'X-Render-Pages': '2' } }));
let aborted = false;
/** No answer until the client's own timeout aborts the call (a kept timer holds the process, and fails the call if no timeout came). */
const silent = () =>
  answer((_url, init) => {
    aborted = false;
    return new Promise<Response>((_resolve, reject) => {
      const keep = setTimeout(() => reject(new Error('the client set no timeout')), 3000);
      init.signal.addEventListener('abort', () => {
        clearTimeout(keep);
        aborted = true;
        reject(init.signal.reason);
      }, { once: true });
    });
  });
const unreachable = () => answer(async () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })));

const request = { companyId: BOOK, docId: 'R1', version: 'v1', final: true, data: { any: 'thing' } };

async function refuses(run: () => Promise<unknown>, httpStatus: number, code: string, message?: RegExp) {
  let err: any;
  try {
    await run();
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected ${httpStatus} ${code}, and it passed`);
  assert.ok(err instanceof HttpException, `expected an HTTP refusal, got ${err?.stack ?? err}`);
  assert.strictEqual(err.getStatus(), httpStatus, `status of ${(err.getResponse() as any).error}`);
  assert.strictEqual((err.getResponse() as any).error, code);
  if (message) assert.match(String((err.getResponse() as any).message), message);
}

// The records each route prints, as the database would give them; every call is recorded, so a write would show
const D = (v: number) => new Prisma.Decimal(v);
const AT = new Date('2026-12-01T06:30:00.000Z');
const CUSTOMER = { id: 'cust-1', companyId: BOOK, code: 'C-1', name: 'Test Customer', address: '1 Road', area: 'Town', pincode: '682001', stateCode: '32', gstin: null, phone: null };
const ROWS: Record<string, any> = {
  receipt: {
    id: 'R1', companyId: BOOK, receiptNo: 'RCPT/0001/26-27', origin: 'CHOICE_ERP', orderId: null, createdBy: 'usr-1', createdAt: AT, context: 'COLLECTION', customer: CUSTOMER, customerSnapshot: null,
    components: [{ mode: 'CASH', amount: D(500), reference: null, bankName: null, chequeDate: null }], total: D(500), change: D(0), allocations: [], outstandingAfter: D(1000),
  },
  customer: CUSTOMER,
  pettyVoucher: {
    id: 'PV1', companyId: BOOK, voucherNo: 'PV/0001/26-27', origin: 'CHOICE_ERP', status: 'PAID', createdBy: 'usr-1', decidedBy: null, reversedBy: null, reversedAt: null, decidedAt: null, createdAt: AT, paidAt: AT,
    amount: D(120), paidTo: 'Shop', head: { name: 'Tea', group: 'Office' }, note: null, reversalReason: null,
  },
  mdCashVoucher: { id: 'MD1', companyId: BOOK, voucherNo: 'MD/0001/26-27', origin: 'CHOICE_ERP', createdBy: 'usr-1', reversedBy: null, reversedAt: null, createdAt: AT, amount: D(1000), debitLedger: 'MD', creditLedger: 'OFFICE', note: null, reversalReason: null },
  contraVoucher: {
    id: 'CV1', companyId: BOOK, voucherNo: 'CV/0001/26-27', origin: 'CHOICE_ERP', createdBy: 'usr-1', reversedBy: null, reversedAt: null, createdAt: AT, amount: D(2000), type: 'DEPOSIT', fromBank: null, toBank: { name: 'Bank' },
    reference: null, note: null, reversalReason: null,
  },
  creditNote: { id: 'CN1', companyId: BOOK, cnNo: 'CN/0001/26-27', customer: CUSTOMER, customerSnapshot: null, createdBy: 'usr-1', decidedBy: null, decidedAt: null, reversedAt: null, issuedAt: AT, cashRefunded: D(50), invoiceNo: null, note: null, reversalReason: null },
};
const READS = new Set(['findFirst', 'findMany', '$queryRaw']);
function fakePrisma() {
  const used: string[] = [];
  const model = (name: string) =>
    new Proxy({}, {
      get: (_t, method: string) => async () => {
        used.push(`${name}.${method}`);
        if (method === 'findMany') return [];
        if (method === 'findFirst') return ROWS[name] ?? null;
        throw new Error(`not a read: ${name}.${method}`);
      },
    });
  const prisma = new Proxy({}, {
    get: (_t, p: string) => {
      if (p === '$queryRaw') return async () => (used.push('$queryRaw'), []);
      if (p.startsWith('$')) return async () => (used.push(p), undefined);
      return model(p);
    },
  });
  return { prisma, writes: () => used.filter((u) => !READS.has(u.split('.').pop()!)) };
}

/** The seller block's reader on a compliance database that refuses the connection (nothing listens on port 1). */
const downReader = () => new ComplianceSettingsReaderService(config({ COMPLIANCE_READ_DATABASE_URL: 'postgresql://reader:x@127.0.0.1:1/none' }), {} as any);
const SELLER = { name: 'Test Company', address: '1 Main Road', city: 'Testpur', pincode: '682001', stateCode: '32', gstin: null, pan: null, phone: null, email: null, fssai: null };

function route(seller: 'ok' | 'down') {
  const { prisma, writes } = fakePrisma();
  const reader = seller === 'ok' ? ({ sellerOf: async () => SELLER } as any) : downReader();
  const service = new ReceivablesDocumentsService(prisma as any, reader, { ordersOf: async () => new Map() } as any, { namesOf: async () => new Map() } as any, new DocumentRenderClient(config()));
  const controller = new DocumentsController(service);
  let sent = 0;
  const reply: any = { header: () => reply, send: () => ((sent += 1), reply) };
  return { controller, reply, writes, sent: () => sent, reader };
}

/** One printing route through its controller: the render service refusing, unavailable, and the seller unreadable, each unchanged. */
async function failsUnchanged(print: (controller: DocumentsController, reply: any) => Promise<unknown>) {
  for (const [label, arrange, httpStatus, code] of [
    ['render 422', () => status(422), 500, 'RENDER_REFUSED'],
    ['render 400', () => status(400), 500, 'RENDER_REFUSED'],
    ['render 503', () => status(503), 503, 'RENDER_UNAVAILABLE'],
    ['no answer', () => unreachable(), 503, 'RENDER_UNAVAILABLE'],
  ] as const) {
    arrange();
    const r = route('ok');
    await refuses(() => print(r.controller, r.reply), httpStatus, code).catch((e) => {
      throw new Error(`${label}: ${e.message}`);
    });
    assert.strictEqual(calls.length, 1, `${label}: the render service was asked once`);
    assert.deepStrictEqual(r.writes(), [], `${label}: nothing written`);
    assert.strictEqual(r.sent(), 0, `${label}: no PDF sent`);
  }
  pdfAnswer();
  const down = route('down');
  await refuses(() => print(down.controller, down.reply), 503, 'RENDER_UNAVAILABLE', /company's details/);
  assert.strictEqual(calls.length, 0, 'seller unreadable: nothing sent to the render service');
  assert.deepStrictEqual(down.writes(), []);
  assert.strictEqual(down.sent(), 0);
  await down.reader.onModuleDestroy();
  // And the same route prints when the render service answers (the stub is the only difference)
  const ok = route('ok');
  await print(ok.controller, ok.reply);
  assert.strictEqual(ok.sent(), 1);
  assert.deepStrictEqual(ok.writes(), []);
}

async function main() {
  await check('the render client: the render service answering 400 or 422 (our own data does not fit its template) is 500 RENDER_REFUSED, a fault here, never the caller\'s (document-render.client.ts:88)', async () => {
    for (const code of [422, 400]) {
      status(code);
      await refuses(() => new DocumentRenderClient(config()).render('receipt', request), 500, 'RENDER_REFUSED', /does not fit the print/);
      assert.strictEqual(calls[0].url, `${RENDER_URL}/render/receipt`);
    }
  });

  await check('the render client: no answer (connection refused), its own timeout, or any other answer (500, 502, 503, 404, 401) is 503 RENDER_UNAVAILABLE (document-render.client.ts:78, :91)', async () => {
    unreachable();
    await refuses(() => new DocumentRenderClient(config()).render('receipt', request), 503, 'RENDER_UNAVAILABLE', /just now/);
    silent();
    await refuses(() => new DocumentRenderClient(config()).render('receipt', request), 503, 'RENDER_UNAVAILABLE', /just now/);
    assert.ok(aborted, 'the call was given up at DOCUMENT_RENDER_TIMEOUT_MS');
    for (const code of [500, 502, 503, 404, 401]) {
      status(code);
      await refuses(() => new DocumentRenderClient(config()).render('receipt', request), 503, 'RENDER_UNAVAILABLE', /just now/);
    }
  });

  await check('the render client: without its service key (SERVICE_JWT_PRIVATE_KEY unset) it is 503 RENDER_UNAVAILABLE naming the key, and nothing is sent (document-render.client.ts:54)', async () => {
    delete process.env.SERVICE_JWT_PRIVATE_KEY;
    try {
      pdfAnswer();
      await refuses(() => new DocumentRenderClient(config()).render('receipt', request), 503, 'RENDER_UNAVAILABLE', /SERVICE_JWT_PRIVATE_KEY/);
      assert.strictEqual(calls.length, 0);
    } finally {
      process.env.SERVICE_JWT_PRIVATE_KEY = PRIVATE_PEM;
    }
  });

  await check('the render client: an OK answer is the PDF with its file name and pages, asked with a short service token for the one company', async () => {
    pdfAnswer();
    const doc = await new DocumentRenderClient(config()).render('receipt', request);
    assert.strictEqual(doc.pdf.toString(), '%PDF-1.7 test');
    assert.deepStrictEqual([doc.fileName, doc.pages], ['receipt-R1.pdf', 2]);
    const token = String(calls[0].init.headers.Authorization).replace(/^Bearer /, '');
    const claims: any = jwt.verify(token, keys.publicKey, { algorithms: ['RS256'], audience: 'choice-internal' });
    assert.deepStrictEqual([claims.sub, claims.token_use, claims.companies, claims.exp - claims.iat], ['svc:customer-receivables-service', 'service', [BOOK], 60]);
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), { companyId: BOOK, docId: 'R1', version: 'v1', final: true, data: { any: 'thing' } });
  });

  await check("the seller block: compliance's company master unreadable (connection refused), or with no row for the company, is 503 RENDER_UNAVAILABLE (compliance-settings-reader.service.ts:124)", async () => {
    const down = downReader();
    try {
      await refuses(() => down.sellerOf(BOOK), 503, 'RENDER_UNAVAILABLE', /company's details/);
    } finally {
      await down.onModuleDestroy();
    }
    const empty = downReader();
    (empty as any).pool.query = async () => ({ rows: [] });
    try {
      await refuses(() => empty.sellerOf(BOOK), 503, 'RENDER_UNAVAILABLE', /company's details/);
    } finally {
      await empty.onModuleDestroy();
    }
  });

  await check('GET /receivables/receipts/:id/pdf: the render service refusing (500 RENDER_REFUSED), unavailable or not answering (503 RENDER_UNAVAILABLE), and the seller unreadable (503) reach the caller unchanged; nothing written, no PDF sent', async () => {
    await failsUnchanged((controller, reply) => controller.receipt(BOOK, 'R1', undefined, reply));
  });

  await check('GET /customers/:id/statement/pdf (open bills, and of account for a period): the same errors reach the caller unchanged; nothing written, no PDF sent', async () => {
    await failsUnchanged((controller, reply) => controller.statement(BOOK, 'cust-1', undefined, undefined, undefined, undefined, reply));
    await failsUnchanged((controller, reply) => controller.statement(BOOK, 'cust-1', 'ACCOUNT', '2026-11-01', '2026-11-30', 'true', reply));
  });

  await check('GET /office-cash/vouchers/:kind/:id/pdf (petty, cash-to-md, contra, refund): the same errors reach the caller unchanged; nothing written, no PDF sent', async () => {
    for (const [kind, id] of [['petty', 'PV1'], ['cash-to-md', 'MD1'], ['contra', 'CV1'], ['refund', 'CN1']]) {
      await failsUnchanged((controller, reply) => controller.voucher(BOOK, kind, id, undefined, reply)).catch((e) => {
        throw new Error(`${kind}: ${e.message}`);
      });
    }
  });

  await check('a petty cash voucher is final once paid, and stays so when reversed; asked for or refused, it is a draft (0.3.0 part D)', async () => {
    const paid = ROWS.pettyVoucher;
    for (const [state, final] of [['PAID', true], ['REVERSED', true], ['AWAITING_APPROVAL', false], ['REJECTED', false]] as const) {
      pdfAnswer();
      ROWS.pettyVoucher = { ...paid, status: state };
      const r = route('ok');
      await r.controller.voucher(BOOK, 'petty', 'PV1', undefined, r.reply);
      assert.strictEqual(JSON.parse(calls[0].init.body).final, final, state);
    }
    ROWS.pettyVoucher = paid;
  });

  (globalThis as any).fetch = realFetch;
  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exit(passed === results.length ? 0 : 1);
}

void main();
