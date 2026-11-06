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

-- One row per tender on a receipt (consumed by order-sales-service: collections by mode).
-- created_at is the receipt's, timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_receipt_components AS
SELECT
  c.id           AS component_id,
  r."companyId"  AS company_id,
  c."receiptId"  AS receipt_id,
  c.mode::text   AS mode,
  c.amount       AS amount,
  r."createdAt"  AS created_at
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
-- notification-email-service: a statement's balance at the end of the month). at is timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_customer_ledger_moves AS
SELECT b."customerId" AS customer_id, b."billDate" AS at, b.amount AS amount
FROM customer_bills b
UNION ALL
SELECT r."customerId", r."createdAt", -a.amount
FROM bill_allocations a
JOIN receipts r ON r.id = a."receiptId";

-- Read-only role for sibling services (set a real password via your secrets manager)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'choice_customer_reader') THEN
    -- No password: it cannot sign in until `npm run db:reader-password` sets one from the secrets manager
    CREATE ROLE choice_customer_reader LOGIN PASSWORD NULL;
  END IF;
END
$$;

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
  r.last_receipt_at       AS last_receipt_at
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
) r ON TRUE;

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
  c.id          AS closing_id,
  c.date        AS date,
  c.variance    AS variance,
  c."companyId" AS company_id
FROM counter_closings c;

-- Activity feed (one shape across services: entry_key, company_id, at, action, actor_id, actor_role, order_id, detail,
-- cost_value, refs). A null company_id belongs to no book. refs is what the entry touched.
CREATE OR REPLACE VIEW v_activity_customer AS
SELECT
  'customer-audit:' || a.id AS entry_key,
  a."companyId"    AS company_id,
  a."createdAt"    AS at,
  a.action         AS action,
  a."actorId"      AS actor_id,
  a."actorRole"    AS actor_role,
  NULL::text       AS order_id,
  a.detail         AS detail,
  NULL::numeric    AS cost_value,
  jsonb_strip_nulls(jsonb_build_object('customerId', a."customerId", 'customerName', c.name, 'ownerId', a."ownerId")) || COALESCE(a.refs::jsonb, '{}'::jsonb) AS refs
FROM customer_audit_logs a
LEFT JOIN customers c ON c.id = a."customerId";

GRANT SELECT ON v_analytics_customers, v_analytics_open_bills, v_analytics_collection_owners, v_analytics_receipts, v_analytics_cash_custody, v_analytics_counter_closings, v_activity_customer TO choice_customer_reader;

-- The receipt series per company and financial year (consumed by compliance-einvoice-service: the document numbering
-- screen shows it, and refuses a next number at or below what was really issued).
CREATE OR REPLACE VIEW v_document_sequences AS
SELECT
  split_part(d.key, ':', 1) AS series_key,
  split_part(d.key, ':', 2) AS company_id,
  split_part(d.key, ':', 3) AS fy,
  d."lastValue" + 1         AS next_value,
  d."highestIssued"         AS highest_issued
FROM document_sequences d
WHERE split_part(d.key, ':', 1) = 'RCT';

GRANT SELECT ON v_document_sequences TO choice_customer_reader;
