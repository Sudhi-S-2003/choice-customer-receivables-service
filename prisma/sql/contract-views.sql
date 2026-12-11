-- =============================================================================
-- customer-receivables-service: cross-service READ CONTRACT (AGENT.md §3.5)
--
-- Other services may read choice_customer_db ONLY through the v_* views below,
-- connecting as the read-only role `choice_customer_reader`. Tables are private:
-- they can change freely as long as these views keep their columns and meaning.
--
-- Apply after `prisma migrate deploy` (idempotent), then write the business zone:
--   npm run db:views   (this file, then scripts/set-business-zone.js)
--
-- Dates and times (P9, choice-doc plans/DATES-AND-TIME.md): every instant column (*_at, at) is timestamptz; every business
-- date (*_date, date, as_of, *_on) is a DATE. "Today" and an instant's business date come from business_time_zone(), the
-- deployment's BUSINESS_TIME_ZONE, never from the session's zone and never from a zone written here.
-- =============================================================================

-- The business zone (P9, plans/DATES-AND-TIME.md section 12.2). A stub that refuses until scripts/set-business-zone.js replaces
-- it with one returning BUSINESS_TIME_ZONE; created only when missing, so applying this file again keeps the zone written. A
-- function and not a database setting: ALTER DATABASE ... SET of a custom setting needs a superuser, which the migration role
-- is not. The reader role is granted EXECUTE below, after it is created.
DO $$
BEGIN
  IF to_regprocedure('business_time_zone()') IS NULL THEN
    CREATE FUNCTION business_time_zone() RETURNS text LANGUAGE plpgsql STABLE AS $stub$
    BEGIN
      RAISE EXCEPTION 'The business time zone is not set in this database: run scripts/set-business-zone.js';
    END
    $stub$;
  END IF;
END
$$;

-- Credit snapshot per customer (consumed by order-sales-service credit gate).
-- Overdue = open bills due before today's business date in the business zone: "dueDate" is a DATE (release 0.1.0), compared as
-- a date, so a bill due today is not overdue. oldest_overdue_due_date is a DATE.
-- credit_cycle (jsonb, appended 22 Nov 2026) is null for "Days" (credit_days per bill), else one of MONTHLY { payDay },
-- HALF_MONTHLY { firstPayDay, secondPayDay }, WEEKLY { periodEndDay, payDay }, CUSTOM { periodDays, payAfterDays, startDate },
-- each with its "kind". active (appended after it) is false for a deactivated customer: no new orders (M3).
-- New columns are appended: CREATE OR REPLACE VIEW cannot reorder existing ones.
-- A book's credit customers are paged (notification's monthly statement) on the whole key of customers_companyId_id_credit_idx:
--   WHERE credit_limit > 0 AND (company_id, customer_id) > ($1, $2) AND company_id <= $1 ORDER BY company_id, customer_id LIMIT n
-- ($2 is '' for the first page). With company_id = $1 AND customer_id > $2 ORDER BY customer_id the primary key gives that order too, and is
-- walked through other books' customers.
CREATE OR REPLACE VIEW v_customer_credit_snapshot AS
SELECT
  c.id                    AS customer_id,
  c.code                  AS code,
  c.name                  AS name,
  c."customerType"::text  AS customer_type,
  c.gstin                 AS gstin,
  c."stateCode"           AS state_code,
  COALESCE(c."priceLevelCode", CASE c.channel WHEN 'RETAIL' THEN 'CASH_AND_CARRY' WHEN 'LULU' THEN 'LULU' ELSE 'INSTITUTIONAL' END) AS default_price_level,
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
  od.oldest_overdue_ref   AS oldest_overdue_ref,
  c."creditCycle"         AS credit_cycle,
  c.active                AS active,
  -- Appended (release 0.1.0 A7): the fewest days a batch must have left for this customer; 0 is no minimum
  c."minShelfLifeDays"    AS min_shelf_life_days,
  -- Appended (P6e): the customer's own price level, by inventory's id and code; both null when it is priced at its channel's.
  -- default_price_level is the code in effect on the customer's own channel: its own, else the channel's
  c."priceLevelId"        AS price_level_id,
  c."priceLevelCode"      AS price_level_code
FROM customers c
LEFT JOIN LATERAL (
  SELECT
    SUM(b.pending)    AS overdue_amount,
    MIN(b."dueDate")  AS oldest_overdue_due_date,
    (ARRAY_AGG(b.ref ORDER BY b."dueDate", b."billDate", b.ref))[1] AS oldest_overdue_ref
  FROM customer_bills b
  WHERE b."customerId" = c.id
    AND b.pending > 0
    AND b."dueDate" < (now() AT TIME ZONE business_time_zone())::date
) od ON TRUE;

-- One book's receivables at a glance (consumed by order-sales-service's desk overview, 0.2.0 Q4): what its customers owe, what is past
-- its due date and how many customers owe that. Read by book: SELECT receivables, overdue_amount, overdue_customers FROM
-- v_receivables_summary WHERE company_id = $1 (no row: a book with no customer). The book is pushed into both parts: receivables sums
-- customers."currentOutstanding" from customers_companyId_currentOutstanding_id_idx alone; the overdue figures read the book's open bills
-- due before today's business date from customer_bills_companyId_dueDate_id_open_idx (its condition pending > 0 written out), never
-- every customer's bills one customer at a time as v_customer_credit_snapshot would. Overdue as there: "dueDate" before today's date.
CREATE OR REPLACE VIEW v_receivables_summary AS
SELECT t.company_id, t.receivables, o.overdue_amount, o.overdue_customers
  FROM (SELECT c."companyId" AS company_id, COALESCE(SUM(c."currentOutstanding"), 0) AS receivables FROM customers c GROUP BY c."companyId") t
 CROSS JOIN LATERAL (
   SELECT COALESCE(SUM(b.pending), 0) AS overdue_amount, COUNT(DISTINCT b."customerId") AS overdue_customers
     FROM customer_bills b
    WHERE b."companyId" = t.company_id
      AND b.pending > 0
      AND b."dueDate" < (now() AT TIME ZONE business_time_zone())::date
 ) o;

-- Delivery contact per customer (consumed by logistics-dispatch-service run-sheet and e-way bill distance,
-- and by document-scan-service customer matching). New columns are appended. active (P6 M3) is false for a deactivated customer:
-- scan leaves it out of its candidates and notification out of notices and the "customers without e-mail" list. Notification's
-- list of customers without e-mail is served by customers_companyId_id_no_email_idx (the init's hand-kept part), whose conditions
-- its query repeats; its fan-out pages by customer type by customers_companyId_customerType_id_active_idx. customer_type_key
-- (appended, P6) is customer_type as the raw enum: compare that column, not its text (a cast of each row, which no index can serve).
-- A page picks its ids first, one index read per type (every type when none is named), and then reads those customers by key. Each
-- read is bounded and ordered by the whole index key: (company_id, customer_type_key, customer_id) > ($1, t.type, $3) AND (company_id,
-- customer_type_key) <= ($1, t.type) ORDER BY company_id, customer_type_key, customer_id. With equalities and ORDER BY customer_id the
-- primary key gives that order too, and is walked through other companies' customers. The list without e-mail likewise: company_id >= $1
-- AND company_id <= $1 ORDER BY company_id, customer_id.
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
  COALESCE(c."priceLevelCode", CASE c.channel WHEN 'RETAIL' THEN 'CASH_AND_CARRY' WHEN 'LULU' THEN 'LULU' ELSE 'INSTITUTIONAL' END) AS default_price_level,
  c."customerType"::text AS customer_type,
  c."sisterCompany" AS sister_company,
  c.active          AS active,
  c."customerType"  AS customer_type_key
FROM customers c;

-- Open bills per customer (consumed by notification-email-service balance and overdue notices).
-- bill_date is a DATE, the bill's business date (the invoice's, or the opening file's); due_date is a DATE, the business date the
-- bill falls due (release 0.1.0).
-- A book's overdue bills are paged (notification's overdue sweep), oldest due first, on the whole key of
-- customer_bills_companyId_dueDate_id_open_idx; the cursor is the last row's (due_date, bill_id), ('-infinity', '') for the first page:
--   WHERE (company_id, due_date, bill_id) > ($1, $3::date, $4) AND (company_id, due_date) < ($1, $2::date)
--   ORDER BY company_id, due_date, bill_id LIMIT n
-- order_id (appended 8 Dec 2026, 0.2.0 step 4-5a): the sale's order, null for an opening bill. notification's credit warning finds a
-- sale's bill by it, as bill_ref may still be pending from Tally: WHERE customer_id = $1 AND order_id = $2::uuid, on
-- customer_bills_orderId_key.
CREATE OR REPLACE VIEW v_customer_open_bills AS
SELECT
  b.id            AS bill_id,
  b."companyId"   AS company_id,
  b."customerId"  AS customer_id,
  b.ref           AS bill_ref,
  b."billDate"    AS bill_date,
  b."dueDate"     AS due_date,
  b.pending       AS pending,
  b."orderId"     AS order_id
FROM customer_bills b
WHERE b.pending > 0;

-- The final price of an item for a customer (consumed by order-sales-service pricing, document-scan-service and inventory). It
-- overrides the price level. last_date, effective_from and effective_to are DATEs; updated_at and calculated_at are timestamptz.
-- Appended (P6e): kind (kind_key is the raw enum: filter on that one) is FIXED, typed by a person; PERCENT, a percentage on a base
-- level; RULE, from a wider rule of the customer (rule_id, v_customer_price_rules). unit_price is the final price (null: a percentage
-- whose base has no price), with up to 4 decimals; base_price what it was worked out from: a reader that has the base price in force
-- compares, as the shared customer-price.util.ts does, and never uses a price that is behind. A row holds from effective_from to
-- effective_to (null: until it is changed), both included. customer_level is the level the saved prices stand at (the customer's own,
-- else its channel's) and customer_active whether it is active. Read by company_id, customer_id and item_id, the unique key.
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
  p."updatedAt"    AS updated_at,
  p.kind::text       AS kind,
  p.kind             AS kind_key,
  p."baseLevelCode"  AS base_level_code,
  p.percent          AS percent,
  p."basePrice"      AS base_price,
  p."ruleId"         AS rule_id,
  p."effectiveFrom"  AS effective_from,
  p."effectiveTo"    AS effective_to,
  p."calculatedAt"   AS calculated_at,
  COALESCE(c."priceLevelCode", CASE c.channel WHEN 'RETAIL' THEN 'CASH_AND_CARRY' WHEN 'LULU' THEN 'LULU' ELSE 'INSTITUTIONAL' END) AS customer_level,
  c.active           AS customer_active
FROM customer_prices p
JOIN customers c ON c.id = p."customerId";

-- A customer's wider price rules that are active (P6e, consumed by order-sales-service and document-scan-service): a percentage on a
-- base level (a code of v_price_levels, or CUSTOMER_LEVEL) for ALL, a CATEGORY or a BRAND. scope_id is an id of v_item_taxa, which may
-- have been merged since: a rule on a merged one is its survivor's. At most 200 a customer: read WHERE company_id = $1 AND
-- customer_id = $2 (customer_price_rules_companyId_active_customerId_idx).
CREATE OR REPLACE VIEW v_customer_price_rules AS
SELECT
  r.id               AS rule_id,
  r."companyId"      AS company_id,
  r."customerId"     AS customer_id,
  r.scope::text      AS scope,
  r."scopeId"        AS scope_id,
  r."baseLevelCode"  AS base_level_code,
  r.percent          AS percent,
  r."effectiveFrom"  AS effective_from,
  r."effectiveTo"    AS effective_to,
  COALESCE(c."priceLevelCode", CASE c.channel WHEN 'RETAIL' THEN 'CASH_AND_CARRY' WHEN 'LULU' THEN 'LULU' ELSE 'INSTITUTIONAL' END) AS customer_level,
  c.active           AS customer_active
FROM customer_price_rules r
JOIN customers c ON c.id = r."customerId"
WHERE r.active;

-- The refreshes of customers' prices that are at work or stopped (P6e, consumed by order-sales-service: a price that is behind its
-- base says UPDATING, or STOPPED when the refresh that covers it is). kind is CUSTOMER, ITEM or LEVEL (kind_key the raw enum), key what
-- it covers. Read WHERE company_id = $1 AND kind_key = $2 AND key = ANY($3), price_refreshes_open_key.
CREATE OR REPLACE VIEW v_price_refreshes AS
SELECT
  f."companyId" AS company_id,
  f.kind::text  AS kind,
  f.key         AS key,
  f.state::text AS state,
  f.done        AS done,
  f.total       AS total,
  f."startedAt" AS started_at,
  f.kind        AS kind_key
FROM price_refreshes f
WHERE f.state <> 'DONE';

-- What prices by a level (P6e, consumed by inventory before a level is deactivated): active customers at it, percentages and rules
-- on it that have not ended. Counted to a limit: WHERE company_id = $1 AND level_code = $2 AND kind = $3 LIMIT n, each kind an index
-- (customers_companyId_priceLevelCode_active_idx, customer_prices_percent_level_idx, customer_price_rules_companyId_baseLevelCode_active_custome_idx).
CREATE OR REPLACE VIEW v_price_level_uses AS
SELECT c."companyId" AS company_id, c."priceLevelCode" AS level_code, 'CUSTOMER'::text AS kind
FROM customers c WHERE c.active AND c."priceLevelCode" IS NOT NULL
UNION ALL
SELECT p."companyId", p."baseLevelCode", 'PRICE'::text
FROM customer_prices p WHERE p.kind = 'PERCENT' AND (p."effectiveTo" IS NULL OR p."effectiveTo" >= (now() AT TIME ZONE business_time_zone())::date)
UNION ALL
SELECT r."companyId", r."baseLevelCode", 'RULE'::text
FROM customer_price_rules r WHERE r.active AND (r."effectiveTo" IS NULL OR r."effectiveTo" >= (now() AT TIME ZONE business_time_zone())::date);

-- History of customer prices. new_price null = removed, old_price null = there was none.
-- effective_from is a DATE. changed_at is timestamptz. One item's changes are paged newest first (inventory's rate-change log) on the
-- whole key of customer_price_changes_companyId_itemId_changedAt_id_idx:
--   WHERE company_id = $1 AND item_id = $2 AND (changed_at, id) < ($4, $5) ORDER BY changed_at DESC, id DESC LIMIT n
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
-- GET /inventory/opening/status). A company with nothing imported still has its rows. go_live_at is timestamptz.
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

-- Posted opening files, for the same status. created_at is timestamptz.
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

-- Receipts (consumed by order-sales-service for the billing desk overview, and the receipts of one order).
-- created_at is timestamptz. A book's receipts of some time are read by company_id and created_at, one order's by order_id (with
-- context when only its delivery or counter receipt is wanted). Never by customer_id alone: no index starts with it.
-- status and reversed_at (appended, 0.2.0 piece 13a follow-up): ACTIVE, or REVERSED with when (a collection receipt's undo; the
-- number kept). A row per receipt, both kept: a total or a count leaves out REVERSED in its query (status <> 'REVERSED', a filter on
-- the rows the (company_id, created_at) range reads), as order-sales' desk overview and analytics' collections do.
CREATE OR REPLACE VIEW v_receipts AS
SELECT
  r.id           AS receipt_id,
  r."companyId"  AS company_id,
  r."receiptNo"  AS receipt_no,
  r."customerId" AS customer_id,
  r."orderId"    AS order_id,
  r.context      AS context,
  r.total        AS total,
  r."createdAt"  AS created_at,
  r.status       AS status,
  r."reversedAt" AS reversed_at
FROM receipts r;

-- One row per tender on a receipt (consumed by order-sales-service: collections by mode; compliance-einvoice-service: the
-- printed invoice's payment breakdown). created_at is the receipt's, timestamptz. reference is the UPI, bank or
-- cheque reference as billing typed it, which the printed invoice shows as the demo does. status (appended, 0.2.0 piece 13a
-- follow-up) is the receipt's: a total by mode leaves out REVERSED in its query, as v_receipts says.
CREATE OR REPLACE VIEW v_receipt_components AS
SELECT
  c.id           AS component_id,
  r."companyId"  AS company_id,
  c."receiptId"  AS receipt_id,
  c.mode::text   AS mode,
  c.amount       AS amount,
  r."createdAt"  AS created_at,
  c.reference    AS reference,
  r.status       AS status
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
-- notification-email-service: a statement's balance at the end of the month, and its lines). at is timestamptz.
-- ref is the bill, receipt or credit note number; kind is the demo ledger's row kind (OPENING_BILL, INVOICE, RECEIPT,
-- CREDIT_NOTE, CASH_REFUND), CREDIT_NOTE_REVERSAL or RECEIPT_REVERSAL (0.2.0 piece 13a: a reversed receipt's bills back, at
-- its reversal). Both are appended last: a view's columns never reorder.
-- Read by customer_id only: a balance before a moment sums that customer's bills, receipts and notes. The receipts are found through
-- the customer's book, as their index starts with the company (the paging audit: without it every receipt of every book was read).
CREATE OR REPLACE VIEW v_customer_ledger_moves AS
SELECT b."customerId" AS customer_id, COALESCE(b."billedAt", b."billDate"::timestamp AT TIME ZONE business_time_zone()) AS at, b.amount AS amount,
       b.ref AS ref, CASE WHEN b.opening THEN 'OPENING_BILL' ELSE 'INVOICE' END AS kind
FROM customer_bills b
UNION ALL
SELECT r."customerId", r."createdAt", -a.amount, r."receiptNo", 'RECEIPT'
FROM bill_allocations a
JOIN receipts r ON r.id = a."receiptId"
JOIN customers c ON c.id = r."customerId" AND c."companyId" = r."companyId"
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
-- A reversal is the opposite of both (the condition as the customer's index of them says it)
UNION ALL
SELECT n."customerId", n."reversedAt", n.total - n."cashRefunded", n."cnNo", 'CREDIT_NOTE_REVERSAL'
FROM credit_notes n
WHERE (n."reversedAt" IS NOT NULL) IS TRUE
-- A reversed receipt (0.2.0 piece 13a) puts back what it took off each bill, at its reversal (the condition as the customer's index
-- of them, receipts_customerId_reversedAt_idx, says it)
UNION ALL
SELECT r."customerId", r."reversedAt", a.amount, r."receiptNo", 'RECEIPT_REVERSAL'
FROM receipts r
JOIN bill_allocations a ON a."receiptId" = r.id
WHERE (r."reversedAt" IS NOT NULL) IS TRUE;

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
-- Set only when they are not already in place: ALTER ROLE needs the ADMIN option on the role, which the owner gets
-- when it creates the role and CloudNativePG's role reconcile later revokes (operations/TROUBLESHOOTING.md, "permission
-- denied to alter role"). Once set they stay, so a later release needs no right to alter the role.
DO $$
BEGIN
  IF (SELECT rolconfig FROM pg_roles WHERE rolname = 'choice_customer_reader')
       @> ARRAY['statement_timeout=2s', 'idle_in_transaction_session_timeout=60s'] THEN
    RETURN;
  END IF;
  IF NOT pg_has_role(current_user, 'choice_customer_reader', 'MEMBER WITH ADMIN OPTION') THEN
    RAISE EXCEPTION 'choice_customer_reader needs its limits set, and % holds no ADMIN option on it', current_user
      USING HINT = format('As the superuser: GRANT choice_customer_reader TO %I WITH ADMIN OPTION, INHERIT FALSE, SET FALSE; then sync again.', current_user);
  END IF;
  ALTER ROLE choice_customer_reader SET statement_timeout = '2s';
  ALTER ROLE choice_customer_reader SET idle_in_transaction_session_timeout = '60s';
END
$$;

GRANT CONNECT ON DATABASE choice_customer_db TO choice_customer_reader;
GRANT USAGE ON SCHEMA public TO choice_customer_reader;
-- The views call business_time_zone() as the reader: functions are checked for the caller, not the view's owner
GRANT EXECUTE ON FUNCTION business_time_zone() TO choice_customer_reader;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM choice_customer_reader;
GRANT SELECT ON v_customer_ledger_moves, v_customer_credit_snapshot, v_receivables_summary, v_customer_contact, v_customer_open_bills, v_customer_prices, v_customer_price_rules, v_price_refreshes, v_price_level_uses, v_customer_price_changes, v_opening_status, v_opening_imports, v_cash_bank_opening, v_receipts, v_receipt_components, v_counter_closings TO choice_customer_reader;

-- =============================================================================
-- analytics-reporting-service: dashboard, reports and activity. Same reader role.
-- Bills are aged by whole days from the due date (a DATE) to today's business date in the business zone, as the demo's ageBills: due today
-- is 0 days (not overdue), due yesterday is 1.
-- =============================================================================

-- One row per customer with its open bills aged two ways: the demo's buckets and 0-30, 31-60, 61-90, 90+.
-- credit_cycle (jsonb, appended 22 Nov 2026) as in v_customer_credit_snapshot: null for "Days". channel_key (appended 24 Nov 2026) is
-- channel as the raw enum: filter on that one (channel_key = ANY($2)), not on its text.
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
  COALESCE(cr.on_account, 0) AS on_account,
  c."creditCycle"         AS credit_cycle,
  c.channel               AS channel_key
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
      (now() AT TIME ZONE business_time_zone())::date - b."dueDate" AS days
    FROM customer_bills b
    WHERE b."customerId" = c.id AND b.pending > 0
  ) x
) a ON TRUE
-- The last receipt that stands: a reversed one (0.2.0 piece 13a) was no payment. Newest first on the customer's
-- (companyId, customerId, createdAt DESC, id DESC); the status is a filter on the few rows it reads
LEFT JOIN LATERAL (
  SELECT MAX(rc."createdAt") AS last_receipt_at
  FROM receipts rc
  WHERE rc."companyId" = c."companyId" AND rc."customerId" = c.id AND rc.status <> 'REVERSED'
) r ON TRUE
LEFT JOIN LATERAL (
  SELECT SUM(n."onAccount") AS on_account
  FROM credit_notes n
  WHERE n."companyId" = c."companyId" AND n."customerId" = c.id AND n.status = 'ISSUED' AND n."onAccount" > 0
) cr ON TRUE;

-- Open bills with their age in days, for book-wide ageing. Not the view above: this one is per bill and cheap to total.
CREATE OR REPLACE VIEW v_analytics_open_bills AS
SELECT
  b.id           AS bill_id,
  b."companyId"  AS company_id,
  b."customerId" AS customer_id,
  b.pending      AS pending,
  GREATEST((now() AT TIME ZONE business_time_zone())::date - b."dueDate", 0) AS overdue_days
FROM customer_bills b
WHERE b.pending > 0;

-- Collection owners, so a report's totals by owner can list an owner with nothing due. staff_user_id (appended 22 Nov 2026) is
-- the staff login linked to the owner (PUT /owners/:id/staff), null when none is linked: the payment-day note goes to it.
CREATE OR REPLACE VIEW v_analytics_collection_owners AS
SELECT
  o.id          AS owner_id,
  o."companyId" AS company_id,
  o.name        AS name,
  o.title       AS title,
  o."staffUserId" AS staff_user_id
FROM collection_owners o;

-- One row per receipt with its tenders pivoted, for the collections register. created_at is timestamptz. A reversed receipt
-- (status REVERSED) stays a row; analytics shows it with its status and leaves it out of every total and count.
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
  r."createdAt"        AS created_at,
  -- Appended (0.2.0 piece 13a): ACTIVE, or REVERSED with when (the receipt's undo); the register shows both, a total leaves out REVERSED
  r.status             AS status,
  r."reversedAt"       AS reversed_at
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
-- received from the driver and has not handed to billing, per person and trip. A receipt reversed while its cash was held is
-- custody REVERSED (0.2.0 piece 13a: the collector gives it back), so the custody test already leaves it out; a reversal that
-- waits for Tally keeps it HELD, as the cash is still held.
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
  h."collectorId"::text,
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
-- A collection receipt reversed (0.2.0 piece 13a) while its day was open is custody REVERSED, its cash out of the drawer, so the
-- custody test leaves it out; one reversed after its day closed keeps its custody and stays here, as the closing counted it, and its
-- cash comes back out of office cash against that closing. Each is taken out once. A counter receipt is never reversed.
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
-- balance is a window over the whole book: every read of this view reads every line of the company, whatever its dates. Read
-- v_analytics_office_cash_lines and v_analytics_office_cash_balance instead.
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
-- paid and then reversed, keeping its number; AWAITING_APPROVAL and REJECTED moved no cash. status_key (appended 24 Nov 2026) is status as
-- the raw enum: filter on that one, not on its text. The vouchers waiting are WHERE company_id = $1 AND status_key = 'AWAITING_APPROVAL'
-- (index [companyId, status, createdAt, id]).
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
  (v."createdAt" AT TIME ZONE business_time_zone())::date AS created_on,
  v."decidedBy"      AS decided_by,
  v."decidedAt"      AS decided_at,
  v."decisionNote"   AS decision_note,
  v."paidAt"         AS paid_at,
  v."reversedBy"     AS reversed_by,
  v."reversedAt"     AS reversed_at,
  v."reversalReason" AS reversal_reason,
  h."tallyName"      AS head_tally_name,
  v.status           AS status_key
FROM petty_vouchers v
JOIN expense_heads h ON h.id = v."headId";

-- What each company's office holds now: one row a company, the stored balance, which is the sum of all its lines.
CREATE OR REPLACE VIEW v_analytics_office_cash_balance AS
SELECT
  b."companyId"  AS company_id,
  b.balance      AS balance
FROM office_cash_books b;

-- The same lines as v_analytics_office_cash_entries without the running balance, so that a period reads its own lines and not the whole book
-- (added 24 Nov 2026). kind_key is kind as the raw enum. Read by company_id and date (the period's figures) or by company_id and (at, seq) (posting
-- order). A line's balance counts back from v_analytics_office_cash_balance: what the office holds now, less what was posted after it. So a
-- report with balances reads the lines posted since its period began (at >= the start of that day: no line is posted before its own date),
-- and a year from now the current month reads no more than it does today.
CREATE OR REPLACE VIEW v_analytics_office_cash_lines AS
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
  e.narration         AS narration,
  e."actorId"         AS actor_id,
  e."closingId"       AS closing_id,
  e."voucherId"       AS voucher_id,
  e."creditNoteId"    AS credit_note_id,
  e."reversesEntryId" AS reverses_entry_id,
  e.kind              AS kind_key
FROM office_cash_entries e;

GRANT SELECT ON v_analytics_office_cash_entries, v_analytics_petty_vouchers, v_analytics_office_cash_balance, v_analytics_office_cash_lines TO choice_customer_reader;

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
-- Credit notes. No cost in any of these. issued_at and created_at are timestamptz; issued_on, reversed_on and
-- created_on are their business dates in the business zone. A rejected note has no number and credits nothing; a reversed one keeps its number.
-- =============================================================================

-- One row per note, for any service that only needs to know what a note is. status_key (appended 24 Nov 2026) is status as the raw enum:
-- compare that one, not its text (a cast of each row, which no index can serve). A book's waiting notes are WHERE company_id = $1 AND
-- status_key = 'AWAITING_APPROVAL'; its credit on account WHERE company_id = $1 AND status_key = 'ISSUED' AND on_account > 0. Both read those
-- notes alone; one statement over every ISSUED note reads the book.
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
  n."reversedAt"     AS reversed_at,
  n.status           AS status_key
FROM credit_notes n;

-- One row per note with its tax split and how it settled: the CREDIT_NOTES report, the dashboard's returns, and the negative
-- rows of the sales register. goods_stage is NONE, NOT_YET, WITH_GODOWN, BACK, NOT_RECEIVED or REVERSED.
-- Watermark order (S3 7.6): analytics' sale_line_facts sweep reads issued notes 100 at a time by (issued_at, credit_note_id), with
--   WHERE (issued_at, credit_note_id) > ($1, $2) AND issued_at IS NOT NULL ORDER BY issued_at, credit_note_id LIMIT 100
-- which is a range of credit_notes_issuedAt_id_issued_idx (init, hand-kept). Keep "AND issued_at IS NOT NULL": the index is partial
-- on it, and PostgreSQL does not infer it from the row comparison, so without it the read is a sequential scan.
-- Reversed notes the same way: WHERE reversed_at IS NOT NULL AND (reversed_at, credit_note_id) > ($1, $2) ORDER BY reversed_at,
-- credit_note_id LIMIT 100, a range of credit_notes_reversedAt_id_reversed_idx.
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
  (n."createdAt" AT TIME ZONE business_time_zone())::date AS created_on,
  n."decidedBy"        AS decided_by,
  n."decidedAt"        AS decided_at,
  n."issuedAt"         AS issued_at,
  (n."issuedAt" AT TIME ZONE business_time_zone())::date AS issued_on,
  n."reversedBy"       AS reversed_by,
  n."reversedAt"       AS reversed_at,
  (n."reversedAt" AT TIME ZONE business_time_zone())::date AS reversed_on,
  n."reversalReason"   AS reversal_reason,
  -- Appended (0.2.0 D2-52): false for a note without reference: no GST, so it nets no tax and no HSN
  (n.kind <> 'ON_ACCOUNT') AS with_reference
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
  (n."issuedAt" AT TIME ZONE business_time_zone())::date AS issued_on,
  n."reversedAt"      AS reversed_at,
  c.name              AS customer_name,
  c.channel::text     AS customer_channel
FROM credit_note_lines l
JOIN credit_notes n ON n.id = l."creditNoteId"
JOIN customers c ON c.id = n."customerId";

GRANT SELECT ON v_credit_notes, v_analytics_credit_notes, v_analytics_credit_note_lines TO choice_customer_reader;

-- =============================================================================
-- tally-sync-service: customer ledgers, receipts, credit notes, refunds and office cash vouchers
-- (docs/architecture/tally-sync-contracts.md, section 3). Same reader role. at and every *_at column are timestamptz.
-- A scanned view says when a row is ready, what can still change on it (key, '' for nothing) and whether it
-- was reversed (cancelled). Bank names can hold an account number: the reader masks them in logs. No cost.
-- tally_master_id (appended last, Stage 3: tally-bring-in-contract.md) is set on a document entered only in Tally and brought
-- in: the scan links its job to that Tally voucher as already SYNCED and never queues it back. Null on every other row.
-- tally_brought_in_by (appended after it, 10 Nov 2026) is the person who brought it in, shown on the linked job's history.
-- =============================================================================

-- Customer ledgers. key is the group Tally must hold (the pending group of an owner change, else the group Tally holds, so it
-- stays the same once the move reached Tally and the pending group was cleared), then '|' the credit days and '|' the credit
-- cycle as jsonb text ('' for "Days"), so a credit terms change queues the ledger ALTER (release 0.1.0, S2). credit_cycle
-- (jsonb, appended 22 Nov 2026) is null for "Days": a cycle customer's ledger carries no default credit period. Scanned by
-- company_id and (at, customer_id) (index [companyId, createdAt, id]).
-- A book's customers are paged (tally-sync's masters, and v_tally_customer_balances the same way) on the whole key of
-- customers_companyId_id_idx, $2 '' for the first page:
--   WHERE (company_id, customer_id) > ($1, $2) AND company_id <= $1 ORDER BY company_id, customer_id LIMIT n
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
  COALESCE(c."priceLevelCode", CASE c.channel WHEN 'RETAIL' THEN 'CASH_AND_CARRY' WHEN 'LULU' THEN 'LULU' ELSE 'INSTITUTIONAL' END) AS default_price_level,
  c."sisterCompany"              AS sister_company,
  c.gstin                        AS gstin,
  c."stateCode"                  AS state_code,
  c.pincode                      AS pincode,
  c.address                      AS address,
  c."creditDays"                 AS credit_days,
  c."createdAt"                  AS at,
  COALESCE(c."tallyGroupPending", c."tallyGroup", '')
    || '|' || c."creditDays"::text
    || '|' || COALESCE(c."creditCycle"::text, '') AS key,
  TRUE                           AS ready,
  c."creditCycle"                AS credit_cycle,
  -- Appended (P6e): the customer's own price level's code, null when it is priced at its channel's. default_price_level is the one in effect
  c."priceLevelCode"             AS price_level_code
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
-- bills cannot be named yet. Scanned by company_id and (at, doc_id) (index [companyId, createdAt, id]).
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
  r."tallyBroughtInBy" AS tally_brought_in_by,
  -- When the owner last created, made ready, edited or cancelled it (0.2.0 piece 12, set by the table's trigger): tally-sync's scan reads on it
  r."tallyChangedAt" AS changed_at,
  -- The core columns of every Tally voucher view (0.2.0 piece 13, appended last, choice-doc plans/0.2.0/TALLY-NUMBERS-AND-IDS.md section 5).
  -- erp_ref is the ERP reference choice-erp:<company>:<KIND>:<id> (D2-38), Tally's REMOTEID from step 3 (tally-sync still sends the
  -- bare document id until then), voucher_kind the tally-sync job kind, version one more on each change Tally must hear (the trigger),
  -- invoiced_at the issued state, tally_number the number Tally holds (minted at save on an ERP series, else empty until
  -- voucher.numbered brings Tally's, 0.2.0 step 4-3). cancelled (0.2.0 piece 13a): the receipt was reversed, or its Cancel is requested and waits for Tally (D2-49 amended)
  'choice-erp:' || r."companyId" || ':RECEIPT:' || r.id::text AS erp_ref,
  'RECEIPT'::text    AS voucher_kind,
  r."tallyVersion"   AS version,
  r."invoicedAt"     AS invoiced_at,
  r."receiptNo"      AS tally_number,
  (r.status = 'REVERSED' OR r."tallyRequest" IS NOT DISTINCT FROM 'CANCEL') AS cancelled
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
  p."chequeDate" AS cheque_date -- a DATE: the date written on the cheque
FROM payment_components p;

-- Credit note header. kind ON_ACCOUNT is a note without reference (0.2.0 D2-52): no lines, no GST, posted as a financial note.
-- series_no is the number inside cn_no (CTL/CN-281/26-27 gives 281), fy its suffix. key: the godown's
-- sign-off (inspectedAt, copied from inventory's return_inspected event), what is left on account, and the number of
-- allocation rows, so sign-off and every set-off queue an alteration. 0.2.0 piece 13a: a set-off asked for while the note is in Tally or
-- waiting (tallyRequest ALTER) shows as done here before the ERP applies it (Tally first, D2-49 amended): on_account is less its
-- requested rows and the key counts them, as v_tally_credit_note_allocations lists them; cancelled is also true while a Cancel (its
-- reverse) is requested. Scanned by company_id and (at, doc_id) (index [companyId, issuedAt,
-- id], read backwards). series_no (null for a number of more than nine digits) and fy are the exact expressions of credit_notes_series_idx:
-- the numbers of one series and year between two are WHERE company_id = $1 AND fy = $2 AND series_no BETWEEN $3 AND $4 ORDER BY series_no.
CREATE OR REPLACE VIEW v_tally_credit_notes AS
SELECT
  n."companyId"        AS company_id,
  n.id                 AS doc_id,
  n."cnNo"             AS doc_no,
  substring(n."cnNo" from '-H?([0-9]{1,9})(?:/|$)')::int AS series_no,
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
  (n."onAccount" - COALESCE((SELECT SUM(q.amount) FROM credit_note_requested_allocations q WHERE q."creditNoteId" = n.id), 0))::numeric(12,2) AS on_account,
  n."refundCash"       AS refund_cash,
  n."cashRefunded"     AS cash_refunded,
  n."hasGoods"         AS has_goods,
  n."inspectionId"     AS inspection_id,
  n."inspectedAt"      AS inspected_at,
  n."issuedAt"         AS at,
  (n.status::text IN ('ISSUED', 'REVERSED') AND n."issuedAt" IS NOT NULL) AS ready,
  (n.status::text = 'REVERSED' OR n."tallyRequest" IS NOT DISTINCT FROM 'CANCEL') AS cancelled,
  CASE WHEN n."inspectedAt" IS NOT NULL THEN 'INSPECTED' ELSE '' END
    || '|' || (n."onAccount" - COALESCE((SELECT SUM(q.amount) FROM credit_note_requested_allocations q WHERE q."creditNoteId" = n.id), 0))::text
    || '|' || ((SELECT COUNT(*) FROM credit_note_allocations a WHERE a."creditNoteId" = n.id)
             + (SELECT COUNT(*) FROM credit_note_requested_allocations q WHERE q."creditNoteId" = n.id))::text AS key,
  n."tallyMasterId"    AS tally_master_id,
  n."tallyBroughtInBy" AS tally_brought_in_by,
  -- When the owner last created, made ready, edited or cancelled it (0.2.0 piece 12, set by the table's trigger): tally-sync's scan reads on it
  n."tallyChangedAt" AS changed_at,
  -- The core columns (0.2.0 piece 13, as on v_tally_receipts). invoiced_at is issuedAt, set with ISSUED (and the number on an ERP series, 0.2.0 step 4-3) in one update:
  -- ready reads it, never the number
  'choice-erp:' || n."companyId" || ':CREDIT_NOTE:' || n.id::text AS erp_ref,
  'CREDIT_NOTE'::text  AS voucher_kind,
  n."tallyVersion"     AS version,
  n."issuedAt"         AS invoiced_at,
  n."cnNo"             AS tally_number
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
-- 0.2.0 piece 13a: with them, the rows of a set-off asked for while the note is in Tally or waiting (source SET_OFF, requested true,
-- appended last), which the ERP applies only on Tally's confirmed Alter: tally-sync's Alter carries them. requested is false on every
-- applied row. Read by doc_id (index [creditNoteId]; the requested rows by credit_note_requested_allocations_creditNoteId_billId_key).
CREATE OR REPLACE VIEW v_tally_credit_note_allocations AS
SELECT
  a."creditNoteId" AS doc_id,
  a.id             AS allocation_id,
  a."billId"       AS bill_id,
  a.ref            AS ref,
  a.amount         AS amount,
  a.source::text   AS source,
  a."createdAt"    AS created_at,
  b."orderId"      AS bill_order_id,
  FALSE            AS requested
FROM credit_note_allocations a
JOIN customer_bills b ON b.id = a."billId"
UNION ALL
SELECT
  q."creditNoteId",
  q.id,
  q."billId",
  q.ref,
  q.amount,
  'SET_OFF'::text,
  q."createdAt",
  b."orderId",
  TRUE
FROM credit_note_requested_allocations q
JOIN customer_bills b ON b.id = q."billId";

-- Cash paid back on a note: a Payment, Dr the customer Agst Ref the note, Cr office cash. Its parent is the note's
-- CREDIT_NOTE job. Scanned by company_id and (at, doc_id) (index credit_notes_companyId_tally_at_idx, the expression below).
CREATE OR REPLACE VIEW v_tally_refunds AS
SELECT
  n."companyId"                     AS company_id,
  n.id                              AS doc_id,
  n."cnNo"                          AS cn_no,
  n."customerId"                    AS customer_id,
  n."cashRefunded"                  AS cash_refunded,
  COALESCE(n."issuedAt", n."createdAt") AS at,
  (n."cashRefunded" > 0 AND n."issuedAt" IS NOT NULL AND n.status::text IN ('ISSUED', 'REVERSED')) AS ready,
  (n.status::text = 'REVERSED')     AS cancelled,
  ''::text                          AS key,
  -- When the owner last created, made ready, edited or cancelled it (0.2.0 piece 12, set by the table's trigger): tally-sync's scan reads on it
  n."tallyChangedAt" AS changed_at,
  -- The core columns (0.2.0 piece 13, as on v_tally_receipts). The refund is its own voucher (CN_REFUND) of the note's row, so the
  -- note's version. tally_number is the number Tally gave the refund Payment (refundTallyNo, from voucher.numbered CN_REFUND, 0.2.0 step 4-3);
  -- null until then (the note's number is in its narration)
  'choice-erp:' || n."companyId" || ':CN_REFUND:' || n.id::text AS erp_ref,
  'CN_REFUND'::text                 AS voucher_kind,
  n."tallyVersion"                  AS version,
  n."issuedAt"                      AS invoiced_at,
  n."refundTallyNo"                 AS tally_number
FROM credit_notes n;

-- Cash to the MD, with both ledgers as saved on the voucher. Scanned by company_id and (at, doc_id) (index [companyId, createdAt, id]).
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
  (v."reversedAt" IS NOT NULL OR v."tallyRequest" IS NOT DISTINCT FROM 'CANCEL') AS cancelled, -- 0.2.0 piece 13a: or its Cancel (reverse) is requested
  ''::text         AS key,
  v."tallyMasterId" AS tally_master_id,
  v."tallyBroughtInBy" AS tally_brought_in_by,
  -- When the owner last created, made ready, edited or cancelled it (0.2.0 piece 12, set by the table's trigger): tally-sync's scan reads on it
  v."tallyChangedAt" AS changed_at,
  -- The core columns (0.2.0 piece 13, as on v_tally_receipts). tally_number is the voucher's number: minted at save on an ERP series, else
  -- empty until voucher.numbered brings Tally's (0.2.0 step 4-3)
  'choice-erp:' || v."companyId" || ':CASH_TO_MD:' || v.id::text AS erp_ref,
  'CASH_TO_MD'::text AS voucher_kind,
  v."tallyVersion"   AS version,
  v."invoicedAt"     AS invoiced_at,
  v."voucherNo"      AS tally_number
FROM md_cash_vouchers v;

-- Contra vouchers: DEPOSIT (office cash into to_bank_id), WITHDRAWAL (from_bank_id to office cash), BANK_TO_BANK.
-- Scanned by company_id and (at, doc_id) (index [companyId, createdAt, id]).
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
  (v."reversedAt" IS NOT NULL OR v."tallyRequest" IS NOT DISTINCT FROM 'CANCEL') AS cancelled, -- 0.2.0 piece 13a: or its Cancel (reverse) is requested
  ''::text         AS key,
  v."tallyMasterId" AS tally_master_id,
  v."tallyBroughtInBy" AS tally_brought_in_by,
  -- When the owner last created, made ready, edited or cancelled it (0.2.0 piece 12, set by the table's trigger): tally-sync's scan reads on it
  v."tallyChangedAt" AS changed_at,
  -- The core columns (0.2.0 piece 13, as on v_tally_receipts). tally_number is the voucher's number: minted at save on an ERP series, else
  -- empty until voucher.numbered brings Tally's (0.2.0 step 4-3)
  'choice-erp:' || v."companyId" || ':CONTRA:' || v.id::text AS erp_ref,
  'CONTRA'::text     AS voucher_kind,
  v."tallyVersion"   AS version,
  v."invoicedAt"     AS invoiced_at,
  v."voucherNo"      AS tally_number
FROM contra_vouchers v;

-- Petty cash vouchers that moved cash: PAID, or REVERSED after being paid. at is when paid, else when raised.
-- Scanned by company_id and (at, doc_id) (index petty_vouchers_companyId_tally_at_idx, the expression below).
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
  (v.status::text = 'REVERSED' OR v."tallyRequest" IS NOT DISTINCT FROM 'CANCEL') AS cancelled, -- 0.2.0 piece 13a: or its Cancel (reverse) is requested
  ''::text         AS key,
  v."tallyMasterId" AS tally_master_id,
  v."tallyBroughtInBy" AS tally_brought_in_by,
  -- When the owner last created, made ready, edited or cancelled it (0.2.0 piece 12, set by the table's trigger): tally-sync's scan reads on it
  v."tallyChangedAt" AS changed_at,
  -- The core columns (0.2.0 piece 13, as on v_tally_receipts). invoiced_at is when it was raised with its number, ready stays paid.
  -- tally_number is the voucher's number: minted at save on an ERP series, else empty until voucher.numbered brings Tally's (0.2.0 step 4-3)
  'choice-erp:' || v."companyId" || ':PETTY_CASH:' || v.id::text AS erp_ref,
  'PETTY_CASH'::text AS voucher_kind,
  v."tallyVersion"   AS version,
  v."invoicedAt"     AS invoiced_at,
  v."voucherNo"      AS tally_number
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
-- bill_date and due_date are DATEs (release 0.1.0; bill_date the bill's business date). ref_prefix, ref_fy and ref_serial split a yearly number such as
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

-- =============================================================================
-- notification-email-service: customer groups (0.2.0 step 5-11, GROUPS.md section 3, D2-8, D2-42). Same reader role.
-- =============================================================================

-- One customer group of a book: its name, whether it is in use, how many customers are in it (consumed by
-- notification-email-service: a notice or a statement to a group checks the group is this book's and active, and names it).
-- Read by group_id (customer_groups_pkey).
CREATE OR REPLACE VIEW v_customer_groups AS
SELECT
  g.id            AS group_id,
  g."companyId"   AS company_id,
  g.name          AS name,
  g.active        AS active,
  g."memberCount" AS member_count
FROM customer_groups g;

-- A customer group's members, with what a notice or a statement needs of each (consumed by notification-email-service, the
-- customer-group audience). active is the group's and the customer's together: a deactivated group reaches nobody, a deactivated
-- customer is left out. sister_company is set on the sister company's own ledger, which notices and statements always leave out
-- (the members route refuses it too; a ledger marked as the sister after it joined is left out here). customer_type is the text,
-- as v_customer_contact's. The customer's notice opt-out is not here: notification keeps it (D-E6, customer_email_preferences)
-- and applies it as it queues, counting the skip.
-- Only customers of the group's own book (the members route adds no other; this keeps the view to its book whatever is written).
-- Read in keyset chunks of one group (D2-42) on customer_group_members_pkey, (groupId, customerId):
--   WHERE group_id = $1 AND company_id = $2 AND customer_id > $3 AND active AND sister_company IS NULL ORDER BY customer_id LIMIT n
-- counted the same way up to a cap, and checked for chosen ids with customer_id = ANY($2) on the same key.
CREATE OR REPLACE VIEW v_customer_group_members AS
SELECT
  m."groupId"            AS group_id,
  m."customerId"         AS customer_id,
  g."companyId"          AS company_id,
  (g.active AND c.active) AS active,
  c.email                AS email,
  c.code                 AS code,
  c.name                 AS name,
  c.phone                AS phone,
  c.gstin                AS gstin,
  c."customerType"::text AS customer_type,
  c."sisterCompany"      AS sister_company,
  m."addedAt"            AS added_at
FROM customer_group_members m
JOIN customer_groups g ON g.id = m."groupId"
JOIN customers c ON c.id = m."customerId" AND c."companyId" = g."companyId";

GRANT SELECT ON v_customer_groups, v_customer_group_members TO choice_customer_reader;
