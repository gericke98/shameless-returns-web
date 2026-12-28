-- F4: one durable lifecycle per submission (plan 2026-11-27-f4-return-lifecycle-plan.md,
-- rev 4 R1–R4 + rev 5 D3 + F4-1 breakdown B1–B3).
--
-- A return's physical journey stops being stored once per ORDER (orders.locator
-- & co., which a second return on the same order silently reused — #310828) and
-- becomes one shipment per SUBMISSION, with one row per EXTERNAL EFFECT the
-- lifecycle performs for it. The effect row, written before the call, is what
-- makes a provider call happen at most once: Workflow re-runs a step after a
-- crash, and a step that finds its effect `dispatched` with no outcome never
-- sends again — it reconciles from provider evidence or becomes `unknown` for a
-- human (scripts/resolve-effect.ts).
--
-- Submission states gain `processing` (paid or free, intent recorded, Shopify
-- return not yet created) and `failed` (the lifecycle refused; a human decides).
-- `accepted` is now written only together with the Shopify return.
--
-- A line has ONE holder (F4-1 T9.1): each `submission_lines` row carries its
-- submission's state (`submission_state`), kept equal to it by a cascading
-- foreign key on (submission_id, state), and a partial UNIQUE allows one row
-- per productsorder line among the submissions that hold their lines
-- (awaiting_payment, processing, accepted, failed — lib/submissionStates.ts
-- HOLDS_LINES). The database refuses a second holder for every writer.
--
-- NOT additive, NOT safe for old code (T9 plan rev 2, R1-3): `submission_state`
-- is NOT NULL, so the pre-F4 proposal and legacy inserts, which do not write
-- it, fail with 23502 once this has run. It therefore runs ONLY inside the
-- cutover barrier (Vercel project paused, every writer drained, the
-- duplicate-holder checks re-run and empty), as ONE transaction, and the F4
-- build is deployed before writers come back:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0017_return_lifecycle.sql
-- Proceed only on exit 0 AND the information_schema / pg_indexes verification.
-- The two UNIQUEs on existing data were checked on prod 2026-12-01 (0 duplicate
-- (order_id, line_item)); the one-holder check is cutover steps 2 and 4.
-- Applied by hand; re-running it is harmless.

-- ── return_submissions ────────────────────────────────────────────────────
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_state_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_state_check"
  CHECK ("state" IN ('awaiting_payment', 'processing', 'accepted', 'failed', 'superseded',
                     'abandoned', 'cancelled', 'reconciled', 'voided'));

ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "processing_at" timestamp with time zone;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "failed_at" timestamp with time zone;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "failed_reason" text;
-- The Shopify return this submission created (written with `accepted`).
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "shopify_return_id" text;
-- R6: the client's submit command (F4-2 writes it; the UNIQUE is here).
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "command_id" uuid;
-- R1: the run that owns the lifecycle, and the generation it was started for.
-- Every (re)start is a compare-and-set on the generation; the hook token is
-- `submission:<id>:g<generation>`.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "lifecycle_generation" integer NOT NULL DEFAULT 0;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "workflow_run_id" text;
-- T7 §5: lifecycle recovery's fair rotation. Stamped each time recovery checks
-- the submission, and recovery scans oldest-checked first, so submissions it
-- can only skip (a SELF run waiting for tracking) never monopolise the scan.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "lifecycle_checked_at" timestamp with time zone;

ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_processing_at_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_processing_at_check"
  CHECK ("state" <> 'processing' OR "processing_at" IS NOT NULL);
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_failed_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_failed_check"
  CHECK ("state" <> 'failed' OR ("failed_at" IS NOT NULL AND "failed_reason" IS NOT NULL));

-- Ownership is a constraint, not a convention: a shipment names (submission, order).
CREATE UNIQUE INDEX IF NOT EXISTS "return_submissions_id_order_uq"
  ON "return_submissions" ("id", "order_id");
CREATE UNIQUE INDEX IF NOT EXISTS "return_submissions_command_uq"
  ON "return_submissions" ("order_id", "command_id") WHERE "command_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "return_submissions_processing_idx"
  ON "return_submissions" ("processing_at") WHERE "state" = 'processing';
-- T9.1: the target of submission_lines' state foreign key (below).
CREATE UNIQUE INDEX IF NOT EXISTS "return_submissions_id_state_uq"
  ON "return_submissions" ("id", "state");

-- ── submission_lines: one holder per productsorder line (T9.1) ────────────
-- `submission_state` is its submission's state, never written apart from it:
-- every insert writes the state the submission row has (the proposal from
-- `ins RETURNING state`, the legacy recorders likewise), and the foreign key
-- carries every later state change to the lines (ON UPDATE CASCADE runs at the
-- end of the statement that changed the submission). So the partial UNIQUE
-- below sees exactly which submissions hold their lines.
ALTER TABLE "submission_lines" ADD COLUMN IF NOT EXISTS "submission_state" text;
UPDATE "submission_lines" sl SET "submission_state" = s."state"
  FROM "return_submissions" s
 WHERE s."id" = sl."submission_id" AND sl."submission_state" IS DISTINCT FROM s."state";
ALTER TABLE "submission_lines" ALTER COLUMN "submission_state" SET NOT NULL;
ALTER TABLE "submission_lines" DROP CONSTRAINT IF EXISTS "submission_lines_state_fk";
ALTER TABLE "submission_lines" ADD CONSTRAINT "submission_lines_state_fk"
  FOREIGN KEY ("submission_id", "submission_state") REFERENCES "return_submissions" ("id", "state")
  ON UPDATE CASCADE ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS "submission_lines_one_holder"
  ON "submission_lines" ("productsorder_id")
  WHERE "submission_state" IN ('awaiting_payment', 'processing', 'accepted', 'failed');
-- T9.5: the SKU the agreement check resolved, frozen when the Shopify return is
-- confirmed (the only SKU Amphora is ever sent).
ALTER TABLE "submission_lines" ADD COLUMN IF NOT EXISTS "sku" text;
-- T9.6: the replacement's title, agreement data written at proposal (the
-- exchange block of the customer's email).
ALTER TABLE "submission_lines" ADD COLUMN IF NOT EXISTS "new_variant_title" text;

-- ── return_shipments: the physical return of ONE submission ───────────────
CREATE TABLE IF NOT EXISTS "return_shipments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "submission_id" uuid NOT NULL UNIQUE,
  "order_id" text NOT NULL,
  "method" text NOT NULL CHECK ("method" IN ('CORREOS', 'AMPHORA', 'SELF')),
  -- Outcome, written only from effect outcomes (field authority: plan §D).
  "amphora_return_id" text UNIQUE,
  -- = submission_id for every booking made by the lifecycle.
  "amphora_external_id" text UNIQUE,
  "locator" text,
  "carrier" text,
  "carrier_url" text,
  "status" text,
  "last_tracking_key" text,
  "last_tracking_locator" text,
  "cancelled_at" timestamp with time zone,
  -- T9.5 (R1-7): the sender and parcel the agreement check verified, frozen
  -- with the Shopify return; the Correos label is built from this alone.
  "booking" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "return_shipments_submission_fk"
    FOREIGN KEY ("submission_id", "order_id") REFERENCES "return_submissions" ("id", "order_id"),
  CONSTRAINT "return_shipments_self_needs_carrier"
    CHECK ("method" <> 'SELF' OR "locator" IS NULL OR "carrier" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "return_shipments_order_idx" ON "return_shipments" ("order_id");

-- ── shipment_effects: one row per external call (R3) ──────────────────────
-- undispatched → dispatched → confirmed | rejected | unknown → resolved,
-- and undispatched → refused (T7 §1b: OUR prerequisite failed before anything
-- was claimed — never dispatched; also a claim guard that withheld it, §1d).
-- `command_key` distinguishes repeatable kinds (notify templates, an approve
-- per tracking attempt). `generation` + `claim_token` are the dispatch fence:
-- only the claim that moved the row to `dispatched` may write its outcome.
CREATE TABLE IF NOT EXISTS "shipment_effects" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "shipment_id" uuid NOT NULL REFERENCES "return_shipments" ("id"),
  "kind" text NOT NULL
    CHECK ("kind" IN ('shopify_return', 'correos_label', 'amphora_create', 'amphora_approve', 'notify')),
  "command_key" text NOT NULL DEFAULT '',
  -- The lane's plan, in order, written at intent (lib/lifecycle/lanes.ts).
  -- NULL for effects the run creates when it decides to (a SELF reminder, an
  -- approval per verified tracking attempt).
  "seq" smallint CHECK ("seq" > 0),
  "state" text NOT NULL DEFAULT 'undispatched'
    CHECK ("state" IN ('undispatched', 'dispatched', 'confirmed', 'rejected', 'unknown', 'resolved', 'refused')),
  "generation" integer,
  "claim_token" uuid,
  "request" jsonb,
  "external_id" text,
  "evidence" jsonb,
  -- D3: set while still undispatched when the service is not configured.
  "last_error" text,
  "resolution" text CHECK ("resolution" IN ('confirmed', 'rejected', 'redispatch')),
  "resolved_by" text,
  -- T9.3 (R1-4): one id per operator decision (scripts/resolve-effect.ts). An
  -- adoption and a contradicted adoption are fenced by it, so a stale actor
  -- can never apply or refuse a newer decision.
  "resolution_id" uuid,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "dispatched_at" timestamp with time zone,
  "outcome_at" timestamp with time zone,
  "resolved_at" timestamp with time zone,
  -- T7 §1c: the confirmation's domain writes (`onConfirmed`) landed. Set in the
  -- same transaction as `confirmed`; NULL after an operator's `--confirmed`
  -- until the next run applies it (adoptResolved), whatever the plan position.
  "applied_at" timestamp with time zone,
  CONSTRAINT "shipment_effects_command_uq" UNIQUE ("shipment_id", "kind", "command_key"),
  CONSTRAINT "shipment_effects_dispatch_check"
    CHECK ("state" IN ('undispatched', 'refused') OR ("claim_token" IS NOT NULL AND "dispatched_at" IS NOT NULL
                                        AND "request" IS NOT NULL AND "generation" IS NOT NULL)),
  CONSTRAINT "shipment_effects_outcome_check"
    CHECK ("state" IN ('undispatched', 'dispatched') OR "outcome_at" IS NOT NULL),
  CONSTRAINT "shipment_effects_resolved_check"
    CHECK ("state" <> 'resolved' OR ("resolution" IS NOT NULL AND "resolved_by" IS NOT NULL
                                     AND "resolved_at" IS NOT NULL)),
  CONSTRAINT "shipment_effects_applied_check"
    CHECK ("applied_at" IS NULL OR "state" IN ('confirmed', 'resolved'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "shipment_effects_seq_uq"
  ON "shipment_effects" ("shipment_id", "seq") WHERE "seq" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "shipment_effects_open_idx"
  ON "shipment_effects" ("shipment_id") WHERE "state" NOT IN ('confirmed', 'rejected', 'resolved');

-- ── tracking_attempts: each SELF tracking submit (R4) ─────────────────────
CREATE TABLE IF NOT EXISTS "tracking_attempts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "shipment_id" uuid NOT NULL REFERENCES "return_shipments" ("id"),
  "locator" text NOT NULL,
  "carrier" text NOT NULL,
  "carrier_url" text NOT NULL,
  "state" text NOT NULL DEFAULT 'submitted' CHECK ("state" IN ('submitted', 'verified', 'rejected')),
  "decided_by" text,
  "submitted_at" timestamp with time zone NOT NULL DEFAULT now(),
  "decided_at" timestamp with time zone,
  CONSTRAINT "tracking_attempts_decided_check"
    CHECK ("state" = 'submitted' OR ("decided_by" IS NOT NULL AND "decided_at" IS NOT NULL))
);
-- At most one attempt under review or accepted per shipment.
CREATE UNIQUE INDEX IF NOT EXISTS "tracking_attempts_one_open"
  ON "tracking_attempts" ("shipment_id") WHERE "state" IN ('submitted', 'verified');

-- ── labels belong to a shipment (NULL only for pre-F4 rows) ───────────────
ALTER TABLE "return_labels" ADD COLUMN IF NOT EXISTS "shipment_id" uuid REFERENCES "return_shipments" ("id");

-- ── atomic lookup snapshot (plan §B): one row per Shopify line item ───────
CREATE UNIQUE INDEX IF NOT EXISTS "productsorder_order_line_uq"
  ON "productsorder" ("order_id", "line_item");
