-- F4-2 + F4-3 rev 3: customer paths, SELF tracking, observation and settlement
-- on registrations (plan f42-plan rev 1 §1–§9, rev 2 R1–R11, rev 3 Q1–Q6,
-- Santi's decisions A1–A4). ONE additive migration for every new column,
-- table, state and constraint of both stages; behaviour lives in the code.
--
-- RUNS ONLY INSIDE THE CUTOVER BARRIER, AFTER 0018 (and 0019), AS ONE
-- TRANSACTION:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0020_customer_paths_and_observation.sql
-- Additive for old code: every new column is nullable or has a default, every
-- widened CHECK accepts what the old code writes. The CHECK that binds
-- existing rows (payment ownership) is preceded by its backfill in this same transaction; the migration fails (and changes
-- nothing) if a row still violates them.

-- ── submissions: payments are an entity (R6, Q1) ──────────────────────────
-- One row per Stripe PaymentIntent the order paid us with. Many submissions
-- may share one (a legacy order payment); each refund obligation is keyed by
-- the payment, so one payment is never refunded twice.
CREATE TABLE IF NOT EXISTS "order_payments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" text NOT NULL,
  "stripe_payment_intent" text NOT NULL,
  -- portal_checkout: written by the paid-acceptance statement (Q1);
  -- legacy_evidence: bound at cutover from a Stripe read and a human decision.
  "provenance" text NOT NULL CHECK ("provenance" IN ('portal_checkout', 'legacy_evidence')),
  "evidence" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "order_payments_intent_uq" UNIQUE ("stripe_payment_intent"),
  CONSTRAINT "order_payments_id_order_uq" UNIQUE ("id", "order_id")
);
CREATE INDEX IF NOT EXISTS "order_payments_order_idx" ON "order_payments" ("order_id");

ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "payment_id" uuid;
-- 'paid' (a payment_id) | 'free' (none, nothing was charged). NULL before acceptance.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "payment_provenance" text;
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_payment_fk";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_payment_fk"
  FOREIGN KEY ("payment_id", "order_id") REFERENCES "order_payments" ("id", "order_id");
CREATE INDEX IF NOT EXISTS "return_submissions_payment_idx" ON "return_submissions" ("payment_id")
  WHERE "payment_id" IS NOT NULL;

-- R5 / Q2: the Checkout session's URL (replay answers it) and the expiry the
-- creation asked Stripe for (created + 23 h, under Stripe's 24 h idempotency
-- retention).
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "stripe_session_url" text;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "stripe_session_expires_at" timestamp with time zone;

-- §6: the audited failed → cancelled release.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "cancelled_by" text;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "cancel_evidence" text;

-- §8 / R2-9: auto-approve's fair rotation over submissions.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "last_settle_check_at" timestamp with time zone;

-- Backfill (Q1): every portal submission that already took a payment owns it.
INSERT INTO "order_payments" ("order_id", "stripe_payment_intent", "provenance", "evidence")
SELECT DISTINCT ON (s."stripe_payment_intent") s."order_id", s."stripe_payment_intent", 'portal_checkout',
       jsonb_build_object('source', 'return_submissions.stripe_payment_intent', 'migration', '0020')
  FROM "return_submissions" s
 WHERE s."stripe_payment_intent" IS NOT NULL AND s."provenance" <> 'legacy'
 ORDER BY s."stripe_payment_intent", s."created_at"
ON CONFLICT ("stripe_payment_intent") DO NOTHING;
UPDATE "return_submissions" s
   SET "payment_id" = p."id", "payment_provenance" = 'paid'
  FROM "order_payments" p
 WHERE p."stripe_payment_intent" = s."stripe_payment_intent" AND p."order_id" = s."order_id"
   AND s."provenance" <> 'legacy' AND s."payment_id" IS NULL;
UPDATE "return_submissions" s SET "payment_provenance" = 'free'
 WHERE s."provenance" <> 'legacy' AND s."payment_id" IS NULL AND s."stripe_charge_cents" = 0
   AND s."state" NOT IN ('awaiting_payment', 'superseded', 'abandoned') AND s."payment_provenance" IS NULL;

ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_payment_provenance_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_payment_provenance_check"
  CHECK ("payment_provenance" IS NULL OR "payment_provenance" IN ('paid', 'free'));
-- 'paid' ⇔ a payment row; 'free' never has one.
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_payment_owned_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_payment_owned_check"
  CHECK (("payment_provenance" IS DISTINCT FROM 'paid' OR "payment_id" IS NOT NULL)
     AND ("payment_provenance" IS DISTINCT FROM 'free' OR "payment_id" IS NULL));
-- Q1: an agreed (non-legacy) submission past payment that was charged owns
-- its payment; a free one has none. Legacy submissions are bound at cutover
-- from evidence (postcondition j), never by this CHECK.
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_paid_has_payment_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_paid_has_payment_check"
  CHECK ("provenance" = 'legacy' OR "state" NOT IN ('processing', 'accepted')
         OR ("stripe_charge_cents" = 0) = ("payment_id" IS NULL));

-- ── tracking attempts: the number's claim outlives the attempt (§3, §8, Q6) ─
-- The number as a carrier knows it: whitespace removed, upper-case (the
-- 17track plan's `same()`). Generated, so no writer can store another spelling.
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "number_key" text
  GENERATED ALWAYS AS (upper(regexp_replace("locator", '\s', '', 'g'))) STORED;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "superseded_by" uuid;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "superseded_at" timestamp with time zone;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "number_released_at" timestamp with time zone;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "number_released_by" text;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "number_release_evidence" text;

ALTER TABLE "tracking_attempts" DROP CONSTRAINT IF EXISTS "tracking_attempts_state_check";
ALTER TABLE "tracking_attempts" ADD CONSTRAINT "tracking_attempts_state_check"
  CHECK ("state" IN ('submitted', 'verified', 'rejected', 'superseded'));
ALTER TABLE "tracking_attempts" DROP CONSTRAINT IF EXISTS "tracking_attempts_superseded_fk";
ALTER TABLE "tracking_attempts" ADD CONSTRAINT "tracking_attempts_superseded_fk"
  FOREIGN KEY ("superseded_by") REFERENCES "tracking_attempts" ("id");
ALTER TABLE "tracking_attempts" DROP CONSTRAINT IF EXISTS "tracking_attempts_superseded_check";
ALTER TABLE "tracking_attempts" ADD CONSTRAINT "tracking_attempts_superseded_check"
  CHECK (("state" = 'superseded') = ("superseded_by" IS NOT NULL AND "superseded_at" IS NOT NULL));
ALTER TABLE "tracking_attempts" DROP CONSTRAINT IF EXISTS "tracking_attempts_release_check";
ALTER TABLE "tracking_attempts" ADD CONSTRAINT "tracking_attempts_release_check"
  CHECK ("number_released_at" IS NULL
         OR ("number_released_by" IS NOT NULL AND "number_release_evidence" IS NOT NULL));
-- Q6: a carrier number belongs to ONE parcel while any attempt holds it
-- verified or superseded, until an operator releases it (registration-ops
-- release-number). Cancellation never changes an attempt.
CREATE UNIQUE INDEX IF NOT EXISTS "tracking_attempts_number_claim_uq"
  ON "tracking_attempts" ("carrier", "number_key")
  WHERE "state" IN ('verified', 'superseded') AND "number_released_at" IS NULL;

-- ── effects: registration-owned, historical, superseded (§1, R7, R8, Q4) ───
ALTER TABLE "shipment_effects" ADD COLUMN IF NOT EXISTS "registration_id" uuid;
ALTER TABLE "shipment_effects" ADD COLUMN IF NOT EXISTS "order_id" text;
ALTER TABLE "shipment_effects" ALTER COLUMN "shipment_id" DROP NOT NULL;
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_registration_fk";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_registration_fk"
  FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id");
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_one_owner_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_one_owner_check"
  CHECK (("shipment_id" IS NULL) <> ("registration_id" IS NULL)
     AND ("registration_id" IS NULL OR ("order_id" IS NOT NULL AND "seq" IS NULL AND "kind" = 'notify')));
CREATE UNIQUE INDEX IF NOT EXISTS "shipment_effects_registration_command_uq"
  ON "shipment_effects" ("registration_id", "command_key") WHERE "registration_id" IS NOT NULL;

ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_state_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_state_check"
  CHECK ("state" IN ('undispatched', 'dispatched', 'confirmed', 'rejected', 'unknown', 'resolved', 'refused',
                     'historical', 'superseded'));
-- R7: an unplanned effect (seq NULL) is dispatched by effectDispatch, which is
-- not tied to a lifecycle generation; a planned one still carries its run's.
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_dispatch_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_dispatch_check"
  CHECK ("state" IN ('undispatched', 'refused', 'historical', 'superseded')
         OR ("claim_token" IS NOT NULL AND "dispatched_at" IS NOT NULL AND "request" IS NOT NULL
             AND ("generation" IS NOT NULL OR "seq" IS NULL)));
-- R8: a historical effect is evidence of a send made before the lifecycle: it
-- was never claimed, never dispatched, and is never claimable (no engine
-- writer matches a state other than undispatched/dispatched/unknown).
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_historical_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_historical_check"
  CHECK ("state" <> 'historical'
         OR ("claim_token" IS NULL AND "dispatched_at" IS NULL AND "generation" IS NULL
             AND "registration_id" IS NOT NULL AND "evidence" IS NOT NULL));
-- R8: a parcel that leaves `live` (cancelled, or superseded by a reissue)
-- never sends the emails it had not sent yet: its undispatched effects become
-- `superseded` in the SAME transaction as the state change — every writer of
-- that change (cancellation, release-failed, reissue, cutover) holds the
-- registration's lock already, and the effect rows are the next level of
-- R3-5. A reissue's new parcel gets its own milestones. Dispatched / unknown
-- ones are untouched: they may have been sent.
CREATE OR REPLACE FUNCTION supersede_parcel_effects() RETURNS trigger AS $$
BEGIN
  UPDATE shipment_effects
     SET state = 'superseded', outcome_at = now(),
         last_error = 'parcel ' || NEW.state
   WHERE registration_id = NEW.id AND state = 'undispatched';
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "parcel_registrations_supersede_effects" ON "parcel_registrations";
CREATE TRIGGER "parcel_registrations_supersede_effects"
  AFTER UPDATE OF "state" ON "parcel_registrations"
  FOR EACH ROW WHEN (OLD."state" = 'live' AND NEW."state" <> 'live')
  EXECUTE FUNCTION supersede_parcel_effects();

CREATE INDEX IF NOT EXISTS "shipment_effects_unplanned_idx"
  ON "shipment_effects" ("created_at") WHERE "seq" IS NULL AND "state" IN ('undispatched', 'dispatched');

-- ── registrations: observation freshness and exceptions (§7, R1) ──────────
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "fact_version" integer NOT NULL DEFAULT 0;
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "refreshed_at" timestamp with time zone;
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "status_exception" text;
-- D1: a non-exception Amphora status outside the rank (e.g. CANCELLED) is
-- evidence, never only a log line: stored here beside the rank (cleared by a
-- later ranked read) with an investigation `provider_status` and an alert.
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "provider_status" text;
-- D6: Amphora's `time_received` as last stored by the refresh — the gate's
-- grace anchor is a STORED fact, never the raw provider record.
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "received_at" timestamp with time zone;
CREATE INDEX IF NOT EXISTS "parcel_registrations_refresh_idx"
  ON "parcel_registrations" ("refreshed_at" NULLS FIRST, "id")
  WHERE "state" = 'live' AND "amphora_return_id" IS NOT NULL;

-- ── investigations: new causes (§7 terminal conflict, §8 stall, D1 provider status, D2 no carrier) ─
ALTER TABLE "parcel_investigations" DROP CONSTRAINT IF EXISTS "parcel_investigations_cause_check";
ALTER TABLE "parcel_investigations" ADD CONSTRAINT "parcel_investigations_cause_check" CHECK ("cause" IN (
    'unreadable_count', 'closed_in_shopify_with_payable_lines', 'non_open_shopify_return',
    'no_registration_record', 'not_counted', 'not_in_warehouse', 'awaiting_registration',
    'unreadable_shopify_read', 'missing_return_identity', 'admission_refused',
    'stalled_before_receipt', 'terminal_conflict', 'provider_status', 'no_carrier_assigned',
    -- T9: the gate's remaining non-wait holds, each its own typed cause.
    'status_exception', 'rejected_by_warehouse', 'no_receipt_time',
    -- F2 (Codex whole-branch review): a live parcel with no stored Amphora return.
    'no_amphora_link'));

-- ── notification history: the human binding to a registration (R8, Q4) ───
ALTER TABLE "notification_history" ADD COLUMN IF NOT EXISTS "bound_by" text;
ALTER TABLE "notification_history" ADD COLUMN IF NOT EXISTS "bound_at" timestamp with time zone;
ALTER TABLE "notification_history" DROP CONSTRAINT IF EXISTS "notification_history_bound_check";
ALTER TABLE "notification_history" ADD CONSTRAINT "notification_history_bound_check"
  CHECK (("bound_by" IS NULL) = ("bound_at" IS NULL)
     AND ("bound_by" IS NULL OR "registration_id" IS NOT NULL));

-- ── cutover: legacy payment ownership from evidence (Q1, T10) ────────────
-- The cutover reads each order's frozen PaymentIntent at Stripe, BY ID, and
-- stores the read write-once as evidence like every other provider read.
ALTER TABLE "cutover_evidence" DROP CONSTRAINT IF EXISTS "cutover_evidence_subject_kind_check";
ALTER TABLE "cutover_evidence" ADD CONSTRAINT "cutover_evidence_subject_kind_check"
  CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label', 'order_returns', 'stripe_payment'));
-- A legacy submission's payment is a human decision on the census sheet's
-- `payment` column: who bound it, and the evidence they bound it on (the
-- Stripe read, or the evidenced no-payment). Portal submissions own theirs
-- through the paid-acceptance statement and leave these NULL.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "payment_bound_by" text;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "payment_evidence" jsonb;
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_payment_bound_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_payment_bound_check"
  CHECK (("payment_bound_by" IS NULL) = ("payment_evidence" IS NULL)
     AND ("payment_bound_by" IS NULL OR "payment_provenance" IS NOT NULL));
