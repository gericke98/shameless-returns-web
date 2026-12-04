-- 17track tracking verification (plan t17 rev 4, R4-7 + R4-8): ONE identity for
-- a carrier number, and the attempt columns the automatic re-check needs.
--
-- RUNS ONLY INSIDE THE CUTOVER BARRIER, AFTER 0020, AS ONE TRANSACTION:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0021_track17_auto_check.sql
-- Fails, changing nothing, if two attempts that claim a number would collide
-- under the new key: the census decides those by hand before it is re-run.

-- ── R4-7: the number's identity is its canonical form ─────────────────────
-- upper-case, every character outside ASCII [A-Za-z0-9] removed — exactly
-- lib/trackingNumber.ts `canonicalTrackingNumber` (the class is ASCII-only, so
-- the two are identical by construction). 0020's `\s` kept NBSP, U+FEFF and
-- U+200B, so one number could hold two claims (Codex t17 r4 P1).
SELECT assert_true(
  NOT EXISTS (
    SELECT 1 FROM "tracking_attempts"
     WHERE "state" IN ('verified', 'superseded') AND "number_released_at" IS NULL
     GROUP BY "carrier", upper(regexp_replace("locator", '[^A-Za-z0-9]', '', 'g'))
    HAVING count(*) > 1),
  '0021: two attempts claim the same carrier number under the canonical key; the census decides them first');

-- A generated column's expression cannot be altered in PostgreSQL 16: drop it
-- (its claim index goes with it) and add it back, then rebuild the index.
ALTER TABLE "tracking_attempts" DROP COLUMN IF EXISTS "number_key";
ALTER TABLE "tracking_attempts" ADD COLUMN "number_key" text
  GENERATED ALWAYS AS (upper(regexp_replace("locator", '[^A-Za-z0-9]', '', 'g'))) STORED;
ALTER TABLE "tracking_attempts" DROP CONSTRAINT IF EXISTS "tracking_attempts_number_key_check";
ALTER TABLE "tracking_attempts" ADD CONSTRAINT "tracking_attempts_number_key_check"
  CHECK ("number_key" ~ '^[A-Z0-9]+$');
-- Q6 unchanged: a carrier number belongs to ONE parcel while any attempt holds
-- it verified or superseded, until an operator releases it.
CREATE UNIQUE INDEX IF NOT EXISTS "tracking_attempts_number_claim_uq"
  ON "tracking_attempts" ("carrier", "number_key")
  WHERE "state" IN ('verified', 'superseded') AND "number_released_at" IS NULL;

-- ── R4-2: the automatic re-check's columns, on the attempt ────────────────
-- F4's four states stay the only decision; these say who is checking a
-- `submitted` attempt and what was seen. A 17track verification is
-- `decided_by = 'carrier:track17'` (the existing convention).
-- The portal option the customer picked (lib/carriers `id`), explicit — never
-- re-derived from `carrier` (the Amphora code, unchanged).
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "carrier_option" text;
-- TRUE while the 17track cron owns the attempt (set at submit only when the
-- option has a proven key AND the token was configured); every decision and
-- every handoff to ops sets it FALSE in the same statement as its alert.
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "auto_check" boolean NOT NULL DEFAULT false;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "auto_until" timestamp with time zone;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "registered_at" timestamp with time zone;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "last_check_at" timestamp with time zone;
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "last_verdict" text;
-- The correlated 17track item the verification was decided on, frozen.
ALTER TABLE "tracking_attempts" ADD COLUMN IF NOT EXISTS "evidence" jsonb;
ALTER TABLE "tracking_attempts" DROP CONSTRAINT IF EXISTS "tracking_attempts_auto_check_check";
ALTER TABLE "tracking_attempts" ADD CONSTRAINT "tracking_attempts_auto_check_check"
  CHECK (NOT "auto_check" OR "auto_until" IS NOT NULL);
-- The cron's due set: oldest-checked first, never-checked before any.
CREATE INDEX IF NOT EXISTS "tracking_attempts_auto_check_idx"
  ON "tracking_attempts" ("last_check_at" NULLS FIRST)
  WHERE "auto_check" AND "state" = 'submitted';
