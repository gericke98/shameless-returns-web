-- F4 SELF wake diagnosis, W2 (coordinator decision, 2026-12-03): lifecycle
-- recovery's SELF wake keys on explicit progress, not on a clock watermark.
--
-- RUNS ONLY INSIDE THE CUTOVER BARRIER, AFTER 0021, AS ONE TRANSACTION:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0022_self_woken_attempt.sql
-- Additive: one nullable column; nothing existing reads or writes it.
--
-- The verified tracking attempt whose wake of this submission's lifecycle has
-- been DELIVERED: set by lib/lifecycle/run.ts `wakeLifecycle` only after
-- Workflow's resumeHook returned (the payload is recorded, or no run holds the
-- token — documented success), by compare-and-set `IS DISTINCT FROM`. A
-- verified attempt of a live SELF shipment whose id differs is a wake still
-- owed: lifecycle recovery delivers it (lib/lifecycle/recovery.ts selfWake).
-- It replaces `decided_at` vs `lifecycle_checked_at` (a clock comparison, which
-- stamped a submission checked before its wake was delivered, and missed an
-- attempt decided during a scan); `lifecycle_checked_at` stays, for the
-- scan's fair rotation only.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "self_woken_attempt_id" uuid
  CONSTRAINT "return_submissions_self_woken_attempt_fk" REFERENCES "tracking_attempts" ("id");
