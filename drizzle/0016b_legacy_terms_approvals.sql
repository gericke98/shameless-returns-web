-- W4 (plan 2026-12-15 rev 4.2 Q2 = A, rev 4.3 #2/#5/#9, rev 4.6 S1 = A):
-- an operator approves the terms of ONE held legacy basket
-- (scripts/approve-legacy-terms.ts → lib/settlement/legacyTermsApproval.ts).
--
-- Since D4 = A nothing pays a legacy basket that has no approved terms and no
-- evidence. W4 records what admission used to record — an accepted `legacy`
-- submission — with terms Santi STATED, and its authority in its own tables:
--
--   legacy_terms_approvals — one row per basket line: the Shopify return the
--     decision was for (frozen; productsorder.return_id is mutable), the
--     returned value, the stated pay, the line's Stripe funding, who and why.
--     Never `settlement_approvals`: that row means "money only, for a line the
--     reconciliation found settled" and the ledger skips the exchange order
--     and the OPEN gate for it (plan.ts, ledger.ts approvalsAwaitingAdmission).
--   legacy_terms_funding — how a W4 exchange line's funding is allocated to
--     the paid pre-S1 Stripe sessions of its order. A session's budget is
--     amount_total − Σ replacement_funding_decisions − Σ legacy_terms_funding
--     (cancelled W4 submissions included: the money was allocated). Both
--     writers lock the session (pg_advisory_xact_lock) and re-check it.
--
-- S1 = A (Santi, 17 Dec 2026): `submission_lines.carried_cents` — the part of
-- a line's returned value its replacement carries, refunded again if the
-- replacement comes back (db/replacementLines.ts adds the replacement's Stripe
-- funding to it). Explicit terms write returned − pay (each line's pay is its
-- own); a portal agreement writes returned (its pay is shared by weight).
-- Existing rows are backfilled with returned_cents: exactly what the reader
-- computes today, so no persisted value changes.
--
-- NOT in db/schema.ts's `submissionLines` model: Drizzle's explicit column
-- list must never run ahead of the DDL (the PR #38 outage). The new tables are
-- modelled there; nothing existing reads them.
--
-- Sorts after 0016a and before F4's 0017–0027 (F4 reserves those numbers;
-- tests/strayCancelMigration.test.ts runs the whole sequence). Additive but
-- for the backfill, which writes the value already in force. Re-running it is
-- harmless. Applied by hand BEFORE deploy, as one transaction:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0016b_legacy_terms_approvals.sql
-- then checked:
--   SELECT count(*) FROM submission_lines WHERE carried_cents IS DISTINCT FROM returned_cents;  -- 0
--   SELECT to_regclass('legacy_terms_approvals'), to_regclass('legacy_terms_funding');

-- ── S1: the returned value a replacement carries ─────────────────────────
ALTER TABLE "submission_lines" ADD COLUMN IF NOT EXISTS "carried_cents" integer;
UPDATE "submission_lines" SET "carried_cents" = "returned_cents" WHERE "carried_cents" IS NULL;
ALTER TABLE "submission_lines" ALTER COLUMN "carried_cents" SET NOT NULL;
ALTER TABLE "submission_lines" DROP CONSTRAINT IF EXISTS "submission_lines_carried_check";
ALTER TABLE "submission_lines" ADD CONSTRAINT "submission_lines_carried_check"
  CHECK ("carried_cents" >= 0 AND "carried_cents" <= "returned_cents");

-- ── W4: the approval of one basket's terms, per line ─────────────────────
CREATE TABLE IF NOT EXISTS "legacy_terms_approvals" (
  "submission_id" uuid NOT NULL REFERENCES "return_submissions" ("id"),
  "productsorder_id" integer NOT NULL,
  -- The Shopify return the decision was for, frozen.
  "return_id" text NOT NULL CHECK (length(trim("return_id")) > 0),
  "returned_cents" integer NOT NULL CHECK ("returned_cents" >= 0),
  "pay_cents" integer NOT NULL CHECK ("pay_cents" >= 0 AND "pay_cents" <= "returned_cents"),
  -- Σ this line's legacy_terms_funding rows.
  "stripe_funded_cents" integer NOT NULL DEFAULT 0 CHECK ("stripe_funded_cents" >= 0),
  -- The paid sessions the operator named for the basket (sorted): a decision
  -- field, compared on resume; the allocation itself is legacy_terms_funding.
  "stripe_sessions" text[] NOT NULL DEFAULT '{}',
  "approved_by" text NOT NULL CHECK (length(trim("approved_by")) > 0),
  "evidence" text NOT NULL CHECK (length(trim("evidence")) > 0),
  "approved_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("submission_id", "productsorder_id"),
  CONSTRAINT "legacy_terms_approvals_line_fk"
    FOREIGN KEY ("submission_id", "productsorder_id")
    REFERENCES "submission_lines" ("submission_id", "productsorder_id")
);
CREATE INDEX IF NOT EXISTS "legacy_terms_approvals_line_idx" ON "legacy_terms_approvals" ("productsorder_id");

-- ── W4: a line's funding, per paid Stripe session ────────────────────────
CREATE TABLE IF NOT EXISTS "legacy_terms_funding" (
  "submission_id" uuid NOT NULL,
  "productsorder_id" integer NOT NULL,
  "stripe_session_id" text NOT NULL CHECK (length(trim("stripe_session_id")) > 0),
  "session_amount_cents" integer NOT NULL CHECK ("session_amount_cents" > 0),
  "funded_cents" integer NOT NULL CHECK ("funded_cents" > 0),
  "approved_by" text NOT NULL CHECK (length(trim("approved_by")) > 0),
  "evidence" text NOT NULL CHECK (length(trim("evidence")) > 0),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "legacy_terms_funding_approval_fk"
    FOREIGN KEY ("submission_id", "productsorder_id")
    REFERENCES "legacy_terms_approvals" ("submission_id", "productsorder_id"),
  CONSTRAINT "legacy_terms_funding_unique" UNIQUE ("submission_id", "productsorder_id", "stripe_session_id")
);
CREATE INDEX IF NOT EXISTS "legacy_terms_funding_session_idx" ON "legacy_terms_funding" ("stripe_session_id");
