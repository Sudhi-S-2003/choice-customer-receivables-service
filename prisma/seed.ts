import { PrismaClient, ChannelSource, CustomerChannel, CustomerPriceSource, CustomerType, OfficeCashKind, Prisma, TenderMode } from '@prisma/client';
import { seriesPrefixFor, UNASSIGNED_GROUP } from '../src/common/constants/business.constants';
import { addDays, businessDateOf, businessToday, toDbDate } from '../src/common/utils/date.util';
import { documentNumberYear } from '../src/common/utils/document-sequence.util';
import { financialYearOf } from '../src/common/utils/financial-year.util';
import { nameKeyOf } from '../src/common/utils/name-key.util';
import { seedId } from './seed-ids';

const prisma = new PrismaClient();

// Inventory's fixed ids of the levels every company starts with (its base-levels.ts)
const baseLevelId = (companyId: string, code: string) => seedId(`base-level:${companyId}:${code}`);

const DAY_MS = 24 * 60 * 60 * 1000;
const DEMO_OFFICE_CASH = 10000;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS);
// A bill's due date is a DATE: the business date `days` from today in the business zone, whatever the machine's clock or zone
const dueOn = (days: number) => toDbDate(addDays(businessToday(), days));

// Tally Sundry Debtors sub-groups per company. One table holds both books, so FS ids carry the company.
const owners = [
  { id: seedId('own-counter'), companyId: 'CTL', name: 'Billing counter', title: null, tallyGroup: 'BILLING', staffUserId: null },
  { id: seedId('own-divya'), companyId: 'CTL', name: 'Divya', title: null, tallyGroup: 'DIVYA', staffUserId: seedId('usr-divya') },
  { id: seedId('own-lekha'), companyId: 'CTL', name: 'Lekha', title: null, tallyGroup: 'LEKHA', staffUserId: null },
  { id: seedId('own-vishnu'), companyId: 'CTL', name: 'Vishnu', title: 'Sales', tallyGroup: 'VISHNU', staffUserId: null },
  { id: seedId('own-fs-counter'), companyId: 'FS', name: 'Billing counter', title: null, tallyGroup: 'BILLING COUNTER', staffUserId: null },
  { id: seedId('own-fs-asha'), companyId: 'FS', name: 'Asha', title: 'Accountant', tallyGroup: 'Accountant ASHA', staffUserId: null },
  { id: seedId('own-fs-vishnu'), companyId: 'FS', name: 'Vishnu', title: 'Sales', tallyGroup: 'VISHNU', staffUserId: null },
];

async function main() {
  console.log('Starting database seed for customer-receivables-service...');

  // 1. Collection owners of both books
  for (const o of owners) {
    await prisma.collectionOwner.upsert({ where: { id: o.id }, update: {}, create: { ...o, nameKey: nameKeyOf(o.name) } });
  }
  console.log(`Seeded ${owners.length} collection owners`);

  // 2. Customer master (cust-006 is the walk-in counter account, exempt from credit blocks)
  const customers = [
    {
      id: seedId('cust-001'),
      companyId: 'CTL',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: seedId('own-lekha'),
      code: 'CUST-001',
      name: 'Hotel Royal Suites',
      customerType: CustomerType.HORECA,
      gstin: '32AABCR1234F1Z1',
      address: 'MG Road, Statue Junction',
      area: 'Statue',
      pincode: '695001',
      distanceKm: 6,
      phone: '+91 98470 22334',
      stateCode: '32',
      creditLimit: 300000,
      creditDays: 21,
      level: 'INSTITUTIONAL',
      email: 'accounts@royalsuites.in',
    },
    {
      id: seedId('cust-002'),
      companyId: 'CTL',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: seedId('own-lekha'),
      code: 'CUST-002',
      name: 'ABC Food Services',
      customerType: CustomerType.HORECA,
      gstin: '32AAJFO9812K1ZZ',
      address: 'Opp. Technopark Phase 1, Kazhakkoottam',
      area: 'Kazhakkoottam',
      pincode: '695582',
      distanceKm: 18,
      phone: '+91 98470 11223',
      stateCode: '32',
      creditLimit: 500000,
      creditDays: 30,
      level: 'CASH_AND_CARRY',
      email: 'accounts@abcfoods.com',
    },
    {
      id: seedId('cust-003'),
      companyId: 'CTL',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: seedId('own-vishnu'),
      code: 'CUST-003',
      name: 'Fresh Mart Supermarket',
      customerType: CustomerType.SUPERMARKET,
      gstin: '32AAFFM4567C1ZK',
      address: 'NH 66 Bypass, Chackai',
      area: 'Chackai',
      pincode: '695024',
      distanceKm: 4,
      phone: '+91 94470 55667',
      stateCode: '32',
      creditLimit: 400000,
      creditDays: 15,
      level: 'RETAIL',
      email: null,
    },
    {
      id: seedId('cust-004'),
      companyId: 'CTL',
      channel: CustomerChannel.RETAIL,
      ownerId: seedId('own-divya'),
      code: 'CUST-004',
      name: 'Sree Padmanabha Stores',
      customerType: CustomerType.RETAIL,
      gstin: null,
      address: 'East Fort, Near Bus Stand',
      area: 'East Fort',
      pincode: '695023',
      distanceKm: 3,
      phone: '+91 90480 77889',
      stateCode: '32',
      creditLimit: 75000,
      creditDays: 7,
      level: 'RETAIL',
      email: null,
    },
    {
      id: seedId('cust-005'),
      companyId: 'CTL',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: seedId('own-divya'),
      code: 'CUST-005',
      name: 'Malabar Caterers',
      customerType: CustomerType.HORECA,
      gstin: '32AAHCM7788D1Z9',
      address: 'Pettah Junction',
      area: 'Pettah',
      pincode: '695024',
      distanceKm: 5,
      phone: '+91 97450 99001',
      stateCode: '32',
      creditLimit: 150000,
      creditDays: 15,
      level: 'INSTITUTIONAL',
      // A made-up address: staging's mail allow-list lets gmail.com through, and a real inbox was mailed on 18 Nov 2026
      email: 'accounts@malabarcaterers.example.com',
    },
    {
      id: seedId('cust-006'),
      companyId: 'CTL',
      channel: CustomerChannel.RETAIL,
      ownerId: seedId('own-counter'),
      code: 'CUST-006',
      name: 'Cash Sales - Walk-in Counter',
      customerType: CustomerType.WALKIN,
      gstin: null,
      address: 'Choice Trade Links, Chackai',
      area: 'Chackai',
      pincode: '695024',
      distanceKm: 0,
      phone: '+91 471 2500000',
      stateCode: '32',
      creditLimit: 0,
      creditDays: 0,
      level: 'MRP',
      email: null,
    },
    {
      id: seedId('cust-007'),
      companyId: 'CTL',
      channel: CustomerChannel.LULU,
      ownerId: seedId('own-vishnu'),
      code: 'CUST-007',
      name: 'Lulu Hypermarket (Kottiyam)',
      customerType: CustomerType.SUPERMARKET,
      gstin: '32AACCL2341M1ZP',
      address: 'Lulu Mall Road, Kottiyam',
      area: 'Kottiyam',
      pincode: '691571',
      distanceKm: 52,
      phone: '+91 94470 33221',
      stateCode: '32',
      creditLimit: 800000,
      creditDays: 30,
      level: 'INSTITUTIONAL',
      email: 'accounts@luluhypermarket.demo',
    },
    // The sister company as a ledger in this book: not a Sundry Debtor, so it has no collection owner
    {
      id: seedId('cust-sister-fs'),
      companyId: 'CTL',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: null,
      sisterCompany: 'FS',
      code: 'SIS-FS',
      name: 'Food Solutions (sister company)',
      customerType: CustomerType.HORECA,
      gstin: '32AAJFF1122K1ZT',
      address: 'Pettah Industrial Estate, Pettah',
      area: 'Sister company',
      pincode: '695024',
      distanceKm: 4,
      phone: '0471 247 0100',
      stateCode: '32',
      creditLimit: 1000000,
      creditDays: 30,
      level: 'CASH_AND_CARRY',
      email: null,
    },
    // Food Solutions book
    {
      id: seedId('cust-101'),
      companyId: 'FS',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: seedId('own-fs-asha'),
      code: 'FSC-101',
      name: 'Hotel Kovalam Sands',
      customerType: CustomerType.HORECA,
      gstin: '32AAHFK5101M1ZJ',
      address: 'Beach Road, Kovalam',
      area: 'Kovalam',
      pincode: '695527',
      distanceKm: 16,
      phone: '9895101101',
      stateCode: '32',
      creditLimit: 250000,
      creditDays: 21,
      level: 'CASH_AND_CARRY',
      email: 'stores@kovalamsands.demo',
    },
    {
      id: seedId('cust-102'),
      companyId: 'FS',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: null,
      code: 'FSC-102',
      name: 'Pettah Bake House',
      customerType: CustomerType.HORECA,
      gstin: '32AAJFP5102M1ZB',
      address: 'Pettah Junction, Pettah',
      area: 'Pettah',
      pincode: '695024',
      distanceKm: 2,
      phone: '9895102102',
      stateCode: '32',
      creditLimit: 150000,
      creditDays: 15,
      level: 'CASH_AND_CARRY',
      email: 'orders@pettahbakehouse.demo',
    },
    {
      id: seedId('cust-103'),
      companyId: 'FS',
      channel: CustomerChannel.RETAIL,
      ownerId: null,
      code: 'FSC-103',
      name: 'Ammu Stores',
      customerType: CustomerType.RETAIL,
      gstin: null,
      address: 'Chalai Bazaar, Chalai',
      area: 'Chalai',
      pincode: '695036',
      distanceKm: 3,
      phone: '9895103103',
      stateCode: '32',
      creditLimit: 30000,
      creditDays: 7,
      level: 'CASH_AND_CARRY',
      email: null,
    },
    {
      id: seedId('cust-104'),
      companyId: 'FS',
      channel: CustomerChannel.RETAIL,
      ownerId: seedId('own-fs-counter'),
      code: 'FSC-104',
      name: 'Cash Sales - FS Counter',
      customerType: CustomerType.WALKIN,
      gstin: null,
      address: 'Retail Billing Counter, Pettah',
      area: 'Local',
      pincode: '695024',
      distanceKm: 1,
      phone: '9000000001',
      stateCode: '32',
      creditLimit: 0,
      creditDays: 0,
      level: 'CASH_AND_CARRY',
      email: null,
    },
    {
      id: seedId('cust-105'),
      companyId: 'FS',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: seedId('own-fs-vishnu'),
      code: 'FSC-105',
      name: 'Technocity Food Court',
      customerType: CustomerType.HORECA,
      gstin: '32AAKFT5105M1Z3',
      address: 'Technocity, Pallippuram',
      area: 'Pallippuram',
      pincode: '695316',
      distanceKm: 21,
      phone: '9895105105',
      stateCode: '32',
      creditLimit: 400000,
      creditDays: 30,
      level: 'CASH_AND_CARRY',
      email: 'accounts@technocityfoodcourt.demo',
    },
    {
      id: seedId('cust-sister-ctl'),
      companyId: 'FS',
      channel: CustomerChannel.INSTITUTIONAL,
      ownerId: null,
      sisterCompany: 'CTL',
      code: 'SIS-CTL',
      name: 'Choice Trade Links (sister company)',
      customerType: CustomerType.HORECA,
      gstin: '32AACCC9988L1Z1',
      address: 'Chackai Bypass Road, Chackai',
      area: 'Sister company',
      pincode: '695024',
      distanceKm: 4,
      phone: '0471-2474799',
      stateCode: '32',
      creditLimit: 1000000,
      creditDays: 30,
      level: 'CASH_AND_CARRY',
      email: null,
    },
  ];

  for (const { level, ...c } of customers) {
    const sisterCompany = 'sisterCompany' in c ? (c.sisterCompany as string) : null;
    const owner = owners.find((o) => o.id === c.ownerId);
    const a2Fields = {
      companyId: c.companyId,
      channel: c.channel,
      channelSource: c.channel === CustomerChannel.INSTITUTIONAL ? ChannelSource.DEFAULT : ChannelSource.GROUP,
      seriesPrefix: seriesPrefixFor(c.companyId, c.channel),
      ownerId: c.ownerId,
      sisterCompany,
      tallyGroup: sisterCompany ? null : owner?.tallyGroup ?? UNASSIGNED_GROUP,
      // The level of an institutional customer is its own; the other channels price at their channel's, so theirs is none (P6e)
      ...(c.channel === CustomerChannel.INSTITUTIONAL && level !== 'INSTITUTIONAL' ? { priceLevelId: baseLevelId(c.companyId, level), priceLevelCode: level } : { priceLevelId: null, priceLevelCode: null }),
    };
    await prisma.customer.upsert({
      where: { id: c.id },
      update: a2Fields,
      create: { ...c, ...a2Fields, currentOutstanding: new Prisma.Decimal(0) },
    });
  }
  console.log(`Seeded ${customers.length} customers`);

  // 3. Open bill-wise ledger items
  const bills = [
    // ABC Food Services: WARN (98% utilised, oldest bill 8 days overdue — within grace)
    { id: seedId('bill-0101'), customerId: seedId('cust-002'), ref: 'CW-05388/26-27', at: daysFromNow(-38), dueDate: dueOn(-8), amount: 140000, orderId: seedId('ord-hist-089') },
    { id: seedId('bill-0102'), customerId: seedId('cust-002'), ref: 'CW-05510/26-27', at: daysFromNow(-20), dueDate: dueOn(10), amount: 210000, orderId: seedId('ord-hist-114') },
    { id: seedId('bill-0103'), customerId: seedId('cust-002'), ref: 'CW-05620/26-27', at: daysFromNow(-1), dueDate: dueOn(29), amount: 142000, orderId: seedId('ord-hist-140') },
    // Hotel Royal Suites: GOOD
    { id: seedId('bill-0104'), customerId: seedId('cust-001'), ref: 'CW-05601/26-27', at: daysFromNow(-5), dueDate: dueOn(16), amount: 48500, orderId: seedId('ord-hist-131') },
    // Malabar Caterers: BLOCK (bill 22 days overdue — past 10-day grace)
    { id: seedId('bill-0105'), customerId: seedId('cust-005'), ref: 'CW-05250/26-27', at: daysFromNow(-37), dueDate: dueOn(-22), amount: 62000, orderId: seedId('ord-hist-051') },
    { id: seedId('bill-0106'), customerId: seedId('cust-005'), ref: 'CW-05580/26-27', at: daysFromNow(-9), dueDate: dueOn(6), amount: 31000, orderId: seedId('ord-hist-126') },
    // Fresh Mart: GOOD
    { id: seedId('bill-0107'), customerId: seedId('cust-003'), ref: 'CW-05633/26-27', at: daysFromNow(-3), dueDate: dueOn(12), amount: 96400, orderId: seedId('ord-hist-145') },
    // Food Solutions on CTL's book: the sister invoice seeded in order-sales-service
    { id: seedId('bill-0108'), customerId: seedId('cust-sister-fs'), ref: 'CW-05696/26-27', at: daysFromNow(-4), dueDate: dueOn(26), amount: 3255, orderId: seedId('ord-2026-0007') },
    // Food Solutions book
    { id: seedId('bill-0201'), customerId: seedId('cust-101'), ref: 'FW-01188/26-27', at: daysFromNow(-6), dueDate: dueOn(15), amount: 28500, orderId: null },
    { id: seedId('bill-0202'), customerId: seedId('cust-101'), ref: 'FW-01154/26-27', at: daysFromNow(-19), dueDate: dueOn(2), amount: 36000, orderId: null },
    { id: seedId('bill-0203'), customerId: seedId('cust-102'), ref: 'FW-01192/26-27', at: daysFromNow(-4), dueDate: dueOn(11), amount: 38200, orderId: null },
    { id: seedId('bill-0204'), customerId: seedId('cust-103'), ref: 'FR-00796/26-27', at: daysFromNow(-3), dueDate: dueOn(4), amount: 4120, orderId: null },
  ];

  for (const b of bills) {
    const companyId = customers.find((c) => c.id === b.customerId)!.companyId;
    const existing = await prisma.customerBill.findUnique({ where: { id: b.id } });
    if (existing) {
      // Older seeds numbered CTL's bills on the FS series
      await prisma.customerBill.update({ where: { id: b.id }, data: { ref: b.ref, companyId, opening: b.orderId === null } });
      continue;
    }

    const { at, ...bill } = b;
    const amount = new Prisma.Decimal(b.amount);
    const opening = b.orderId === null;
    await prisma.$transaction([
      // A bill with no order was carried from Tally: an opening entry, which a re-import replaces. Its date is the file's, and
      // it has no moment; a sale's bill is dated the business day it was raised, and keeps that moment as billedAt
      prisma.customerBill.create({
        data: { ...bill, companyId, amount, pending: amount, opening, billDate: toDbDate(businessDateOf(at)), billedAt: opening ? null : at },
      }),
      prisma.customer.update({
        where: { id: b.customerId },
        data: { currentOutstanding: { increment: amount } },
      }),
    ]);
  }
  console.log(`Seeded ${bills.length} open customer bills`);

  // The credit note series continues from Tally: next CTL/CN-281, FS/CN-41. A re-seed never moves a counter.
  const fy = documentNumberYear();
  for (const [companyId, last] of [['CTL', 280], ['FS', 40]] as const) {
    await prisma.documentSequence.upsert({
      where: { key: `CN:${companyId}:${fy}` },
      update: {},
      create: { key: `CN:${companyId}:${fy}`, lastValue: last, highestIssued: last },
    });
  }

  // The receipt of the seed's counter sale CR-03008/26-27 (order-sales' seed, ord-2026-0006: ₹299 cash, ₹300 tendered, ₹1
  // change, dated the seed day). Without it the books disagreed on the seed day: net sales counted the ₹299, and the counter
  // closing and office cash never saw it (API test, 11 Nov 2026). The same shape a counter sale mints (receivables.service.ts,
  // counter receipt): the cash kept, at the desk. Skipped when that order already has a counter receipt or the number is
  // taken, and the series only ever moves forward, so a re-seed on a used book changes nothing.
  {
    const receiptNo = `RCT-00001/${fy}`;
    const taken = await prisma.receipt.findFirst({
      where: { OR: [{ orderId: seedId('ord-2026-0006'), context: 'COUNTER' }, { companyId: 'CTL', receiptNo }] },
      select: { id: true },
    });
    if (!taken) {
      const key = `RCT:CTL:${fy}`;
      const seededAt = new Date();
      await prisma.$transaction([
        prisma.receipt.create({
          data: {
            companyId: 'CTL',
            receiptNo,
            orderId: seedId('ord-2026-0006'),
            customerId: seedId('cust-006'),
            total: new Prisma.Decimal(299),
            change: new Prisma.Decimal(1),
            cashAmount: new Prisma.Decimal(299),
            context: 'COUNTER',
            cashCustody: 'DESK',
            createdBy: seedId('usr-anjali'),
            createdAt: seededAt,
            fy: financialYearOf(seededAt), // 0.2.0 step 5-2: the number is unique per book and financial year
            components: { create: [{ mode: TenderMode.CASH, amount: new Prisma.Decimal(299) }] },
          },
        }),
        prisma.documentSequence.upsert({ where: { key }, update: {}, create: { key, lastValue: 1, highestIssued: 1 } }),
      ]);
      console.log(`Seeded the counter receipt ${receiptNo} of CR-03008`);
    }
  }

  // 4. Demo customer prices, on pairs the seeded orders do not bill. Items live in inventory-godown-service.
  // A re-seed leaves a price alone, so an edit made since survives.
  const customerPrices: [string, string, string, number][] = [
    ['CTL', seedId('cust-002'), seedId('item-cuismayo'), 122],
    ['CTL', seedId('cust-003'), seedId('item-milkuht'), 250],
    ['CTL', seedId('cust-007'), seedId('item-2mwhite'), 248],
    ['FS', seedId('cust-101'), seedId('item-milkuht'), 252],
  ];
  for (const [companyId, customerId, itemId, unitPrice] of customerPrices) {
    const id = seedId(`cpr-${customerId}-${itemId}`);
    await prisma.customerPrice.upsert({
      where: { id },
      update: {},
      create: {
        id,
        companyId,
        customerId,
        itemId,
        unitPrice: new Prisma.Decimal(unitPrice),
        effectiveFrom: toDbDate(addDays(businessToday(), -30)),
        source: CustomerPriceSource.SEED,
        updatedAt: daysFromNow(-30),
      },
    });
  }
  console.log(`Seeded ${customerPrices.length} customer prices`);

  // 5. Office cash: invented banks with no account numbers, generic expense heads, and each book opens at ₹10,000.
  // A real deployment opens from the opening import's CASH rows instead. A re-seed leaves a book that exists alone.
  const banks: Record<string, string[]> = {
    CTL: ['Anantha Demo Bank', 'Malabar Demo Bank', 'Kerala Demo Co-op Bank'],
    FS: ['Pettah Demo Bank', 'Kovalam Demo Co-op Bank'],
  };
  const heads = ['Loading and unloading', 'Local conveyance', 'Delivery expenses', 'Travel', 'Tea and snacks', 'Office expenses', 'Staff welfare', 'Courier', 'Stationery', 'Miscellaneous'];
  // Their Tally ledgers, as both companies' Tally has them (read 16 Dec 2026; spelt as in Tally). FS has none for Courier
  const headLedgers: Record<string, Record<string, string>> = {
    CTL: {
      'Loading and unloading': 'LOADING & UNLOADING', 'Local conveyance': 'CONVEYANCE ALLOWANCE - BATA', 'Delivery expenses': 'DELIVERY EXPENSES', Travel: 'TRAVELLING EXPENSES',
      'Tea and snacks': 'FOOD & BEVERAGES', 'Office expenses': 'OFFICE EXPENSE', 'Staff welfare': 'STAFF WELFARE EXPENSES', Courier: 'COURIER CHARGES',
      Stationery: 'PRINTING & STATIONARY', Miscellaneous: 'MISCELLANIOUS EXPENSE',
    },
    FS: {
      'Loading and unloading': 'LOADING & UNLOADING', 'Local conveyance': 'CONVEYANCE ALLOWANCE - BATA', 'Delivery expenses': 'DELIVERY EXPENSES', Travel: 'TRAVELLING EXPENSES',
      'Tea and snacks': 'FOOD & BEVERAGES', 'Office expenses': 'OFFICE EXPENSE', 'Staff welfare': 'STAFF WELFARE EXPENSES',
      Stationery: 'PRINTING & STATIONERY', Miscellaneous: 'MISCELLANEOUS EXPENSES',
    },
  };
  for (const companyId of Object.keys(banks)) {
    const scope = companyId.toLowerCase();
    for (const [i, name] of banks[companyId].entries()) {
      const id = seedId(`bank-${scope}-${i + 1}`);
      await prisma.bankAccount.upsert({ where: { id }, update: {}, create: { id, companyId, name } });
    }
    for (const [i, name] of heads.entries()) {
      const id = seedId(`head-${scope}-${String(i + 1).padStart(2, '0')}`);
      await prisma.expenseHead.upsert({ where: { id }, update: {}, create: { id, companyId, name, tallyName: headLedgers[companyId][name] ?? null } });
    }
    if (await prisma.officeCashBook.findUnique({ where: { companyId } })) continue;
    const opened = daysFromNow(-40);
    await prisma.$transaction([
      prisma.officeCashBook.create({ data: { companyId, balance: new Prisma.Decimal(DEMO_OFFICE_CASH) } }),
      prisma.officeCashEntry.create({
        data: {
          id: seedId(`ofc-opening-${scope}`),
          companyId,
          at: opened,
          date: toDbDate(businessDateOf(opened)),
          kind: OfficeCashKind.OPENING,
          ref: 'OPENING',
          cashIn: new Prisma.Decimal(DEMO_OFFICE_CASH),
          narration: 'Opening balance (DEMO)',
          actorId: seedId('usr-arun'),
        },
      }),
    ]);
  }
  console.log('Seeded banks, expense heads and office cash');

  console.log('customer-receivables-service seed completed successfully!');
}

// Demo data. A real deployment never loads it: the test server opts in by name
if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_SEED !== 'true') {
  console.error('Refused: this seed loads demo data and NODE_ENV=production. Set ALLOW_DEMO_SEED=true only on a test server.');
  process.exit(1);
}

main()
  .catch((e) => {
    console.error('Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
