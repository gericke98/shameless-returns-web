-- Who cancelled a submission by hand, and why (cancel-stray plan §3, REV 2/3).
--
-- scripts/cancel-stray-submission.ts cancels an `accepted` submission that
-- never got a Shopify return or a booking (a "stray": main has no `failed`
-- state, so a submit whose returnCreate threw stays accepted). It records the
-- operator (`--by`) and the reason (`--evidence`) on the submission itself.
-- A customer's own cancellation leaves both NULL.
--
-- These are the SAME two columns F4 adds for its audited `failed → cancelled`
-- release (F4 drizzle/0020, `ADD COLUMN IF NOT EXISTS`; sole F4 writer
-- lib/parcels/ops.ts releaseFailed). This file sorts after 0016 and before
-- F4's 0017–0027, so neither sequence is renumbered and F4's 0020 finds the
-- columns already there.
--
-- `assert_true` is F4's guard (F4 drizzle/0018), defined here identically: a
-- non-interactive transaction (Neon's `sql.transaction`, db/drizzle.ts) can
-- only roll back on an error, so a statement that must change exactly N rows
-- asserts it and raises RG001 otherwise. F4's 0018 `CREATE OR REPLACE`s the
-- same body.
--
-- NOT in db/schema.ts: the command uses raw SQL only (the PR #38 outage was a
-- Drizzle column list ahead of its DDL).
--
-- Additive: two nullable columns, one named CHECK that every existing row
-- passes (both NULL), one function. Re-running it is harmless. Applied by hand
-- BEFORE deploy, as one transaction:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0016a_submission_cancel_audit.sql
-- then checked:
--   SELECT column_name FROM information_schema.columns
--    WHERE table_name = 'return_submissions' AND column_name IN ('cancelled_by', 'cancel_evidence');

ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "cancelled_by" text;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "cancel_evidence" text;

-- Both NULL, or both set and non-blank: each holds a character that is not
-- whitespace (tabs and newlines too, which btrim would keep). IS NOT NULL
-- first: a NULL CHECK passes.
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_cancel_audit_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_cancel_audit_check"
  CHECK (
    ("cancelled_by" IS NULL AND "cancel_evidence" IS NULL)
    OR ("cancelled_by" IS NOT NULL AND "cancelled_by" ~ '[^[:space:]]'
        AND "cancel_evidence" IS NOT NULL AND "cancel_evidence" ~ '[^[:space:]]')
  );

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
