-- F4-4a: parcel registrations (plan f44-plan rev 2 §2 + rev 3 R3-1..R3-10).
--
-- A physical parcel is its own entity. F4-1 kept a return's physical facts on
-- `return_shipments`, which is per SUBMISSION; before the lifecycle one Amphora
-- record or Correos label could carry lines of several submissions and of
-- refunded siblings, and the warehouse counts that parcel once. So:
--   parcel_registrations   the parcel: Amphora ids, locator/carrier, status, the
--                          stored receipt count (`received_items`);
--   registration_links     which submissions travel in it (lifecycle at intent,
--                          legacy only from an operator decision);
--   parcel_lines           which productsorder rows travel in it (one LIVE
--                          parcel per row; the Shopify return manifest);
--   receipt_reservations   received units, reserved once per line, never
--                          released, capacity-checked under the parcel lock;
--   parcel_investigations  every blocked receipt with an immutable clock;
--   line_dispositions /    terminal human decisions for rows / census items;
--   parcel_dispositions
--   order_return_snapshots the immutable copy of the order-level columns;
--   notification_history   the verbatim order-level notification evidence.
-- `return_shipments` keeps the submission's membership and commands and loses
-- its physical columns (they move to the registration).
--
-- RUNS ONLY INSIDE THE CUTOVER BARRIER (R3-10), AFTER 0017, AS ONE TRANSACTION:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0018_parcel_registrations.sql
-- Ordering inside it (R3-10): create every table/column nullable → backfill one
-- registration per existing lifecycle shipment from the shipment's own columns
-- (links, parcel lines) → add CHECKs / NOT NULL / FKs → drop the moved columns.
-- Correct whether 0017 was applied long before or in the same barrier: on an
-- empty `return_shipments` the backfill writes nothing.
-- The one constraint that needs the cutover's census decisions — every OPEN
-- receipt shortfall bound to a registration — is added NOT VALID here (new and
-- updated rows are checked from now on) and VALIDATED by
-- drizzle/0019_parcel_registrations_validate.sql after
-- scripts/cutover-registrations.ts has bound them (postcondition f).
-- Pre-lifecycle shipments with no effects (the G1 backfill's rows) are NOT
-- guessed here: the migration refuses if any exists — run G1
-- (scripts/backfill-amphora-return-ids.ts) after 0018, where it writes
-- registrations itself.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'return_shipments' AND column_name = 'locator') THEN
    IF EXISTS (SELECT 1 FROM return_shipments sh
                WHERE NOT EXISTS (SELECT 1 FROM shipment_effects e WHERE e.shipment_id = sh.id)) THEN
      RAISE EXCEPTION '0018: return_shipments rows without effects exist (pre-lifecycle backfill); run 0018 before G1';
    END IF;
  END IF;
END $$;

-- A guard inside a non-interactive transaction: raises (so the whole
-- transaction rolls back) when a statement's own check fails. Its own SQLSTATE
-- (RG001) and the caller's message, so the caller reads which guard refused
-- from the code and the message it wrote itself — never by parsing text.
CREATE OR REPLACE FUNCTION assert_true(ok boolean, message text) RETURNS boolean AS $$
BEGIN
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION '%', message USING ERRCODE = 'RG001';
  END IF;
  RETURN true;
END $$ LANGUAGE plpgsql;

-- ── composite targets ─────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS "productsorder_id_order_uq" ON "productsorder" ("id", "order_id");

-- ── decisions an operator took (registration-ops decide/link) ─────────────
CREATE TABLE IF NOT EXISTS "parcel_decisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" text NOT NULL,
  -- {amphoraReturnId|null, labelId|null, locator|null, returns: [gid…], method}
  "payload" jsonb NOT NULL,
  "decided_by" text NOT NULL,
  -- cutover_evidence ids and free text the operator cited
  "evidence" jsonb NOT NULL,
  "decided_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "parcel_decisions_id_order_uq" UNIQUE ("id", "order_id")
);

-- ── the parcel ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "parcel_registrations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" text NOT NULL,
  "origin" text NOT NULL CHECK ("origin" IN ('lifecycle', 'legacy')),
  "state" text NOT NULL DEFAULT 'live' CHECK ("state" IN ('live', 'cancelled', 'superseded')),
  "decision_id" uuid,
  "amphora_return_id" text UNIQUE,
  "amphora_external_id" text UNIQUE,
  "locator" text,
  "carrier" text,
  "carrier_url" text,
  "status" text,
  -- The stored supply (§4): {"<sku>": units} from a by-id Amphora read with
  -- time_processed set; `received_observed_at` is that read's time.
  "received_items" jsonb,
  "received_observed_at" timestamp with time zone,
  "awaiting_registration_since" timestamp with time zone,
  "cancelled_at" timestamp with time zone,
  "superseded_by" uuid,
  "superseded_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "parcel_registrations_id_order_uq" UNIQUE ("id", "order_id"),
  CONSTRAINT "parcel_registrations_id_state_uq" UNIQUE ("id", "state"),
  CONSTRAINT "parcel_registrations_carrier_check" CHECK ("locator" IS NULL OR "carrier" IS NOT NULL),
  CONSTRAINT "parcel_registrations_received_check"
    CHECK (("received_items" IS NULL) = ("received_observed_at" IS NULL)),
  CONSTRAINT "parcel_registrations_cancelled_check" CHECK (("state" = 'cancelled') = ("cancelled_at" IS NOT NULL)),
  CONSTRAINT "parcel_registrations_superseded_check"
    CHECK (("state" = 'superseded') = ("superseded_at" IS NOT NULL AND "superseded_by" IS NOT NULL)),
  CONSTRAINT "parcel_registrations_legacy_decided" CHECK ("origin" = 'lifecycle' OR "decision_id" IS NOT NULL),
  CONSTRAINT "parcel_registrations_decision_fk"
    FOREIGN KEY ("decision_id", "order_id") REFERENCES "parcel_decisions" ("id", "order_id"),
  CONSTRAINT "parcel_registrations_superseded_fk"
    FOREIGN KEY ("superseded_by", "order_id") REFERENCES "parcel_registrations" ("id", "order_id")
);
CREATE INDEX IF NOT EXISTS "parcel_registrations_order_idx" ON "parcel_registrations" ("order_id");
-- One decision records one parcel (recordLegacyParcel is idempotent on it).
CREATE UNIQUE INDEX IF NOT EXISTS "parcel_registrations_decision_uq"
  ON "parcel_registrations" ("decision_id") WHERE "decision_id" IS NOT NULL;

-- ── which submissions travel in a parcel ──────────────────────────────────
CREATE TABLE IF NOT EXISTS "registration_links" (
  "registration_id" uuid NOT NULL,
  "submission_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "shopify_return_id" text,
  "decided_by" text NOT NULL,
  "decision_id" uuid,
  "evidence" jsonb,
  "decided_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("registration_id", "submission_id"),
  CONSTRAINT "registration_links_registration_fk"
    FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id"),
  CONSTRAINT "registration_links_submission_fk"
    FOREIGN KEY ("submission_id", "order_id") REFERENCES "return_submissions" ("id", "order_id"),
  CONSTRAINT "registration_links_decision_fk"
    FOREIGN KEY ("decision_id", "order_id") REFERENCES "parcel_decisions" ("id", "order_id"),
  -- Lifecycle links exist from intent; the Shopify return id is written by the
  -- confirmation transaction. Every other link is a decision with its return.
  CONSTRAINT "registration_links_return_check" CHECK ("shopify_return_id" IS NOT NULL OR "decided_by" = 'lifecycle'),
  CONSTRAINT "registration_links_decided_check" CHECK ("decided_by" = 'lifecycle' OR "decision_id" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "registration_links_submission_idx" ON "registration_links" ("submission_id");

-- ── the shipment names its parcel ─────────────────────────────────────────
ALTER TABLE "return_shipments" ADD COLUMN IF NOT EXISTS "registration_id" uuid;

-- ── which rows travel in a parcel ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "parcel_lines" (
  "registration_id" uuid NOT NULL,
  -- carried from the registration by the cascading FK below
  "registration_state" text NOT NULL,
  "order_id" text NOT NULL,
  "productsorder_id" integer NOT NULL,
  -- the submission that owned the row when it joined; never cleared (R3-7).
  -- NULL only for a row no submission ever owned.
  "submission_id" uuid,
  "shopify_return_line_item_id" text NOT NULL,
  "sku" text NOT NULL,
  "quantity" integer NOT NULL CHECK ("quantity" > 0),
  "source" text NOT NULL CHECK ("source" IN ('checked_request', 'shopify_return_manifest')),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("registration_id", "productsorder_id"),
  CONSTRAINT "parcel_lines_sku_uq" UNIQUE ("registration_id", "productsorder_id", "sku"),
  CONSTRAINT "parcel_lines_state_fk"
    FOREIGN KEY ("registration_id", "registration_state") REFERENCES "parcel_registrations" ("id", "state")
    ON UPDATE CASCADE,
  CONSTRAINT "parcel_lines_registration_fk"
    FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id"),
  CONSTRAINT "parcel_lines_row_fk"
    FOREIGN KEY ("productsorder_id", "order_id") REFERENCES "productsorder" ("id", "order_id"),
  CONSTRAINT "parcel_lines_submission_line_fk"
    FOREIGN KEY ("submission_id", "productsorder_id") REFERENCES "submission_lines" ("submission_id", "productsorder_id"),
  -- R3-7: the owner is linked to THIS parcel (same order is not enough).
  CONSTRAINT "parcel_lines_link_fk"
    FOREIGN KEY ("registration_id", "submission_id") REFERENCES "registration_links" ("registration_id", "submission_id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "parcel_lines_one_live_parcel"
  ON "parcel_lines" ("productsorder_id") WHERE "registration_state" = 'live';

-- ── received units, reserved once per line (R3-1) ─────────────────────────
CREATE TABLE IF NOT EXISTS "receipt_reservations" (
  "productsorder_id" integer PRIMARY KEY,
  "registration_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "sku" text NOT NULL,
  "units" integer NOT NULL CHECK ("units" > 0),
  "source" text NOT NULL CHECK ("source" IN ('historical', 'admission', 'allocation')),
  "decided_by" text,
  "evidence" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "receipt_reservations_line_fk"
    FOREIGN KEY ("registration_id", "productsorder_id", "sku")
    REFERENCES "parcel_lines" ("registration_id", "productsorder_id", "sku"),
  CONSTRAINT "receipt_reservations_registration_fk"
    FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id"),
  CONSTRAINT "receipt_reservations_allocation_check" CHECK ("source" <> 'allocation' OR "decided_by" IS NOT NULL)
);

-- Capacity, per (registration, SKU) = received − Σ reservations. Locks the
-- registration row first (R3-5: reservations come after the registration), so
-- two reservers of one parcel serialise and the second sees the first.
CREATE OR REPLACE FUNCTION receipt_reservation_capacity() RETURNS trigger AS $$
DECLARE
  received integer;
  reserved integer;
  line_qty integer;
BEGIN
  PERFORM 1 FROM parcel_registrations WHERE id = NEW.registration_id FOR UPDATE;
  SELECT quantity INTO line_qty FROM parcel_lines
   WHERE registration_id = NEW.registration_id AND productsorder_id = NEW.productsorder_id AND sku = NEW.sku;
  IF line_qty IS NULL THEN
    RAISE EXCEPTION 'receipt reservation: row % travels in parcel % with no SKU %',
      NEW.productsorder_id, NEW.registration_id, NEW.sku USING ERRCODE = 'foreign_key_violation';
  END IF;
  -- A reservation is the WHOLE line (Codex F1): coverage reads "reserved" as
  -- "every unit of this line is paid for", so a partial one would pay for more
  -- than was received. There is no partial-payment quantity model.
  IF NEW.units <> line_qty THEN
    RAISE EXCEPTION 'receipt reservation: % units for row % must be its whole % in the parcel',
      NEW.units, NEW.productsorder_id, line_qty USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.source = 'historical' THEN
    RETURN NEW; -- the past: may make capacity negative, which holds everyone else short
  END IF;
  SELECT COALESCE((received_items ->> NEW.sku)::integer, 0) INTO received
    FROM parcel_registrations WHERE id = NEW.registration_id;
  SELECT COALESCE(sum(units), 0) INTO reserved FROM receipt_reservations
   WHERE registration_id = NEW.registration_id AND sku = NEW.sku;
  IF NEW.units > COALESCE(received, 0) - reserved THEN
    RAISE EXCEPTION 'receipt reservation: parcel % has % of % received and % reserved; % more refused',
      NEW.registration_id, NEW.sku, COALESCE(received, 0), reserved, NEW.units USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "receipt_reservations_capacity" ON "receipt_reservations";
CREATE TRIGGER "receipt_reservations_capacity" BEFORE INSERT ON "receipt_reservations"
  FOR EACH ROW EXECUTE FUNCTION receipt_reservation_capacity();

-- Never released, never edited (R3-1).
CREATE OR REPLACE FUNCTION refuse_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is write-once: % refused', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "receipt_reservations_write_once" ON "receipt_reservations";
CREATE TRIGGER "receipt_reservations_write_once" BEFORE UPDATE OR DELETE ON "receipt_reservations"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ── the immutable order-level snapshot ────────────────────────────────────
CREATE TABLE IF NOT EXISTS "order_return_snapshots" (
  "order_id" text PRIMARY KEY,
  "order_columns" jsonb NOT NULL,
  "labels" jsonb NOT NULL,
  "taken_at" timestamp with time zone NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS "order_return_snapshots_immutable" ON "order_return_snapshots";
CREATE TRIGGER "order_return_snapshots_immutable" BEFORE UPDATE OR DELETE ON "order_return_snapshots"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ── what the customer was already told, verbatim [F10] ────────────────────
CREATE TABLE IF NOT EXISTS "notification_history" (
  "order_id" text PRIMARY KEY,
  "registration_id" uuid,
  "key" text,
  "locator" text,
  "nudge_stage" smallint NOT NULL,
  "source" text NOT NULL CHECK ("source" IN ('orders')),
  "copied_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "notification_history_registration_fk"
    FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id")
);

-- ── tracking attempts say where they came from ────────────────────────────
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "source" text NOT NULL DEFAULT 'portal';
ALTER TABLE "tracking_attempts" DROP CONSTRAINT IF EXISTS "tracking_attempts_source_check";
ALTER TABLE "tracking_attempts" ADD CONSTRAINT "tracking_attempts_source_check"
  CHECK ("source" IN ('portal', 'legacy_order', 'amphora_override'));

-- ── labels belong to a parcel (R3-8) ──────────────────────────────────────
ALTER TABLE "return_labels" ADD COLUMN IF NOT EXISTS "registration_id" uuid;

-- ── shortfalls are a parcel's [F8] ────────────────────────────────────────
ALTER TABLE "receipt_shortfalls" ADD COLUMN IF NOT EXISTS "registration_id" uuid;
-- An operator's resolution (registration-ops resolve-shortfall) names who and why.
ALTER TABLE "receipt_shortfalls" ADD COLUMN IF NOT EXISTS "resolved_by" text;
ALTER TABLE "receipt_shortfalls" ADD COLUMN IF NOT EXISTS "resolution_evidence" jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS "receipt_shortfalls_registration_sku_uq"
  ON "receipt_shortfalls" ("registration_id", "sku") WHERE "registration_id" IS NOT NULL;
-- Codex F14: a case's identity is now (registration, SKU). The 0005 key
-- (amphora_return_id, sku) stays only for UNBOUND history (resolved cases that
-- keep their record id and are never re-bound); a bound case for the same
-- record and SKU — the parcel's new case — must not collide with it.
ALTER TABLE "receipt_shortfalls" DROP CONSTRAINT IF EXISTS "receipt_shortfalls_return_sku_key";
CREATE UNIQUE INDEX IF NOT EXISTS "receipt_shortfalls_history_return_sku_uq"
  ON "receipt_shortfalls" ("amphora_return_id", "sku") WHERE "registration_id" IS NULL;

-- ── investigations (R3-6) ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "parcel_investigations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- reg:<id>, reg:<id>:sub:<id>, sub:<id>, or row:<productsorder id> when the
  -- line is in no parcel and owned by no submission — always a real stable id
  -- (Codex F11), NULL-free, so the partial UNIQUE holds
  "subject_key" text NOT NULL,
  "registration_id" uuid,
  "submission_id" uuid,
  "productsorder_id" integer,
  "order_id" text NOT NULL,
  "cause" text NOT NULL CHECK ("cause" IN (
    'unreadable_count', 'closed_in_shopify_with_payable_lines', 'non_open_shopify_return',
    'no_registration_record', 'not_counted', 'not_in_warehouse', 'awaiting_registration',
    'unreadable_shopify_read', 'missing_return_identity', 'admission_refused')),
  "detail" text,
  -- first observation of this cause; never updated
  "blocked_since" timestamp with time zone NOT NULL,
  "alert_stage" smallint NOT NULL DEFAULT 0,
  "first_alert_accepted_at" timestamp with time zone,
  "resolved_at" timestamp with time zone,
  "resolution" text CHECK ("resolution" IN ('settled', 'disposition', 'transferred')),
  -- the disposition / investigation id the resolution names
  "resolution_ref" text,
  "resolved_by" text,
  "resolution_evidence" jsonb,
  CONSTRAINT "parcel_investigations_registration_fk"
    FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id"),
  CONSTRAINT "parcel_investigations_row_fk"
    FOREIGN KEY ("productsorder_id", "order_id") REFERENCES "productsorder" ("id", "order_id"),
  -- The key IS the subject's ids, spelled NULL-free. A subjectless case (every
  -- id NULL) makes the CASE NULL, which `IS NOT DISTINCT FROM` refuses — a
  -- bare `=` would let NULL through (Codex F11).
  CONSTRAINT "parcel_investigations_subject_check" CHECK (
    ("productsorder_id" IS NULL OR ("registration_id" IS NULL AND "submission_id" IS NULL))
    AND CASE
      WHEN "registration_id" IS NOT NULL AND "submission_id" IS NULL THEN 'reg:' || "registration_id"::text
      WHEN "registration_id" IS NOT NULL THEN 'reg:' || "registration_id"::text || ':sub:' || "submission_id"::text
      WHEN "submission_id" IS NOT NULL THEN 'sub:' || "submission_id"::text
      WHEN "productsorder_id" IS NOT NULL THEN 'row:' || "productsorder_id"::text
    END IS NOT DISTINCT FROM "subject_key"
    AND "subject_key" IS NOT NULL),
  CONSTRAINT "parcel_investigations_resolved_check" CHECK (
    ("resolved_at" IS NULL AND "resolution" IS NULL)
    OR ("resolved_at" IS NOT NULL AND "resolution" IS NOT NULL AND "resolved_by" IS NOT NULL
        AND ("resolution" = 'settled' OR "resolution_ref" IS NOT NULL)))
);
CREATE UNIQUE INDEX IF NOT EXISTS "parcel_investigations_open_uq"
  ON "parcel_investigations" ("subject_key", "cause") WHERE "resolved_at" IS NULL;
CREATE OR REPLACE FUNCTION parcel_investigation_anchor() RETURNS trigger AS $$
BEGIN
  IF NEW.blocked_since IS DISTINCT FROM OLD.blocked_since OR NEW.subject_key IS DISTINCT FROM OLD.subject_key
     OR NEW.cause IS DISTINCT FROM OLD.cause THEN
    RAISE EXCEPTION 'parcel_investigations: subject, cause and blocked_since are set once' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.resolved_at IS NOT NULL THEN
    RAISE EXCEPTION 'parcel_investigations: a resolved case is history' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "parcel_investigations_anchor" ON "parcel_investigations";
CREATE TRIGGER "parcel_investigations_anchor" BEFORE UPDATE ON "parcel_investigations"
  FOR EACH ROW EXECUTE FUNCTION parcel_investigation_anchor();
DROP TRIGGER IF EXISTS "parcel_investigations_no_delete" ON "parcel_investigations";
CREATE TRIGGER "parcel_investigations_no_delete" BEFORE DELETE ON "parcel_investigations"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ── terminal dispositions (R3-3, R3-2) ────────────────────────────────────
-- F4 merge Rev 7.1 change 3 (review 2826ba8 P1-8): ONE authority for every
-- disposition decision id, row and subject alike. A writer claims the id here
-- in its own transaction before anything else; the primary key serialises two
-- writers of one id (the second waits for the first, then sees its claim), and
-- each disposition table references the claim WITH its own table name, so an id
-- names exactly one decision in exactly one table. Write-once.
CREATE TABLE IF NOT EXISTS "disposition_decisions" (
  "decision_id" uuid PRIMARY KEY,
  "decision_table" text NOT NULL CHECK ("decision_table" IN ('line_dispositions', 'parcel_dispositions')),
  "claimed_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "disposition_decisions_table_uq" UNIQUE ("decision_id", "decision_table")
);
DROP TRIGGER IF EXISTS "disposition_decisions_write_once" ON "disposition_decisions";
CREATE TRIGGER "disposition_decisions_write_once" BEFORE UPDATE OR DELETE ON "disposition_decisions"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
-- Every disposition insert claims its id first, whoever writes it: an id
-- already claimed by the OTHER table (committed, or committed while this one
-- waited on the key) refuses the insert.
CREATE OR REPLACE FUNCTION claim_disposition_decision() RETURNS trigger AS $$
BEGIN
  INSERT INTO disposition_decisions (decision_id, decision_table) VALUES (NEW.decision_id, TG_TABLE_NAME)
  ON CONFLICT (decision_id) DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM disposition_decisions
                  WHERE decision_id = NEW.decision_id AND decision_table = TG_TABLE_NAME) THEN
    RAISE EXCEPTION 'decision-id-reused:%', NEW.decision_id USING ERRCODE = 'RG001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS "line_dispositions" (
  "productsorder_id" integer PRIMARY KEY,
  "order_id" text NOT NULL,
  "disposition" text NOT NULL CHECK ("disposition" IN ('not-a-return', 'paid-outside', 'no-payment-decided')),
  "evidence" jsonb NOT NULL,
  "decided_by" text NOT NULL,
  "decided_at" timestamp with time zone NOT NULL DEFAULT now(),
  -- F4 merge Rev 7.1 change 3: the reviewed human decision as given (its own
  -- stable id, minted once when written; the replay key) — apart from
  -- "evidence", what the writer read from persisted data.
  "decision_id" uuid NOT NULL,
  "decision" jsonb NOT NULL,
  "decision_table" text NOT NULL DEFAULT 'line_dispositions' CHECK ("decision_table" = 'line_dispositions'),
  CONSTRAINT "line_dispositions_decision_uq" UNIQUE ("decision_id"),
  CONSTRAINT "line_dispositions_decision_fk"
    FOREIGN KEY ("decision_id", "decision_table") REFERENCES "disposition_decisions" ("decision_id", "decision_table"),
  CONSTRAINT "line_dispositions_row_fk"
    FOREIGN KEY ("productsorder_id", "order_id") REFERENCES "productsorder" ("id", "order_id")
);
DROP TRIGGER IF EXISTS "line_dispositions_claim" ON "line_dispositions";
CREATE TRIGGER "line_dispositions_claim" BEFORE INSERT ON "line_dispositions"
  FOR EACH ROW EXECUTE FUNCTION claim_disposition_decision();
DROP TRIGGER IF EXISTS "line_dispositions_write_once" ON "line_dispositions";
CREATE TRIGGER "line_dispositions_write_once" BEFORE UPDATE OR DELETE ON "line_dispositions"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ── the residual census (R3-3 / S2, Codex F3; F4 merge Rev 7 B4) ─────────
-- What `reconcile-legacy --population residual-census --write` classified for
-- EVERY confirmed row no live submission owns and no person disposed: whether
-- `approvalBasisOf` admits a payment (an unpaid line, or a paid exchange whose
-- replacement was cheaper with nothing else paid), its basis and cap, and the
-- material facts that decided it.
--
-- Rev 7 B4 (Codex r2 B4): a census is a RUN with its own id, operator, scope
-- and publication state, and immutable per-run rows. A run is written `open`;
-- a FULL run is published only when its rows cover the population exactly,
-- both ways (lib/parcels/cutover.ts publishResidualCensus); publishing
-- supersedes the previous published run, which is kept. A scoped (one-order)
-- run is diagnostic and is never published. The decide sheet, every row
-- disposition and every residual approval name the published run they were
-- decided on; postcondition (i) reads the published run.
CREATE TABLE IF NOT EXISTS "residual_census_runs" (
  "id" uuid PRIMARY KEY,
  "operator" text NOT NULL CHECK (btrim("operator") <> ''),
  "scope" text NOT NULL CHECK ("scope" IN ('full', 'order')),
  "scope_order_id" text,
  "state" text NOT NULL CHECK ("state" IN ('open', 'published', 'superseded')),
  "started_at" timestamp with time zone NOT NULL DEFAULT now(),
  "published_at" timestamp with time zone,
  "superseded_at" timestamp with time zone,
  "row_count" integer NOT NULL CHECK ("row_count" >= 0),
  CONSTRAINT "residual_census_runs_scope_order_check" CHECK (("scope" = 'full') = ("scope_order_id" IS NULL)),
  CONSTRAINT "residual_census_runs_diagnostic_check" CHECK ("scope" = 'full' OR "state" = 'open'),
  CONSTRAINT "residual_census_runs_state_dates_check" CHECK (
       ("state" = 'open' AND "published_at" IS NULL AND "superseded_at" IS NULL)
    OR ("state" = 'published' AND "published_at" IS NOT NULL AND "superseded_at" IS NULL)
    OR ("state" = 'superseded' AND "published_at" IS NOT NULL AND "superseded_at" IS NOT NULL))
);
-- At most one published run: the census every decision is made on.
CREATE UNIQUE INDEX IF NOT EXISTS "residual_census_runs_one_published"
  ON "residual_census_runs" (("state")) WHERE "state" = 'published';
-- A run only moves forward: open → published → superseded; its identity never changes.
CREATE OR REPLACE FUNCTION residual_census_run_transition() RETURNS trigger AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.operator <> OLD.operator OR NEW.scope <> OLD.scope
     OR NEW.scope_order_id IS DISTINCT FROM OLD.scope_order_id OR NEW.started_at <> OLD.started_at
     OR NEW.row_count <> OLD.row_count
     OR NOT ((OLD.state = 'open' AND NEW.state = 'published') OR (OLD.state = 'published' AND NEW.state = 'superseded')) THEN
    RAISE EXCEPTION 'residual-census-run-immutable:%', OLD.id USING ERRCODE = 'RG001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "residual_census_runs_transition" ON "residual_census_runs";
CREATE TRIGGER "residual_census_runs_transition" BEFORE UPDATE ON "residual_census_runs"
  FOR EACH ROW EXECUTE FUNCTION residual_census_run_transition();
DROP TRIGGER IF EXISTS "residual_census_runs_no_delete" ON "residual_census_runs";
CREATE TRIGGER "residual_census_runs_no_delete" BEFORE DELETE ON "residual_census_runs"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- Review 2826ba8 P1-1/P1-2: ONE definition of a residual row's persisted
-- material facts, shared by the census writer (stored per run row), the row
-- disposition writer and the residual acceptance (compared under their locks):
-- the productsorder row (identity, line, tender, action, replacement, refund
-- evidence, quantity, price), its BASKET (the confirmed rows of its order on the
-- same Shopify return and tender, by id), and every processing / effect record
-- that names it (settlement operations with their kind and state, replacement
-- lines, submission lines with their state, the approval, a line-action
-- decision, effect decisions, replacement funding decisions). plpgsql: checked
-- when run, so a migration-only test without every legacy column can apply it.
CREATE OR REPLACE FUNCTION residual_row_facts(po integer) RETURNS jsonb AS $$
BEGIN
  RETURN (
    SELECT jsonb_build_object(
      'row', jsonb_build_object(
        'order_id', p.order_id, 'line_item', p.line_item, 'variant_id', p.variant_id,
        'return_id', p.return_id, 'return_line_item_id', p.return_line_item_id,
        'action', p.action, 'new_variant_id', p.new_variant_id, 'confirmed', p.confirmed IS TRUE,
        'credit', p.credit IS TRUE, 'refunded', p.refunded IS TRUE, 'price', p.price::text, 'quantity', p.quantity,
        'transaction_id', p.transaction_id, 'transaction_amount', p.transaction_amount::text),
      'basket', (SELECT coalesce(jsonb_agg(b.id ORDER BY b.id), '[]'::jsonb) FROM productsorder b
                  WHERE b.order_id = p.order_id AND b.confirmed IS TRUE
                    AND b.return_id IS NOT DISTINCT FROM p.return_id AND (b.credit IS TRUE) = (p.credit IS TRUE)),
      'operations', (SELECT coalesce(jsonb_agg(jsonb_build_array(o.id, o.kind, o.state, o.submission_id) ORDER BY o.id), '[]'::jsonb)
                       FROM settlement_operations o WHERE p.id = ANY (o.members)),
      'replacement_lines', (SELECT coalesce(jsonb_agg(jsonb_build_array(r.exchange_operation_id, r.line_item_id, r.quantity)
                                                      ORDER BY r.exchange_operation_id), '[]'::jsonb)
                              FROM replacement_lines r WHERE r.source_productsorder_id = p.id),
      'submission_lines', (SELECT coalesce(jsonb_agg(jsonb_build_array(sl.submission_id, sl.submission_state) ORDER BY sl.submission_id), '[]'::jsonb)
                             FROM submission_lines sl WHERE sl.productsorder_id = p.id),
      'approval', (SELECT jsonb_build_array(a.submission_id, a.basis, a.amount_cents, a.cap_cents)
                     FROM settlement_approvals a WHERE a.productsorder_id = p.id),
      'line_action', (SELECT jsonb_build_array(d.action, d.new_variant_id) FROM line_action_decisions d WHERE d.productsorder_id = p.id),
      'effect_decisions', (SELECT coalesce(jsonb_agg(jsonb_build_array(e.effect_id, e.verdict) ORDER BY e.effect_id), '[]'::jsonb)
                             FROM reconciliation_effect_decisions e WHERE e.productsorder_id = p.id),
      'funding', (SELECT coalesce(jsonb_agg(jsonb_build_array(f.order_id, f.stripe_session_id, f.funded_cents) ORDER BY f.id), '[]'::jsonb)
                    FROM replacement_funding_decisions f WHERE f.source_productsorder_id = p.id))
      FROM productsorder p WHERE p.id = po);
END $$ LANGUAGE plpgsql STABLE;

CREATE TABLE IF NOT EXISTS "residual_census" (
  "run_id" uuid NOT NULL REFERENCES "residual_census_runs" ("id"),
  "productsorder_id" integer NOT NULL,
  "order_id" text NOT NULL,
  "admits" boolean NOT NULL,
  "basis" text CHECK ("basis" IN ('unpaid', 'swap')),
  "cap_cents" integer,
  "class" text NOT NULL,
  "reason" text,
  -- The material facts the classification was made on (return identity,
  -- line, tender, the classification's evidence): what a decision compares.
  "facts" jsonb NOT NULL,
  -- Review 2826ba8 P1-1/P1-2: the row's PERSISTED material facts at the census,
  -- `residual_row_facts(productsorder_id)` computed by the census insert itself
  -- (the row, its basket's members, every processing and effect record naming
  -- it). Every writer that acts on a reviewed census row compares this with
  -- `residual_row_facts` under its locks: equal, or `census-changed`.
  "persisted_facts" jsonb NOT NULL,
  "classified_by" text NOT NULL,
  "classified_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("run_id", "productsorder_id"),
  CONSTRAINT "residual_census_row_fk"
    FOREIGN KEY ("productsorder_id", "order_id") REFERENCES "productsorder" ("id", "order_id"),
  CONSTRAINT "residual_census_admits_check"
    CHECK (("admits" AND "basis" IS NOT NULL AND "cap_cents" > 0) OR (NOT "admits" AND "basis" IS NULL))
);
-- Immutable per run, and written only while its run is open.
CREATE OR REPLACE FUNCTION residual_census_row_open() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM residual_census_runs WHERE id = NEW.run_id AND state = 'open') THEN
    RAISE EXCEPTION 'residual-census-run-closed:%', NEW.run_id USING ERRCODE = 'RG001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "residual_census_row_open" ON "residual_census";
CREATE TRIGGER "residual_census_row_open" BEFORE INSERT ON "residual_census"
  FOR EACH ROW EXECUTE FUNCTION residual_census_row_open();
DROP TRIGGER IF EXISTS "residual_census_write_once" ON "residual_census";
CREATE TRIGGER "residual_census_write_once" BEFORE UPDATE OR DELETE ON "residual_census"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- Rev 7 B4: a row's disposition names the published census run (and so the
-- classified row) it was decided on.
ALTER TABLE "line_dispositions" ADD COLUMN IF NOT EXISTS "census_run_id" uuid NOT NULL;
ALTER TABLE "line_dispositions" DROP CONSTRAINT IF EXISTS "line_dispositions_census_fk";
ALTER TABLE "line_dispositions" ADD CONSTRAINT "line_dispositions_census_fk"
  FOREIGN KEY ("census_run_id", "productsorder_id") REFERENCES "residual_census" ("run_id", "productsorder_id");
-- … and so does a residual approval (nullable: approvals recorded before F4 had no census).
ALTER TABLE "settlement_approvals" ADD COLUMN IF NOT EXISTS "census_run_id" uuid;
ALTER TABLE "settlement_approvals" DROP CONSTRAINT IF EXISTS "settlement_approvals_census_fk";
ALTER TABLE "settlement_approvals" ADD CONSTRAINT "settlement_approvals_census_fk"
  FOREIGN KEY ("census_run_id", "productsorder_id") REFERENCES "residual_census" ("run_id", "productsorder_id");

-- The disposition vocabulary is per subject kind (F4 merge Rev 7.1 change 1;
-- drizzle/0037 restates the same CHECK with the notification kind added):
--   shopify_return           never-shipped, historical-settled, duplicate-record,
--                            closed-without-refund (Q1: closed in Shopify with no
--                            refund; the writer asserts the captured status
--                            CLOSED), declined-request (Q6: a REQUESTED return a
--                            person declined; the writer asserts DECLINED)
--   amphora_record / label   never-shipped, historical-settled, duplicate-record,
--                            closed-return-parcel (change 2: a parcel that carried
--                            only returns disposed closed-without-refund)
-- Write-once (as line_dispositions): a terminal human decision is history.
CREATE TABLE IF NOT EXISTS "parcel_dispositions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" text NOT NULL,
  "subject_kind" text NOT NULL CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label')),
  "subject_id" text NOT NULL,
  "disposition" text NOT NULL,
  "evidence" jsonb NOT NULL,
  "decided_by" text NOT NULL,
  "decided_at" timestamp with time zone NOT NULL DEFAULT now(),
  -- Rev 7.1 change 3: as line_dispositions.
  "decision_id" uuid NOT NULL,
  "decision" jsonb NOT NULL,
  "decision_table" text NOT NULL DEFAULT 'parcel_dispositions' CHECK ("decision_table" = 'parcel_dispositions'),
  CONSTRAINT "parcel_dispositions_decision_uq" UNIQUE ("decision_id"),
  CONSTRAINT "parcel_dispositions_decision_fk"
    FOREIGN KEY ("decision_id", "decision_table") REFERENCES "disposition_decisions" ("decision_id", "decision_table"),
  CONSTRAINT "parcel_dispositions_subject_uq" UNIQUE ("subject_kind", "subject_id"),
  CONSTRAINT "parcel_dispositions_disposition_check" CHECK (
       ("subject_kind" = 'shopify_return'
        AND "disposition" IN ('never-shipped', 'historical-settled', 'duplicate-record', 'closed-without-refund', 'declined-request'))
    OR ("subject_kind" IN ('amphora_record', 'label')
        AND "disposition" IN ('never-shipped', 'historical-settled', 'duplicate-record', 'closed-return-parcel', 'no-shopify-return')))
);
DROP TRIGGER IF EXISTS "parcel_dispositions_claim" ON "parcel_dispositions";
CREATE TRIGGER "parcel_dispositions_claim" BEFORE INSERT ON "parcel_dispositions"
  FOR EACH ROW EXECUTE FUNCTION claim_disposition_decision();
DROP TRIGGER IF EXISTS "parcel_dispositions_write_once" ON "parcel_dispositions";
CREATE TRIGGER "parcel_dispositions_write_once" BEFORE UPDATE OR DELETE ON "parcel_dispositions"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ── what the cutover read (§6.2, R3-2) ────────────────────────────────────
CREATE TABLE IF NOT EXISTS "cutover_evidence" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" text NOT NULL,
  "subject_kind" text NOT NULL CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label', 'order_returns')),
  "subject_id" text NOT NULL,
  "payload" jsonb NOT NULL,
  "read_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "cutover_evidence_subject_uq" UNIQUE ("subject_kind", "subject_id"),
  -- F-R4-1: what a carrier observation names (its subject under its order).
  CONSTRAINT "cutover_evidence_order_subject_uq" UNIQUE ("order_id", "subject_kind", "subject_id")
);
CREATE INDEX IF NOT EXISTS "cutover_evidence_order_idx" ON "cutover_evidence" ("order_id");

-- ── what a carrier says about a captured parcel (F-R4-1, plan 2026-12-24 M1) ──
-- Append-only. A Correos read (source correos) is stored as read, its outcome
-- always 'unknown' (no wording is classified) and `read_status` the number
-- check (lib/trackingVerification.ts correosVerdict: 'matched' or why not). A
-- person's observation (source operator) carries the outcome: either it
-- interprets a MATCHED Correos read of the same subject and number
-- (`based_on`, enforced by the composite key below), or it is independent and
-- says where the carrier's own record was captured (`ref`). `locator` is the
-- canonical number (drizzle/0021's key). A physical disposition cites one
-- observation by id (lib/parcels/dispositions.ts).
CREATE TABLE IF NOT EXISTS "carrier_observations" (
  "id" uuid PRIMARY KEY,
  "order_id" text NOT NULL,
  "subject_kind" text NOT NULL CHECK ("subject_kind" IN ('amphora_record', 'label')),
  "subject_id" text NOT NULL,
  "locator" text NOT NULL CHECK ("locator" <> '' AND "locator" = upper(regexp_replace("locator", '[^A-Za-z0-9]', '', 'g'))),
  "carrier" text NOT NULL CHECK (btrim("carrier") <> ''),
  "source" text NOT NULL CHECK ("source" IN ('correos', 'operator')),
  "read_status" text,
  "basis" text CHECK ("basis" IN ('interprets-read', 'independent')),
  "based_on" uuid,
  "outcome" text NOT NULL CHECK ("outcome" IN ('not-shipped', 'shipped', 'delivered', 'aged-out', 'unknown')),
  "events" jsonb NOT NULL CHECK (jsonb_typeof("events") = 'array'),
  "ref" text,
  "observed_by" text NOT NULL CHECK (btrim("observed_by") <> ''),
  "payload" jsonb NOT NULL,
  "read_at" timestamp with time zone NOT NULL,
  "recorded_at" timestamp with time zone NOT NULL DEFAULT now(),
  -- A Correos read that matched its number can be interpreted; nothing else can.
  "interpretable" boolean GENERATED ALWAYS AS ("source" = 'correos' AND "read_status" = 'matched') STORED,
  "based_on_matched" boolean GENERATED ALWAYS AS (CASE WHEN "based_on" IS NULL THEN NULL ELSE true END) STORED,
  CONSTRAINT "carrier_observations_subject_fk"
    FOREIGN KEY ("order_id", "subject_kind", "subject_id") REFERENCES "cutover_evidence" ("order_id", "subject_kind", "subject_id"),
  CONSTRAINT "carrier_observations_read_uq" UNIQUE ("id", "order_id", "subject_kind", "subject_id", "locator", "interpretable"),
  CONSTRAINT "carrier_observations_based_on_fk"
    FOREIGN KEY ("based_on", "order_id", "subject_kind", "subject_id", "locator", "based_on_matched")
    REFERENCES "carrier_observations" ("id", "order_id", "subject_kind", "subject_id", "locator", "interpretable"),
  CONSTRAINT "carrier_observations_shape_check" CHECK (
    ("source" = 'correos' AND "carrier" = 'CORREOS' AND "outcome" = 'unknown' AND "read_status" IS NOT NULL
       AND "basis" IS NULL AND "based_on" IS NULL AND "ref" IS NULL)
    OR ("source" = 'operator' AND "read_status" IS NULL AND "basis" IS NOT NULL AND jsonb_array_length("events") > 0
       AND ("basis" <> 'interprets-read' OR "based_on" IS NOT NULL)
       AND ("basis" <> 'independent' OR ("based_on" IS NULL AND "ref" IS NOT NULL AND btrim("ref") <> ''))))
);
CREATE INDEX IF NOT EXISTS "carrier_observations_subject_idx" ON "carrier_observations" ("order_id", "subject_kind", "subject_id");
DROP TRIGGER IF EXISTS "carrier_observations_write_once" ON "carrier_observations";
CREATE TRIGGER "carrier_observations_write_once" BEFORE UPDATE OR DELETE ON "carrier_observations"
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ── one Amphora command per parcel (R3-9) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS "registration_commands" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "registration_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "kind" text NOT NULL CHECK ("kind" IN ('amphora_cancel')),
  "members" uuid[] NOT NULL,
  "state" text NOT NULL DEFAULT 'undispatched'
    CHECK ("state" IN ('undispatched', 'dispatched', 'confirmed', 'rejected', 'unknown', 'resolved', 'refused', 'finished')),
  "claim_token" uuid,
  "dispatched_at" timestamp with time zone,
  "outcome" jsonb,
  "outcome_at" timestamp with time zone,
  "decided_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "registration_commands_registration_fk"
    FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id"),
  CONSTRAINT "registration_commands_dispatch_check"
    CHECK ("state" IN ('undispatched', 'refused') OR ("claim_token" IS NOT NULL AND "dispatched_at" IS NOT NULL)),
  CONSTRAINT "registration_commands_outcome_check"
    CHECK ("state" IN ('undispatched', 'dispatched') OR "outcome_at" IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS "registration_commands_one_open"
  ON "registration_commands" ("registration_id", "kind") WHERE "state" NOT IN ('rejected', 'refused', 'resolved', 'finished');

-- Codex verify New 1: a cancellation hold taken by a registration command is
-- OWNED by that command — released or finished only by its own fenced
-- transition, never by another cancellation sharing the word 'cancellation'.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "holder_command" uuid;
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_holder_command_fk";
-- Bound to the submission's OWN order (Codex verify 2): a command of another
-- order can never hold it. The CHECK is NULL-safe: a command with no holder
-- word is refused, not passed by SQL NULL.
ALTER TABLE "registration_commands" DROP CONSTRAINT IF EXISTS "registration_commands_id_order_key";
ALTER TABLE "registration_commands" ADD CONSTRAINT "registration_commands_id_order_key" UNIQUE ("id", "order_id");
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_holder_command_fk"
  FOREIGN KEY ("holder_command", "order_id") REFERENCES "registration_commands" ("id", "order_id");
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_holder_command_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_holder_command_check"
  CHECK ("holder_command" IS NULL OR "holder" IS NOT DISTINCT FROM 'cancellation');

-- ── backfill: one registration per existing (lifecycle) shipment ──────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'return_shipments' AND column_name = 'locator') THEN
    CREATE TEMP TABLE _reg_map ON COMMIT DROP AS
      SELECT sh.id AS shipment_id, gen_random_uuid() AS registration_id
        FROM return_shipments sh WHERE sh.registration_id IS NULL;
    INSERT INTO parcel_registrations (id, order_id, origin, state, amphora_return_id, amphora_external_id,
                                      locator, carrier, carrier_url, status, cancelled_at, created_at)
    SELECT m.registration_id, sh.order_id, 'lifecycle',
           CASE WHEN sh.cancelled_at IS NULL THEN 'live' ELSE 'cancelled' END,
           sh.amphora_return_id, sh.amphora_external_id, sh.locator, sh.carrier, sh.carrier_url, sh.status,
           sh.cancelled_at, sh.created_at
      FROM _reg_map m JOIN return_shipments sh ON sh.id = m.shipment_id;
    INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by)
    SELECT m.registration_id, sh.submission_id, sh.order_id, s.shopify_return_id, 'lifecycle'
      FROM _reg_map m JOIN return_shipments sh ON sh.id = m.shipment_id
      JOIN return_submissions s ON s.id = sh.submission_id;
    UPDATE return_shipments sh SET registration_id = m.registration_id
      FROM _reg_map m WHERE sh.id = m.shipment_id;
    UPDATE return_labels l SET registration_id = sh.registration_id
      FROM return_shipments sh WHERE l.shipment_id = sh.id AND l.registration_id IS NULL;
    -- parcel lines of every confirmed lifecycle submission (its frozen SKUs)
    IF EXISTS (SELECT 1 FROM return_shipments sh
                 JOIN return_submissions s ON s.id = sh.submission_id AND s.shopify_return_id IS NOT NULL
                 JOIN submission_lines sl ON sl.submission_id = s.id
                WHERE sl.sku IS NULL OR sl.return_line_item_id IS NULL) THEN
      RAISE EXCEPTION '0018: a confirmed lifecycle submission has a line with no frozen SKU or return line';
    END IF;
    INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                              shopify_return_line_item_id, sku, quantity, source)
    SELECT r.id, r.state, r.order_id, sl.productsorder_id, sl.submission_id, sl.return_line_item_id,
           sl.sku, sl.quantity, 'checked_request'
      FROM return_shipments sh
      JOIN parcel_registrations r ON r.id = sh.registration_id
      JOIN return_submissions s ON s.id = sh.submission_id AND s.shopify_return_id IS NOT NULL
      JOIN submission_lines sl ON sl.submission_id = s.id
    ON CONFLICT DO NOTHING;
    -- Codex F15: units the lifecycle already spent before reservations existed
    -- — a line that settled, or that any settlement operation names (admitted:
    -- a rejected one is resent by recovery) — are the past: historical
    -- reservations of the whole line, so no later admission spends them again.
    INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
    SELECT l.productsorder_id, l.registration_id, l.order_id, l.sku, l.quantity, 'historical', '0018-backfill'
      FROM parcel_lines l
      JOIN submission_lines sl ON sl.submission_id = l.submission_id AND sl.productsorder_id = l.productsorder_id
     WHERE l.registration_state = 'live'
       AND (sl.settled_at IS NOT NULL
            OR EXISTS (SELECT 1 FROM settlement_operations o
                        WHERE o.submission_id = l.submission_id AND l.productsorder_id = ANY (o.members)))
    ON CONFLICT (productsorder_id) DO NOTHING;
  END IF;
END $$;

-- ── constraints after the backfill ────────────────────────────────────────
ALTER TABLE "return_shipments" ALTER COLUMN "registration_id" SET NOT NULL;
ALTER TABLE "return_shipments" DROP CONSTRAINT IF EXISTS "return_shipments_registration_fk";
ALTER TABLE "return_shipments" ADD CONSTRAINT "return_shipments_registration_fk"
  FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id");
ALTER TABLE "return_shipments" DROP CONSTRAINT IF EXISTS "return_shipments_link_fk";
ALTER TABLE "return_shipments" ADD CONSTRAINT "return_shipments_link_fk"
  FOREIGN KEY ("registration_id", "submission_id") REFERENCES "registration_links" ("registration_id", "submission_id");
CREATE INDEX IF NOT EXISTS "return_shipments_registration_idx" ON "return_shipments" ("registration_id");

ALTER TABLE "return_labels" DROP CONSTRAINT IF EXISTS "return_labels_registration_fk";
ALTER TABLE "return_labels" ADD CONSTRAINT "return_labels_registration_fk"
  FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id");

ALTER TABLE "notification_history" DROP CONSTRAINT IF EXISTS "notification_history_registration_fk";
ALTER TABLE "notification_history" ADD CONSTRAINT "notification_history_registration_fk"
  FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id");

ALTER TABLE "receipt_shortfalls" DROP CONSTRAINT IF EXISTS "receipt_shortfalls_registration_fk";
ALTER TABLE "receipt_shortfalls" ADD CONSTRAINT "receipt_shortfalls_registration_fk"
  FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id");
UPDATE "receipt_shortfalls" rs SET "registration_id" = r."id"
  FROM "parcel_registrations" r
 WHERE rs."registration_id" IS NULL AND rs."resolved_at" IS NULL
   AND r."amphora_return_id" = rs."amphora_return_id" AND r."order_id" = rs."order_id";
-- Every OPEN case is a parcel's. NOT VALID: the cutover binds the existing
-- open cases (scripts/cutover-registrations.ts), 0019 validates.
ALTER TABLE "receipt_shortfalls" DROP CONSTRAINT IF EXISTS "receipt_shortfalls_open_bound";
ALTER TABLE "receipt_shortfalls" ADD CONSTRAINT "receipt_shortfalls_open_bound"
  CHECK ("resolved_at" IS NOT NULL OR "registration_id" IS NOT NULL) NOT VALID;

-- ── the physical columns leave the shipment ───────────────────────────────
ALTER TABLE "return_shipments" DROP CONSTRAINT IF EXISTS "return_shipments_self_needs_carrier";
ALTER TABLE "return_shipments" DROP COLUMN IF EXISTS "amphora_return_id";
ALTER TABLE "return_shipments" DROP COLUMN IF EXISTS "amphora_external_id";
ALTER TABLE "return_shipments" DROP COLUMN IF EXISTS "locator";
ALTER TABLE "return_shipments" DROP COLUMN IF EXISTS "carrier";
ALTER TABLE "return_shipments" DROP COLUMN IF EXISTS "carrier_url";
ALTER TABLE "return_shipments" DROP COLUMN IF EXISTS "status";
