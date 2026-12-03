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
