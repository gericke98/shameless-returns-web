-- F4 cutover R1-A2 (whole-branch review A2; R2-2, D2-A): a capped run's
-- capacity is a set of uniquely constrained SLOTS, not a count read at commit.
--
-- drizzle/0031 counts a run's committed admissions inside the guarded commit.
-- Under READ COMMITTED that count cannot see an admission whose transaction
-- is still in flight: if a commit's answer is lost BEFORE the server finished
-- it, a read-back finds no record, and a second admission of the same run
-- also counts zero — both commit past a cap of one.
--
--   run_slot  the slot of the run this admission spends, 1..run_cap, chosen
--             by the caller BEFORE the commit. A slot whose commit's outcome
--             is unknown stays spent by the caller (never handed to another
--             admission); the unique index below makes Postgres itself wait
--             for an in-flight holder of the same slot and refuse the second.
--   run_cap   the run's cap, recorded with the slot: run_slot ≤ run_cap.
--
-- Uncapped admissions (dashboard, recovery, reconcile-legacy) carry neither.
--
-- Census: settlement_admissions is created by 0031 in the same cutover pause,
-- so it holds no capped admission yet; every existing row (if any) is
-- uncapped and stays NULL/NULL. Census query (expected 0 before this file):
--   SELECT count(*) FROM settlement_admissions;
--
-- Additive: two nullable columns, a CHECK every existing row passes, a unique
-- index over (run_id, run_slot) that NULL slots never collide in. The
-- immutability trigger of 0031 is untouched. Run as one transaction, after
-- 0034:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0035_admission_run_slots.sql

ALTER TABLE "settlement_admissions" ADD COLUMN IF NOT EXISTS "run_slot" integer;
ALTER TABLE "settlement_admissions" ADD COLUMN IF NOT EXISTS "run_cap" integer;

ALTER TABLE "settlement_admissions" DROP CONSTRAINT IF EXISTS "settlement_admissions_run_slot_check";
ALTER TABLE "settlement_admissions" ADD CONSTRAINT "settlement_admissions_run_slot_check"
  CHECK ((("run_slot" IS NULL) = ("run_cap" IS NULL))
         AND ("run_slot" IS NULL OR ("run_cap" >= 1 AND "run_slot" BETWEEN 1 AND "run_cap")));

CREATE UNIQUE INDEX IF NOT EXISTS "settlement_admissions_run_slot_uq"
  ON "settlement_admissions" ("run_id", "run_slot");
