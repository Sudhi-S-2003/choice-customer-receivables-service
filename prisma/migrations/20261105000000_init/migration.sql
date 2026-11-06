-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- CreateEnum
CREATE TYPE "CustomerType" AS ENUM ('HORECA', 'RETAIL', 'SUPERMARKET', 'WALKIN');

-- CreateEnum
CREATE TYPE "CustomerChannel" AS ENUM ('INSTITUTIONAL', 'RETAIL', 'LULU');

-- CreateEnum
CREATE TYPE "ChannelSource" AS ENUM ('SAMPLES', 'GROUP', 'DEFAULT', 'MANUAL');

-- CreateEnum
CREATE TYPE "CustomerPriceSource" AS ENUM ('SEED', 'SAMPLES', 'MANUAL');

-- CreateEnum
CREATE TYPE "CashBankKind" AS ENUM ('CASH', 'BANK');

-- CreateEnum
CREATE TYPE "TenderMode" AS ENUM ('CASH', 'UPI', 'CARD', 'BANK', 'CHEQUE');

-- CreateEnum
CREATE TYPE "PriceLevel" AS ENUM ('INSTITUTIONAL', 'CASH_AND_CARRY', 'RETAIL', 'LULU', 'MRP');

-- CreateTable
CREATE TABLE "collection_owners" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "title" TEXT,
    "tallyGroup" TEXT NOT NULL,
    "staffUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "collection_owners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customers" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL DEFAULT 'CTL',
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tallyName" TEXT,
    "customerType" "CustomerType" NOT NULL,
    "channel" "CustomerChannel" NOT NULL DEFAULT 'INSTITUTIONAL',
    "channelSource" "ChannelSource" NOT NULL DEFAULT 'DEFAULT',
    "seriesPrefix" TEXT NOT NULL DEFAULT 'CW',
    "sisterCompany" TEXT,
    "gstin" TEXT,
    "address" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "pincode" TEXT NOT NULL,
    "distanceKm" DECIMAL(8,2) NOT NULL,
    "phone" TEXT NOT NULL,
    "stateCode" TEXT NOT NULL,
    "creditLimit" DECIMAL(12,2) NOT NULL,
    "currentOutstanding" DECIMAL(12,2) NOT NULL,
    "creditDays" INTEGER NOT NULL,
    "defaultPriceLevel" "PriceLevel" NOT NULL,
    "email" TEXT,
    "ownerId" TEXT,
    "tallyGroup" TEXT,
    "tallyGroupPending" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_bills" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL DEFAULT 'CTL',
    "customerId" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "opening" BOOLEAN NOT NULL DEFAULT false,
    "billDate" TIMESTAMP(3) NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "pending" DECIMAL(12,2) NOT NULL,
    "orderId" TEXT,
    "tripId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_bills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "receipts" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL DEFAULT 'CTL',
    "receiptNo" TEXT NOT NULL,
    "orderId" TEXT,
    "tripId" TEXT,
    "customerId" TEXT NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "change" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cashAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "context" TEXT NOT NULL,
    "cashCustody" TEXT NOT NULL DEFAULT 'DESK',
    "handoverId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_components" (
    "id" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "mode" "TenderMode" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "reference" TEXT,
    "bankName" TEXT,
    "chequeDate" TIMESTAMP(3),
    "photoUrl" TEXT,

    CONSTRAINT "payment_components_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bill_allocations" (
    "id" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "bill_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "counter_openings" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "counterId" TEXT NOT NULL DEFAULT 'COUNTER-01',
    "changeFloat" DECIMAL(10,2) NOT NULL,
    "denominations" JSONB NOT NULL,
    "openedBy" TEXT NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "counter_openings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "counter_closings" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "counterId" TEXT NOT NULL DEFAULT 'COUNTER-01',
    "closedBy" TEXT NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changeFloat" DECIMAL(10,2) NOT NULL,
    "floatDenominations" JSONB NOT NULL,
    "cashSales" DECIMAL(12,2) NOT NULL,
    "cashCollections" DECIMAL(12,2) NOT NULL,
    "driverCash" DECIMAL(12,2) NOT NULL,
    "expenses" JSONB NOT NULL,
    "expectedCash" DECIMAL(12,2) NOT NULL,
    "denominations" JSONB NOT NULL,
    "countedCash" DECIMAL(12,2) NOT NULL,
    "variance" DECIMAL(12,2) NOT NULL,
    "cashHandedToMd" DECIMAL(12,2) NOT NULL,
    "notes" TEXT,

    CONSTRAINT "counter_closings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_handovers" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "tripId" TEXT,
    "tripNumber" TEXT,
    "driverId" TEXT,
    "collectorId" TEXT,
    "expected" DECIMAL(12,2),
    "amount" DECIMAL(12,2) NOT NULL,
    "receiptIds" JSONB,
    "note" TEXT,
    "receivedBy" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "billingAmount" DECIMAL(12,2),
    "billingNote" TEXT,
    "billingReceivedBy" TEXT,
    "billingAt" TIMESTAMP(3),

    CONSTRAINT "cash_handovers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_bank_openings" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "kind" "CashBankKind" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "asOf" DATE NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_bank_openings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "opening_balance_state" (
    "companyId" TEXT NOT NULL,
    "goLiveAt" TIMESTAMP(3),
    "goLiveBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "opening_balance_state_pkey" PRIMARY KEY ("companyId")
);

-- CreateTable
CREATE TABLE "opening_import_logs" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "total" DECIMAL(16,2) NOT NULL,
    "replaced" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "opening_import_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_prices" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "source" "CustomerPriceSource" NOT NULL,
    "sampleCount" INTEGER,
    "lastDate" DATE,
    "levelLabel" TEXT,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_prices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_price_changes" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "oldPrice" DECIMAL(12,2),
    "newPrice" DECIMAL(12,2),
    "effectiveFrom" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "source" "CustomerPriceSource" NOT NULL,
    "changedBy" TEXT NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_price_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_audit_logs" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "customerId" TEXT,
    "ownerId" TEXT,
    "detail" TEXT NOT NULL,
    "reason" TEXT,
    "actorId" TEXT NOT NULL,
    "actorRole" TEXT NOT NULL,
    "refs" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_sequences" (
    "key" TEXT NOT NULL,
    "lastValue" INTEGER NOT NULL DEFAULT 0,
    "highestIssued" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_sequences_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "topic" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "headers" JSONB,
    "traceId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "collection_owners_companyId_name_idx" ON "collection_owners"("companyId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "collection_owners_companyId_tallyGroup_key" ON "collection_owners"("companyId", "tallyGroup");

-- CreateIndex
CREATE UNIQUE INDEX "collection_owners_companyId_staffUserId_key" ON "collection_owners"("companyId", "staffUserId");

-- CreateIndex
CREATE INDEX "customers_companyId_name_idx" ON "customers"("companyId", "name");

-- CreateIndex
CREATE INDEX "customers_companyId_channel_name_idx" ON "customers"("companyId", "channel", "name");

-- CreateIndex
CREATE INDEX "customers_companyId_customerType_name_idx" ON "customers"("companyId", "customerType", "name");

-- CreateIndex
CREATE INDEX "customers_companyId_ownerId_name_idx" ON "customers"("companyId", "ownerId", "name");

-- CreateIndex
CREATE INDEX "customers_companyId_sisterCompany_idx" ON "customers"("companyId", "sisterCompany");

-- CreateIndex
CREATE INDEX "customers_companyId_currentOutstanding_idx" ON "customers"("companyId", "currentOutstanding" DESC);

-- CreateIndex
CREATE INDEX "customers_companyId_createdAt_idx" ON "customers"("companyId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "customers_name_trgm" ON "customers" USING GIN ("name" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "customers_code_trgm" ON "customers" USING GIN ("code" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "customers_phone_trgm" ON "customers" USING GIN ("phone" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "customers_gstin_trgm" ON "customers" USING GIN ("gstin" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "customers_area_trgm" ON "customers" USING GIN ("area" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "customers_companyId_code_key" ON "customers"("companyId", "code");

-- CreateIndex
CREATE INDEX "customer_bills_companyId_opening_idx" ON "customer_bills"("companyId", "opening");

-- CreateIndex
CREATE INDEX "customer_bills_companyId_dueDate_idx" ON "customer_bills"("companyId", "dueDate");

-- CreateIndex
CREATE INDEX "customer_bills_companyId_billDate_idx" ON "customer_bills"("companyId", "billDate" DESC);

-- CreateIndex
CREATE INDEX "customer_bills_customerId_dueDate_idx" ON "customer_bills"("customerId", "dueDate");

-- CreateIndex
CREATE INDEX "customer_bills_customerId_billDate_idx" ON "customer_bills"("customerId", "billDate" DESC);

-- CreateIndex
CREATE INDEX "customer_bills_orderId_idx" ON "customer_bills"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_bills_companyId_customerId_ref_opening_key" ON "customer_bills"("companyId", "customerId", "ref", "opening");

-- CreateIndex
CREATE INDEX "receipts_companyId_createdAt_idx" ON "receipts"("companyId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "receipts_companyId_context_createdAt_idx" ON "receipts"("companyId", "context", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "receipts_companyId_customerId_createdAt_idx" ON "receipts"("companyId", "customerId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "receipts_createdBy_cashCustody_idx" ON "receipts"("createdBy", "cashCustody");

-- CreateIndex
CREATE INDEX "receipts_companyId_cashCustody_idx" ON "receipts"("companyId", "cashCustody");

-- CreateIndex
CREATE INDEX "receipts_context_createdAt_idx" ON "receipts"("context", "createdAt");

-- CreateIndex
CREATE INDEX "receipts_tripId_idx" ON "receipts"("tripId");

-- CreateIndex
CREATE UNIQUE INDEX "receipts_companyId_receiptNo_key" ON "receipts"("companyId", "receiptNo");

-- CreateIndex
CREATE UNIQUE INDEX "receipts_orderId_context_key" ON "receipts"("orderId", "context");

-- CreateIndex
CREATE INDEX "payment_components_receiptId_idx" ON "payment_components"("receiptId");

-- CreateIndex
CREATE INDEX "bill_allocations_receiptId_idx" ON "bill_allocations"("receiptId");

-- CreateIndex
CREATE INDEX "bill_allocations_billId_idx" ON "bill_allocations"("billId");

-- CreateIndex
CREATE UNIQUE INDEX "counter_openings_companyId_date_counterId_key" ON "counter_openings"("companyId", "date", "counterId");

-- CreateIndex
CREATE INDEX "counter_closings_companyId_date_idx" ON "counter_closings"("companyId", "date" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "counter_closings_companyId_date_counterId_key" ON "counter_closings"("companyId", "date", "counterId");

-- CreateIndex
CREATE UNIQUE INDEX "cash_handovers_tripId_key" ON "cash_handovers"("tripId");

-- CreateIndex
CREATE INDEX "cash_handovers_companyId_billingAt_idx" ON "cash_handovers"("companyId", "billingAt");

-- CreateIndex
CREATE INDEX "cash_handovers_companyId_collectorId_billingAt_idx" ON "cash_handovers"("companyId", "collectorId", "billingAt");

-- CreateIndex
CREATE INDEX "cash_handovers_receivedAt_idx" ON "cash_handovers"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "cash_bank_openings_companyId_account_key" ON "cash_bank_openings"("companyId", "account");

-- CreateIndex
CREATE INDEX "opening_import_logs_companyId_createdAt_idx" ON "opening_import_logs"("companyId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "customer_prices_companyId_customerId_idx" ON "customer_prices"("companyId", "customerId");

-- CreateIndex
CREATE INDEX "customer_prices_companyId_customerId_updatedAt_idx" ON "customer_prices"("companyId", "customerId", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "customer_prices_companyId_itemId_idx" ON "customer_prices"("companyId", "itemId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_prices_companyId_customerId_itemId_key" ON "customer_prices"("companyId", "customerId", "itemId");

-- CreateIndex
CREATE INDEX "customer_price_changes_companyId_itemId_changedAt_idx" ON "customer_price_changes"("companyId", "itemId", "changedAt" DESC);

-- CreateIndex
CREATE INDEX "customer_audit_logs_customerId_createdAt_idx" ON "customer_audit_logs"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "customer_audit_logs_ownerId_createdAt_idx" ON "customer_audit_logs"("ownerId", "createdAt");

-- CreateIndex
CREATE INDEX "customer_audit_logs_companyId_createdAt_idx" ON "customer_audit_logs"("companyId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_seq_key" ON "outbox_events"("seq");

-- CreateIndex
CREATE INDEX "outbox_events_publishedAt_nextAttemptAt_idx" ON "outbox_events"("publishedAt", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "outbox_events_topic_key_seq_idx" ON "outbox_events"("topic", "key", "seq");

-- AddForeignKey
ALTER TABLE "customers" ADD CONSTRAINT "customers_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "collection_owners"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_bills" ADD CONSTRAINT "customer_bills_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_components" ADD CONSTRAINT "payment_components_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "receipts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bill_allocations" ADD CONSTRAINT "bill_allocations_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bill_allocations" ADD CONSTRAINT "bill_allocations_billId_fkey" FOREIGN KEY ("billId") REFERENCES "customer_bills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_prices" ADD CONSTRAINT "customer_prices_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

