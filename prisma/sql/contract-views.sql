-- =============================================================================
-- customer-receivables-service: cross-service READ CONTRACT (AGENT.md §3.5)
--
-- Other services may read choice_customer_db ONLY through the v_* views below,
-- connecting as the read-only role `choice_customer_reader`. Tables are private:
-- they can change freely as long as these views keep their columns and meaning.
--
-- Apply after `prisma migrate deploy` (idempotent):
--   psql "$CUSTOMER_DATABASE_URL" -f prisma/sql/contract-views.sql
-- =============================================================================

-- Credit snapshot per customer (consumed by order-sales-service credit gate).
-- Overdue = open bills due before the start of today's business day (Asia/Kolkata).
-- Prisma DateTime columns are timestamp(3) holding UTC, hence the AT TIME ZONE chain.
-- New columns are appended: CREATE OR REPLACE VIEW cannot reorder existing ones.
CREATE OR REPLACE VIEW v_customer_credit_snapshot AS
SELECT
  c.id                    AS customer_id,
  c.code                  AS code,
  c.name                  AS name,
  c."customerType"::text  AS customer_type,
  c.gstin                 AS gstin,
  c."stateCode"           AS state_code,
  c."defaultPriceLevel"::text   AS default_price_level,
  c."creditDays"          AS credit_days,
  c."creditLimit"         AS credit_limit,
  c."currentOutstanding"  AS current_outstanding,
  COALESCE(od.overdue_amount, 0) AS overdue_amount,
  od.oldest_overdue_due_date     AS oldest_overdue_due_date,
  c."companyId"           AS company_id,
  c.channel::text         AS channel,
  c."seriesPrefix"        AS series_prefix,
  c."ownerId"             AS owner_id,
  c."sisterCompany"       AS sister_company,
  od.oldest_overdue_ref   AS oldest_overdue_ref
FROM customers c
LEFT JOIN LATERAL (
  SELECT
    SUM(b.pending)    AS overdue_amount,
    MIN(b."dueDate")  AS oldest_overdue_due_date,
    (ARRAY_AGG(b.ref ORDER BY b."dueDate", b."billDate", b.ref))[1] AS oldest_overdue_ref
  FROM customer_bills b
  WHERE b."customerId" = c.id
    AND b.pending > 0
    AND b."dueDate" < ((date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'UTC')
) od ON TRUE;

-- Delivery contact per customer (consumed by logistics-dispatch-service run-sheet and e-way bill distance,
-- and by document-scan-service customer matching). New columns are appended.
CREATE OR REPLACE VIEW v_customer_contact AS
SELECT
  c.id             AS customer_id,
  c.code           AS code,
  c.name           AS name,
  c.phone          AS phone,
  c.address        AS address,
  c.area           AS area,
  c.pincode        AS pincode,
  c."distanceKm"   AS distance_km,
  c.gstin          AS gstin,
  c."stateCode"    AS state_code,
  c.email          AS email,
  c."companyId"    AS company_id,
  c."defaultPriceLevel"::text AS default_price_level,
  c."customerType"::text AS customer_type,
  c."sisterCompany" AS sister_company
FROM customers c;

-- Open bills per customer (consumed by notification-email-service balance and overdue notices).
-- bill_date and due_date are timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_customer_open_bills AS
SELECT
  b.id            AS bill_id,
  b."companyId"   AS company_id,
  b."customerId"  AS customer_id,
  b.ref           AS bill_ref,
  b."billDate"    AS bill_date,
  b."dueDate"     AS due_date,
  b.pending       AS pending
FROM customer_bills b
WHERE b.pending > 0;

-- A customer's own price per item (consumed by order-sales-service pricing). It overrides the price level.
-- last_date is a DATE. updated_at is timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_customer_prices AS
SELECT
  p."companyId"    AS company_id,
  p."customerId"   AS customer_id,
  p."itemId"       AS item_id,
  p."unitPrice"    AS unit_price,
  p.source::text   AS source,
  p."sampleCount"  AS sample_count,
  p."lastDate"     AS last_date,
  p."levelLabel"   AS level_label,
  p."updatedAt"    AS updated_at
FROM customer_prices p;

-- History of customer prices. new_price null = removed, old_price null = there was none.
-- effective_from is a DATE. changed_at is timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_customer_price_changes AS
SELECT
  c.id               AS id,
  c."companyId"      AS company_id,
  c."customerId"     AS customer_id,
  c."customerName"   AS customer_name,
  c."itemId"         AS item_id,
  c."oldPrice"       AS old_price,
  c."newPrice"       AS new_price,
  c."effectiveFrom"  AS effective_from,
  c.reason           AS reason,
  c.source::text     AS source,
  c."changedBy"      AS changed_by,
  c."changedAt"      AS changed_at
FROM customer_price_changes c;

-- Opening balances this service holds, one row per company and kind (consumed by inventory-godown-service's composed
-- GET /inventory/opening/status). A company with nothing imported still has its rows. go_live_at is timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_opening_status AS
SELECT
  c.company_id                AS company_id,
  k.kind                      AS kind,
  COALESCE(k.entries, 0)::int AS entries,
  COALESCE(k.total, 0)        AS total,
  s."goLiveAt"                AS go_live_at,
  s."goLiveBy"                AS go_live_by
FROM (VALUES ('CTL'), ('FS')) AS c(company_id)
LEFT JOIN opening_balance_state s ON s."companyId" = c.company_id
CROSS JOIN LATERAL (
  SELECT 'CUSTOMER_BILLS' AS kind, COUNT(*) AS entries, SUM(b.amount) AS total
  FROM customer_bills b
  WHERE b."companyId" = c.company_id AND b.opening
  UNION ALL
  SELECT 'CASH_BANK', COUNT(*), SUM(o.amount)
  FROM cash_bank_openings o
  WHERE o."companyId" = c.company_id
) k;

-- Posted opening files, for the same status. created_at is timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_opening_imports AS
SELECT
  l.id           AS id,
  l."companyId"  AS company_id,
  l.kind         AS kind,
  l."rowCount"   AS row_count,
  l.total        AS total,
  l.replaced     AS replaced,
  l."createdBy"  AS created_by,
  l."createdAt"  AS created_at
FROM opening_import_logs l;

-- Cash and bank balances at opening, for the same status. as_of is a DATE. A negative amount is an overdraft.
CREATE OR REPLACE VIEW v_cash_bank_opening AS
SELECT
  o."companyId"  AS company_id,
  o.account      AS account,
  o.kind::text   AS kind,
  o.amount       AS amount,
  o."asOf"       AS as_of
FROM cash_bank_openings o;

-- Receipts (consumed by order-sales-service for the billing desk overview).
-- created_at is timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_receipts AS
SELECT
  r.id           AS receipt_id,
  r."companyId"  AS company_id,
  r."receiptNo"  AS receipt_no,
  r."customerId" AS customer_id,
  r."orderId"    AS order_id,
  r.context      AS context,
  r.total        AS total,
  r."createdAt"  AS created_at
FROM receipts r;

-- One row per tender on a receipt (consumed by order-sales-service: collections by mode; compliance-einvoice-service: the
-- printed invoice's payment breakdown). created_at is the receipt's, timestamp(3) holding UTC. reference is the UPI, bank or
-- cheque reference as billing typed it, which the printed invoice shows as the demo does.
CREATE OR REPLACE VIEW v_receipt_components AS
SELECT
  c.id           AS component_id,
  r."companyId"  AS company_id,
  c."receiptId"  AS receipt_id,
  c.mode::text   AS mode,
  c.amount       AS amount,
  r."createdAt"  AS created_at,
  c.reference    AS reference
FROM payment_components c
JOIN receipts r ON r.id = c."receiptId";

-- Days a company's billing counter is closed (consumed by procurement-payables-service: no more cash to suppliers from a
-- closed counter). closing_date is a business date.
CREATE OR REPLACE VIEW v_counter_closings AS
SELECT
  c.date        AS closing_date,
  c."counterId" AS counter_id,
  c."companyId" AS company_id
FROM counter_closings c;

-- What moves a customer's ledger balance, one row per bill and per amount allocated against one (consumed by
-- notification-email-service: a statement's balance at the end of the month, and its lines). at is timestamp(3) holding UTC.
-- ref is the bill, receipt or credit note number; kind is the demo ledger's row kind (OPENING_BILL, INVOICE, RECEIPT,
-- CREDIT_NOTE, CASH_REFUND) or CREDIT_NOTE_REVERSAL. Both are appended last: a view's columns never reorder.
CREATE OR REPLACE VIEW v_customer_ledger_moves AS
SELECT b."customerId" AS customer_id, b."billDate" AS at, b.amount AS amount,
       b.ref AS ref, CASE WHEN b.opening THEN 'OPENING_BILL' ELSE 'INVOICE' END AS kind
FROM customer_bills b
UNION ALL
SELECT r."customerId", r."createdAt", -a.amount, r."receiptNo", 'RECEIPT'
FROM bill_allocations a
JOIN receipts r ON r.id = a."receiptId"
-- A credit note takes its whole total off, whether it went to bills or on account
UNION ALL
SELECT n."customerId", n."issuedAt", -n.total, n."cnNo", 'CREDIT_NOTE'
FROM credit_notes n
WHERE n."issuedAt" IS NOT NULL
-- A refund pays it back in cash, so the balance ends where it was
UNION ALL
SELECT n."customerId", n."issuedAt", n."cashRefunded", n."cnNo", 'CASH_REFUND'
FROM credit_notes n
WHERE n."issuedAt" IS NOT NULL AND n."refundCash"
-- A reversal is the opposite of both
UNION ALL
SELECT n."customerId", n."reversedAt", n.total - n."cashRefunded", n."cnNo", 'CREDIT_NOTE_REVERSAL'
FROM credit_notes n
WHERE n."reversedAt" IS NOT NULL;

-- Read-only role for sibling services (set a real password via your secrets manager)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'choice_customer_reader') THEN
    -- No password: it cannot sign in until `npm run db:reader-password` sets one from the secrets manager
    CREATE ROLE choice_customer_reader LOGIN PASSWORD NULL;
  END IF;
END
$$;

-- Its own limits, whoever connects and by which path. Consumers reach PostgreSQL through PgBouncer in transaction
-- mode, which passes no startup setting, so a reader cannot set statement_timeout when it connects. A consumer that
-- needs longer sets its own limit inside a short transaction (set_config(..., true)); none can stay idle in one for long
ALTER ROLE choice_customer_reader SET statement_timeout = '2s';
ALTER ROLE choice_customer_reader SET idle_in_transaction_session_timeout = '60s';

GRANT CONNECT ON DATABASE choice_customer_db TO choice_customer_reader;
GRANT USAGE ON SCHEMA public TO choice_customer_reader;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM choice_customer_reader;
GRANT SELECT ON v_customer_ledger_moves, v_customer_credit_snapshot, v_customer_contact, v_customer_open_bills, v_customer_prices, v_customer_price_changes, v_opening_status, v_opening_imports, v_cash_bank_opening, v_receipts, v_receipt_components, v_counter_closings TO choice_customer_reader;

-- =============================================================================
-- analytics-reporting-service: dashboard, reports and activity. Same reader role.
-- Bills are aged by whole days past the due date's Indian business date, as the demo's ageBills.
-- =============================================================================

-- One row per customer with its open bills aged two ways: the demo's buckets and 0-30, 31-60, 61-90, 90+.
CREATE OR REPLACE VIEW v_analytics_customers AS
SELECT
  c.id                    AS customer_id,
  c."companyId"           AS company_id,
  c.code                  AS code,
  c.name                  AS name,
  c."customerType"::text  AS customer_type,
  c.channel::text         AS channel,
  c.gstin                 AS gstin,
  c."sisterCompany"       AS sister_company,
  c."ownerId"             AS owner_id,
  ow.name                 AS owner_name,
  ow.title                AS owner_title,
  c."creditLimit"         AS credit_limit,
  c."creditDays"          AS credit_days,
  c."currentOutstanding"  AS current_outstanding,
  COALESCE(a.open_bills, 0)::int  AS open_bills,
  COALESCE(a.not_due, 0)          AS not_due,
  COALESCE(a.d0_7, 0)             AS d0_7,
  COALESCE(a.d8_15, 0)            AS d8_15,
  COALESCE(a.d16_30, 0)           AS d16_30,
  COALESCE(a.d30_plus, 0)         AS d30_plus,
  COALESCE(a.d1_30, 0)            AS d1_30,
  COALESCE(a.d31_60, 0)           AS d31_60,
  COALESCE(a.d61_90, 0)           AS d61_90,
  COALESCE(a.d90_plus, 0)         AS d90_plus,
  COALESCE(a.overdue, 0)          AS overdue,
  COALESCE(a.oldest_days, 0)::int AS oldest_days,
  ROUND(COALESCE(a.risk_score, 0), 2) AS risk_score,
  r.last_receipt_at       AS last_receipt_at,
  COALESCE(cr.on_account, 0) AS on_account
FROM customers c
LEFT JOIN collection_owners ow ON ow.id = c."ownerId"
LEFT JOIN LATERAL (
  SELECT
    COUNT(*)                                                AS open_bills,
    SUM(x.pending) FILTER (WHERE x.days <= 0)               AS not_due,
    SUM(x.pending) FILTER (WHERE x.days BETWEEN 1 AND 7)    AS d0_7,
    SUM(x.pending) FILTER (WHERE x.days BETWEEN 8 AND 15)   AS d8_15,
    SUM(x.pending) FILTER (WHERE x.days BETWEEN 16 AND 30)  AS d16_30,
    SUM(x.pending) FILTER (WHERE x.days > 30)               AS d30_plus,
    SUM(x.pending) FILTER (WHERE x.days BETWEEN 1 AND 30)   AS d1_30,
    SUM(x.pending) FILTER (WHERE x.days BETWEEN 31 AND 60)  AS d31_60,
    SUM(x.pending) FILTER (WHERE x.days BETWEEN 61 AND 90)  AS d61_90,
    SUM(x.pending) FILTER (WHERE x.days > 90)               AS d90_plus,
    SUM(x.pending) FILTER (WHERE x.days > 0)                AS overdue,
    MAX(GREATEST(x.days, 0))                                AS oldest_days,
    SUM(x.pending * GREATEST(x.days, 0))                    AS risk_score
  FROM (
    SELECT
      b.pending AS pending,
      (now() AT TIME ZONE 'Asia/Kolkata')::date - (b."dueDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS days
    FROM customer_bills b
    WHERE b."customerId" = c.id AND b.pending > 0
  ) x
) a ON TRUE
LEFT JOIN LATERAL (
  SELECT MAX(rc."createdAt") AS last_receipt_at
  FROM receipts rc
  WHERE rc."companyId" = c."companyId" AND rc."customerId" = c.id
) r ON TRUE
LEFT JOIN LATERAL (
  SELECT SUM(n."onAccount") AS on_account
  FROM credit_notes n
  WHERE n."customerId" = c.id AND n.status = 'ISSUED' AND n."onAccount" > 0
) cr ON TRUE;

-- Open bills with their age in days, for book-wide ageing. Not the view above: this one is per bill and cheap to total.
CREATE OR REPLACE VIEW v_analytics_open_bills AS
SELECT
  b.id           AS bill_id,
  b."companyId"  AS company_id,
  b."customerId" AS customer_id,
  b.pending      AS pending,
  GREATEST((now() AT TIME ZONE 'Asia/Kolkata')::date - (b."dueDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date, 0) AS overdue_days
FROM customer_bills b
WHERE b.pending > 0;

-- Collection owners, so a report's totals by owner can list an owner with nothing due.
CREATE OR REPLACE VIEW v_analytics_collection_owners AS
SELECT
  o.id          AS owner_id,
  o."companyId" AS company_id,
  o.name        AS name,
  o.title       AS title
FROM collection_owners o;

-- One row per receipt with its tenders pivoted, for the collections register. created_at is timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_analytics_receipts AS
SELECT
  r.id                 AS receipt_id,
  r."companyId"        AS company_id,
  r."receiptNo"        AS receipt_no,
  r."customerId"       AS customer_id,
  c.name               AS customer_name,
  c.channel::text      AS channel,
  c."sisterCompany"    AS sister_company,
  c."ownerId"          AS owner_id,
  ow.name              AS owner_name,
  ow.title             AS owner_title,
  r."orderId"          AS order_id,
  r."tripId"           AS trip_id,
  r.context            AS context,
  r.total              AS total,
  COALESCE(t.cash, 0)   AS cash,
  COALESCE(t.upi, 0)    AS upi,
  COALESCE(t.card, 0)   AS card,
  COALESCE(t.bank, 0)   AS bank,
  COALESCE(t.cheque, 0) AS cheque,
  COALESCE(t.cheque_details, '') AS cheque_details,
  COALESCE(t.reference, '')      AS reference,
  COALESCE(al.against, '')       AS against,
  r."createdBy"        AS created_by,
  r."createdAt"        AS created_at
FROM receipts r
JOIN customers c ON c.id = r."customerId"
LEFT JOIN collection_owners ow ON ow.id = c."ownerId"
LEFT JOIN LATERAL (
  SELECT
    SUM(pc.amount) FILTER (WHERE pc.mode = 'CASH')   AS cash,
    SUM(pc.amount) FILTER (WHERE pc.mode = 'UPI')    AS upi,
    SUM(pc.amount) FILTER (WHERE pc.mode = 'CARD')   AS card,
    SUM(pc.amount) FILTER (WHERE pc.mode = 'BANK')   AS bank,
    SUM(pc.amount) FILTER (WHERE pc.mode = 'CHEQUE') AS cheque,
    string_agg(concat_ws(' · ', pc.reference, pc."bankName", to_char(pc."chequeDate", 'YYYY-MM-DD')), '; ') FILTER (WHERE pc.mode = 'CHEQUE') AS cheque_details,
    string_agg(pc.reference, ', ') FILTER (WHERE pc.reference IS NOT NULL AND pc.reference <> '') AS reference
  FROM payment_components pc
  WHERE pc."receiptId" = r.id
) t ON TRUE
LEFT JOIN LATERAL (
  SELECT string_agg(ba.ref, ', ') AS against
  FROM bill_allocations ba
  WHERE ba."receiptId" = r.id
) al ON TRUE;

-- Cash not yet with billing: delivery cash a driver holds, field collections a collector holds, and trip cash a collector
-- received from the driver and has not handed to billing, per person and trip.
CREATE OR REPLACE VIEW v_analytics_cash_custody AS
SELECT
  r."companyId"  AS company_id,
  r."createdBy"  AS user_id,
  r.context      AS context,
  r."tripId"     AS trip_id,
  SUM(r."cashAmount") AS amount
FROM receipts r
WHERE r."cashCustody" = 'HELD' AND r."cashAmount" > 0
GROUP BY r."companyId", r."createdBy", r.context, r."tripId"
UNION ALL
SELECT
  h."companyId",
  h."collectorId",
  'COLLECTOR',
  h."tripId",
  h.amount
FROM cash_handovers h
WHERE h."sourceType" = 'DRIVER_TRIP' AND h."collectorId" IS NOT NULL AND h."billingAt" IS NULL AND h.amount > 0;

-- Counter closings, one counter day per company.
CREATE OR REPLACE VIEW v_analytics_counter_closings AS
SELECT
  c.id             AS closing_id,
  c.date           AS date,
  c.variance       AS variance,
  c."companyId"    AS company_id,
  c."cashToOffice" AS cash_to_office
FROM counter_closings c;

-- Activity feed (one shape across services: entry_key, company_id, at, action, actor_id, actor_role, order_id, detail,
-- cost_value, refs, entry_id). A null company_id belongs to no book. refs is what the entry touched. entry_id is the raw
-- row id, appended last: analytics pages by (at, entry_id), which the [createdAt, id] index serves; entry_key stays the
-- audit key it stores.
CREATE OR REPLACE VIEW v_activity_customer AS
SELECT
  'customer-audit:' || a.id AS entry_key,
  a."companyId"    AS company_id,
  a."createdAt"    AS at,
  a.action         AS action,
  a."actorId"      AS actor_id,
  a."actorRole"    AS actor_role,
  CASE WHEN a.action LIKE 'CREDIT_NOTE%' THEN a.refs->>'orderId' END AS order_id,
  a.detail         AS detail,
  NULL::numeric    AS cost_value,
  jsonb_strip_nulls(jsonb_build_object('customerId', a."customerId", 'customerName', c.name, 'ownerId', a."ownerId")) || COALESCE(a.refs::jsonb, '{}'::jsonb) AS refs,
  a.id             AS entry_id
FROM customer_audit_logs a
LEFT JOIN customers c ON c.id = a."customerId";

-- Cash that reached the billing drawer, at the moment it got there: what a closing expects, before supplier cash, which procurement
-- holds. The change float is never here, and neither is cash a driver or collector still holds. The dashboard's cash in the drawer.
CREATE OR REPLACE VIEW v_analytics_drawer_cash AS
SELECT
  r."companyId"  AS company_id,
  r."createdAt"  AS at,
  r."cashAmount" AS amount
FROM receipts r
WHERE r.context = 'COUNTER' OR (r.context = 'COLLECTION' AND r."cashCustody" = 'DESK')
UNION ALL
SELECT
  h."companyId",
  h."billingAt",
  h."billingAmount"
FROM cash_handovers h
WHERE h."billingAt" IS NOT NULL;

GRANT SELECT ON v_analytics_customers, v_analytics_open_bills, v_analytics_collection_owners, v_analytics_receipts, v_analytics_cash_custody, v_analytics_counter_closings, v_analytics_drawer_cash, v_activity_customer TO choice_customer_reader;

-- Every line of the office cash book, in posting order: ORDER BY at, seq. date is the business date (a backdated closing's
-- is earlier than its at). balance is the running balance after the line, whatever else the query filters on. A reversal is
-- an opposite line of the same kind and ref, with reverses_entry_id set, so summing cash_out - cash_in by kind nets
-- reversals out. narration has bank names masked. Consumed by analytics-reporting-service.
CREATE OR REPLACE VIEW v_analytics_office_cash_entries AS
SELECT
  e.id                AS entry_id,
  e."companyId"       AS company_id,
  e.seq               AS seq,
  e.at                AS at,
  e.date              AS date,
  e.kind::text        AS kind,
  e.ref               AS ref,
  e."cashIn"          AS cash_in,
  e."cashOut"         AS cash_out,
  SUM(e."cashIn" - e."cashOut") OVER (PARTITION BY e."companyId" ORDER BY e.at, e.seq) AS balance,
  e.narration         AS narration,
  e."actorId"         AS actor_id,
  e."closingId"       AS closing_id,
  e."voucherId"       AS voucher_id,
  e."creditNoteId"    AS credit_note_id,
  e."reversesEntryId" AS reverses_entry_id
FROM office_cash_entries e;

-- Petty cash vouchers with their expense head. created_on is the business date raised. PAID counts as paid; REVERSED was
-- paid and then reversed, keeping its number; AWAITING_APPROVAL and REJECTED moved no cash.
CREATE OR REPLACE VIEW v_analytics_petty_vouchers AS
SELECT
  v.id               AS voucher_id,
  v."companyId"      AS company_id,
  v."voucherNo"      AS voucher_no,
  v."headId"         AS head_id,
  h.name             AS head_name,
  v."paidTo"         AS paid_to,
  v.amount           AS amount,
  v.note             AS note,
  v.status::text     AS status,
  v."createdBy"      AS created_by,
  v."createdAt"      AS created_at,
  ((v."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date AS created_on,
  v."decidedBy"      AS decided_by,
  v."decidedAt"      AS decided_at,
  v."decisionNote"   AS decision_note,
  v."paidAt"         AS paid_at,
  v."reversedBy"     AS reversed_by,
  v."reversedAt"     AS reversed_at,
  v."reversalReason" AS reversal_reason,
  h."tallyName"      AS head_tally_name
FROM petty_vouchers v
JOIN expense_heads h ON h.id = v."headId";

GRANT SELECT ON v_analytics_office_cash_entries, v_analytics_petty_vouchers TO choice_customer_reader;

-- The series this service mints per company and financial year: receipts, credit notes and the office cash vouchers (consumed
-- by compliance-einvoice-service: the document numbering screen shows them, and refuses a next number at or below what was
-- really issued).
CREATE OR REPLACE VIEW v_document_sequences AS
SELECT
  split_part(d.key, ':', 1) AS series_key,
  split_part(d.key, ':', 2) AS company_id,
  split_part(d.key, ':', 3) AS fy,
  d."lastValue" + 1         AS next_value,
  d."highestIssued"         AS highest_issued
FROM document_sequences d
WHERE split_part(d.key, ':', 1) IN ('RCT', 'CN', 'CMD', 'CTR', 'PCV');

GRANT SELECT ON v_document_sequences TO choice_customer_reader;

-- =============================================================================
-- Credit notes. No cost in any of these. issued_at and created_at are timestamp(3) holding UTC; issued_on, reversed_on and
-- created_on are Indian business dates. A rejected note has no number and credits nothing; a reversed one keeps its number.
-- =============================================================================

-- One row per note, for any service that only needs to know what a note is.
CREATE OR REPLACE VIEW v_credit_notes AS
SELECT
  n.id               AS credit_note_id,
  n."companyId"      AS company_id,
  n."cnNo"           AS cn_no,
  n.status::text     AS status,
  n.kind::text       AS kind,
  n."customerId"     AS customer_id,
  n."orderId"        AS order_id,
  n."invoiceNo"      AS invoice_no,
  n.total            AS total,
  n."onAccount"      AS on_account,
  n."cashRefunded"   AS cash_refunded,
  n."hasGoods"       AS has_goods,
  n."issuedAt"       AS issued_at,
  n."reversedAt"     AS reversed_at
FROM credit_notes n;

-- One row per note with its tax split and how it settled: the CREDIT_NOTES report, the dashboard's returns, and the negative
-- rows of the sales register. goods_stage is NONE, NOT_YET, WITH_GODOWN, BACK, NOT_RECEIVED or REVERSED.
CREATE OR REPLACE VIEW v_analytics_credit_notes AS
SELECT
  n.id                 AS credit_note_id,
  n."companyId"        AS company_id,
  n."cnNo"             AS cn_no,
  n.kind::text         AS kind,
  n.status::text       AS status,
  n."customerId"       AS customer_id,
  c.name               AS customer_name,
  c.gstin              AS gstin,
  c.channel::text      AS channel,
  c."sisterCompany"    AS sister_company,
  c."ownerId"          AS owner_id,
  n."orderId"          AS order_id,
  n."orderNo"          AS order_no,
  n."invoiceNo"        AS invoice_no,
  n.reason::text       AS reason,
  n.note               AS note,
  n."isInterState"     AS is_inter_state,
  n."placeOfSupply"    AS place_of_supply,
  n.subtotal           AS subtotal,
  n."cgstAmount"       AS cgst,
  n."sgstAmount"       AS sgst,
  n."igstAmount"       AS igst,
  n."discountAmount"   AS discount,
  n."roundOff"         AS round_off,
  n.total              AS total,
  COALESCE(a.to_bills, 0) AS to_bills,
  COALESCE(a.against, '') AS against_bills,
  n."onAccount"        AS on_account,
  n."refundCash"       AS refund_cash,
  n."cashRefunded"     AS cash_refunded,
  n."hasGoods"         AS has_goods,
  CASE
    WHEN NOT n."hasGoods" THEN 'NONE'
    WHEN n.status = 'REVERSED' THEN 'REVERSED'
    WHEN n.status <> 'ISSUED' THEN 'NOT_YET'
    WHEN n."inspectedAt" IS NULL THEN 'WITH_GODOWN'
    WHEN n."notReceivedQty" > 0 THEN 'NOT_RECEIVED'
    ELSE 'BACK'
  END                  AS goods_stage,
  n."createdBy"        AS created_by,
  n."createdAt"        AS created_at,
  ((n."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date AS created_on,
  n."decidedBy"        AS decided_by,
  n."decidedAt"        AS decided_at,
  n."issuedAt"         AS issued_at,
  ((n."issuedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date AS issued_on,
  n."reversedBy"       AS reversed_by,
  n."reversedAt"       AS reversed_at,
  ((n."reversedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date AS reversed_on,
  n."reversalReason"   AS reversal_reason
FROM credit_notes n
JOIN customers c ON c.id = n."customerId"
LEFT JOIN LATERAL (
  SELECT
    SUM(x.amount) AS to_bills,
    string_agg(DISTINCT x.ref, ', ') FILTER (WHERE x.amount > 0) AS against
  FROM credit_note_allocations x
  WHERE x."creditNoteId" = n.id
) a ON TRUE;

-- One row per note line: netting HSN and margin. qty is null on a value-only line: no goods came back, so it takes value off and
-- no cost. good_qty, damaged_qty and not_received_qty stay null until the godown signs off. Goods not received keep their cost.
CREATE OR REPLACE VIEW v_analytics_credit_note_lines AS
SELECT
  l.id                AS line_id,
  n.id                AS credit_note_id,
  n."companyId"       AS company_id,
  n."cnNo"            AS cn_no,
  n.kind::text        AS kind,
  n.status::text      AS status,
  n."customerId"      AS customer_id,
  n."orderId"         AS order_id,
  n."invoiceNo"       AS invoice_no,
  n."isInterState"    AS is_inter_state,
  l."orderItemId"     AS order_item_id,
  l."itemId"          AS item_id,
  l.sku               AS sku,
  l."itemName"        AS item_name,
  l.uom               AS uom,
  l."hsnCode"         AS hsn_code,
  l.qty               AS qty,
  l.rate              AS rate,
  l."gstRate"         AS gst_rate,
  l."taxableAmount"   AS taxable,
  l."cgstAmount"      AS cgst,
  l."sgstAmount"      AS sgst,
  l."igstAmount"      AS igst,
  l."lineTotal"       AS line_total,
  l."godownId"        AS godown_id,
  l."goodQty"         AS good_qty,
  l."damagedQty"      AS damaged_qty,
  l."notReceivedQty"  AS not_received_qty,
  n."issuedAt"        AS issued_at,
  ((n."issuedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date AS issued_on,
  n."reversedAt"      AS reversed_at,
  c.name              AS customer_name,
  c.channel::text     AS customer_channel
FROM credit_note_lines l
JOIN credit_notes n ON n.id = l."creditNoteId"
JOIN customers c ON c.id = n."customerId";

GRANT SELECT ON v_credit_notes, v_analytics_credit_notes, v_analytics_credit_note_lines TO choice_customer_reader;

-- =============================================================================
-- tally-sync-service: customer ledgers, receipts, credit notes, refunds and office cash vouchers
-- (docs/architecture/tally-sync-contracts.md, section 3). Same reader role. at and every *_at column are timestamp(3)
-- holding UTC. A scanned view says when a row is ready, what can still change on it (key, '' for nothing) and whether it
-- was reversed (cancelled). Bank names can hold an account number: the reader masks them in logs. No cost.
-- tally_master_id (appended last, Stage 3: tally-bring-in-contract.md) is set on a document entered only in Tally and brought
-- in: the scan links its job to that Tally voucher as already SYNCED and never queues it back. Null on every other row.
-- tally_brought_in_by (appended after it, 10 Nov 2026) is the person who brought it in, shown on the linked job's history.
-- =============================================================================

-- Customer ledgers. key is the group Tally must hold: the pending group of an owner change, else the group Tally holds,
-- so the key stays the same once the move reached Tally and the pending group was cleared. Scanned by company_id and at
-- (index [companyId, createdAt]).
CREATE OR REPLACE VIEW v_tally_customers AS
SELECT
  c."companyId"                  AS company_id,
  c.id                           AS customer_id,
  c.code                         AS code,
  c.name                         AS name,
  c."tallyName"                  AS tally_name,
  c."tallyGroup"                 AS tally_group,
  c."tallyGroupPending"          AS tally_group_pending,
  c.channel::text                AS channel,
  c."defaultPriceLevel"::text    AS default_price_level,
  c."sisterCompany"              AS sister_company,
  c.gstin                        AS gstin,
  c."stateCode"                  AS state_code,
  c.pincode                      AS pincode,
  c.address                      AS address,
  c."creditDays"                 AS credit_days,
  c."createdAt"                  AS at,
  COALESCE(c."tallyGroupPending", c."tallyGroup", '') AS key,
  TRUE                           AS ready
FROM customers c;

-- Each customer's balance for the nightly party check. Sister ledgers are skipped by the reader. Read whole per company.
CREATE OR REPLACE VIEW v_tally_customer_balances AS
SELECT
  c."companyId"          AS company_id,
  c.id                   AS customer_id,
  c."currentOutstanding" AS current_outstanding,
  c."sisterCompany"      AS sister_company
FROM customers c;

-- Receipt header. Always ready here: a counter receipt is minted before its invoice, so the reader holds a receipt whose
-- bills cannot be named yet. Scanned by company_id and at (index [companyId, createdAt]).
CREATE OR REPLACE VIEW v_tally_receipts AS
SELECT
  r."companyId"  AS company_id,
  r.id           AS doc_id,
  r."receiptNo"  AS doc_no,
  r."customerId" AS customer_id,
  r."orderId"    AS order_id,
  r.context      AS context,
  r.total        AS total,
  r."createdAt"  AS at,
  TRUE           AS ready,
  ''::text       AS key,
  r."tallyMasterId" AS tally_master_id,
  r."tallyBroughtInBy" AS tally_brought_in_by
FROM receipts r;

-- Agst Ref per bill, with the bill's order (its SALES job is the parent) and whether it is an opening bill (no parent).
-- Read by doc_id (index [receiptId]).
CREATE OR REPLACE VIEW v_tally_receipt_allocations AS
SELECT
  a."receiptId"  AS doc_id,
  a.id           AS allocation_id,
  a."billId"     AS bill_id,
  a.ref          AS ref,
  a.amount       AS amount,
  b."orderId"    AS bill_order_id,
  b.opening      AS bill_opening
FROM bill_allocations a
JOIN customer_bills b ON b.id = a."billId";

-- Tenders with cheque details. Change is not stored, so the tenders add up to the receipt's total.
-- Read by doc_id (index [receiptId]).
CREATE OR REPLACE VIEW v_tally_receipt_tenders AS
SELECT
  p."receiptId"  AS doc_id,
  p.id           AS component_id,
  p.mode::text   AS mode,
  p.amount       AS amount,
  p.reference    AS reference,
  p."bankName"   AS bank_name,
  p."chequeDate" AS cheque_date
FROM payment_components p;

-- Credit note header. series_no is the number inside cn_no (CTL/CN-281/26-27 gives 281), fy its suffix. key: the godown's
-- sign-off (inspectedAt, copied from inventory's return_inspected event), what is left on account, and the number of
-- allocation rows, so sign-off and every set-off queue an alteration. Scanned by company_id and at (index [companyId, issuedAt]).
CREATE OR REPLACE VIEW v_tally_credit_notes AS
SELECT
  n."companyId"        AS company_id,
  n.id                 AS doc_id,
  n."cnNo"             AS doc_no,
  substring(n."cnNo" from '-H?(\d+)(?:/|$)')::int AS series_no,
  substring(n."cnNo" from '/([0-9]{2}-[0-9]{2})$') AS fy,
  n.kind::text         AS kind,
  n.status::text       AS status,
  n."customerId"       AS customer_id,
  n."orderId"          AS order_id,
  n."invoiceNo"        AS invoice_no,
  n.reason::text       AS reason,
  n.note               AS note,
  n."isInterState"     AS is_inter_state,
  n.subtotal           AS subtotal,
  n."cgstAmount"       AS cgst_amount,
  n."sgstAmount"       AS sgst_amount,
  n."igstAmount"       AS igst_amount,
  n."discountAmount"   AS discount_amount,
  n."roundOff"         AS round_off,
  n.total              AS total,
  n."onAccount"        AS on_account,
  n."refundCash"       AS refund_cash,
  n."cashRefunded"     AS cash_refunded,
  n."hasGoods"         AS has_goods,
  n."inspectionId"     AS inspection_id,
  n."inspectedAt"      AS inspected_at,
  n."issuedAt"         AS at,
  (n.status::text IN ('ISSUED', 'REVERSED') AND n."cnNo" IS NOT NULL AND n."issuedAt" IS NOT NULL) AS ready,
  (n.status::text = 'REVERSED') AS cancelled,
  CASE WHEN n."inspectedAt" IS NOT NULL THEN 'INSPECTED' ELSE '' END
    || '|' || n."onAccount"::text
    || '|' || (SELECT COUNT(*) FROM credit_note_allocations a WHERE a."creditNoteId" = n.id)::text AS key,
  n."tallyMasterId"    AS tally_master_id,
  n."tallyBroughtInBy" AS tally_brought_in_by
FROM credit_notes n;

-- Credit note lines. qty is null on a value-only line: no quantity tags. good_qty, damaged_qty and not_received_qty are
-- copied from the godown's sign-off, for the console. Read by doc_id (index [creditNoteId]).
CREATE OR REPLACE VIEW v_tally_credit_note_lines AS
SELECT
  l."creditNoteId"   AS doc_id,
  l.id               AS line_id,
  l."lineNo"         AS line_no,
  l."itemId"         AS item_id,
  l."itemName"       AS item_name,
  l.uom              AS uom,
  l."orderItemId"    AS order_item_id,
  l.qty              AS qty,
  l.rate             AS rate,
  l."gstRate"        AS gst_rate,
  l."taxableAmount"  AS taxable_amount,
  l."cgstAmount"     AS cgst_amount,
  l."sgstAmount"     AS sgst_amount,
  l."igstAmount"     AS igst_amount,
  l."lineTotal"      AS line_total,
  l."godownId"       AS godown_id,
  l."goodQty"        AS good_qty,
  l."damagedQty"     AS damaged_qty,
  l."notReceivedQty" AS not_received_qty
FROM credit_note_lines l;

-- What a note took off each bill: issue, set-off and reversal rows (negative). The reader nets them per bill.
-- Read by doc_id (index [creditNoteId]).
CREATE OR REPLACE VIEW v_tally_credit_note_allocations AS
SELECT
  a."creditNoteId" AS doc_id,
  a.id             AS allocation_id,
  a."billId"       AS bill_id,
  a.ref            AS ref,
  a.amount         AS amount,
  a.source::text   AS source,
  a."createdAt"    AS created_at,
  b."orderId"      AS bill_order_id
FROM credit_note_allocations a
JOIN customer_bills b ON b.id = a."billId";

-- Cash paid back on a note: a Payment, Dr the customer Agst Ref the note, Cr office cash. Its parent is the note's
-- CREDIT_NOTE job. Scanned by company_id and at (shares index [companyId, issuedAt]).
CREATE OR REPLACE VIEW v_tally_refunds AS
SELECT
  n."companyId"                     AS company_id,
  n.id                              AS doc_id,
  n."cnNo"                          AS cn_no,
  n."customerId"                    AS customer_id,
  n."cashRefunded"                  AS cash_refunded,
  COALESCE(n."issuedAt", n."createdAt") AS at,
  (n."cashRefunded" > 0 AND n."cnNo" IS NOT NULL AND n.status::text IN ('ISSUED', 'REVERSED')) AS ready,
  (n.status::text = 'REVERSED')     AS cancelled,
  ''::text                          AS key
FROM credit_notes n;

-- Cash to the MD, with both ledgers as saved on the voucher. Scanned by company_id and at (index [companyId, createdAt]).
CREATE OR REPLACE VIEW v_tally_md_vouchers AS
SELECT
  v."companyId"    AS company_id,
  v.id             AS doc_id,
  v."voucherNo"    AS doc_no,
  v.amount         AS amount,
  v.note           AS note,
  v."debitLedger"  AS debit_ledger,
  v."creditLedger" AS credit_ledger,
  v."createdAt"    AS at,
  TRUE             AS ready,
  (v."reversedAt" IS NOT NULL) AS cancelled,
  ''::text         AS key,
  v."tallyMasterId" AS tally_master_id,
  v."tallyBroughtInBy" AS tally_brought_in_by
FROM md_cash_vouchers v;

-- Contra vouchers: DEPOSIT (office cash into to_bank_id), WITHDRAWAL (from_bank_id to office cash), BANK_TO_BANK.
-- Scanned by company_id and at
-- (index [companyId, createdAt]).
CREATE OR REPLACE VIEW v_tally_contra_vouchers AS
SELECT
  v."companyId"    AS company_id,
  v.id             AS doc_id,
  v."voucherNo"    AS doc_no,
  v.type::text     AS type,
  v."fromBankId"   AS from_bank_id,
  v."toBankId"     AS to_bank_id,
  v.amount         AS amount,
  v.reference      AS reference,
  v.note           AS note,
  v."createdAt"    AS at,
  TRUE             AS ready,
  (v."reversedAt" IS NOT NULL) AS cancelled,
  ''::text         AS key,
  v."tallyMasterId" AS tally_master_id,
  v."tallyBroughtInBy" AS tally_brought_in_by
FROM contra_vouchers v;

-- Petty cash vouchers that moved cash: PAID, or REVERSED after being paid. at is when paid, else when raised.
-- Scanned by company_id and at (index [companyId, paidAt]).
CREATE OR REPLACE VIEW v_tally_petty_vouchers AS
SELECT
  v."companyId"    AS company_id,
  v.id             AS doc_id,
  v."voucherNo"    AS doc_no,
  v."headId"       AS head_id,
  v."paidTo"       AS paid_to,
  v.amount         AS amount,
  v.status::text   AS status,
  COALESCE(v."paidAt", v."createdAt") AS at,
  (v.status::text IN ('PAID', 'REVERSED') AND v."paidAt" IS NOT NULL) AS ready,
  (v.status::text = 'REVERSED') AS cancelled,
  ''::text         AS key,
  v."tallyMasterId" AS tally_master_id,
  v."tallyBroughtInBy" AS tally_brought_in_by
FROM petty_vouchers v;

-- The bank list with Tally names. name can hold an account number: masked in logs and audit. Read whole per company.
CREATE OR REPLACE VIEW v_tally_banks AS
SELECT
  b."companyId"  AS company_id,
  b.id           AS bank_id,
  b.name         AS name,
  b."tallyName"  AS tally_name,
  b.active       AS active
FROM bank_accounts b;

-- Expense heads with Tally names: the debit ledger of a petty voucher. Read whole per company.
CREATE OR REPLACE VIEW v_tally_expense_heads AS
SELECT
  h."companyId"  AS company_id,
  h.id           AS head_id,
  h.name         AS name,
  h."tallyName"  AS tally_name,
  h."group"      AS "group",
  h.active       AS active
FROM expense_heads h;

GRANT SELECT ON v_tally_customers, v_tally_customer_balances, v_tally_receipts, v_tally_receipt_allocations, v_tally_receipt_tenders, v_tally_credit_notes, v_tally_credit_note_lines, v_tally_credit_note_allocations, v_tally_refunds, v_tally_md_vouchers, v_tally_contra_vouchers, v_tally_petty_vouchers, v_tally_banks, v_tally_expense_heads TO choice_customer_reader;

-- =============================================================================
-- compliance-einvoice-service: an invoice's bills. Same reader role.
-- =============================================================================

-- Every bill, open or settled, opening ones included (consumed by compliance-einvoice-service: the numbering guard counts the
-- invoice numbers already on bills, opening and bill-wise, so a series is never set at or below one; an IRN is not cancelled
-- once its invoice has a bill; the printed invoice's due date and on-account amount). Read by company and bill_ref (index
-- [companyId, ref text_pattern_ops], so a series prefix LIKE 'CW-%' uses it) or by order_id (index [orderId]).
-- bill_date and due_date are timestamp(3) holding UTC. ref_prefix, ref_fy and ref_serial split a yearly number such as
-- CW-05695/26-27 into CW, 26-27 and 5695 (null for any other shape); they are the exact expressions of the index
-- customer_bills_ref_serial_idx, so the numbering guard's MAX(ref_serial) for one series and year is one index probe.
-- Appended last: a view's columns never reorder.
CREATE OR REPLACE VIEW v_customer_bills AS
SELECT
  b.id           AS bill_id,
  b."companyId"  AS company_id,
  b."customerId" AS customer_id,
  b.ref          AS bill_ref,
  b."orderId"    AS order_id,
  b.opening      AS opening,
  b."billDate"   AS bill_date,
  b."dueDate"    AS due_date,
  b.amount       AS amount,
  b.pending      AS pending,
  substring(b.ref FROM '^([^-/]+)-[0-9]+/[^/]+$') AS ref_prefix,
  substring(b.ref FROM '^[^-/]+-[0-9]+/([^/]+)$') AS ref_fy,
  (substring(b.ref FROM '^[^-/]+-([0-9]{1,18})/[^/]+$'))::bigint AS ref_serial
FROM customer_bills b;

GRANT SELECT ON v_customer_bills TO choice_customer_reader;
