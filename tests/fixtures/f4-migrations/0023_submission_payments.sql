-- Change-method B1, R3-1 (plan rev 3): `submission_payments` is THE record of
-- which payments fund which submission.
--
-- Until now a submission owned at most one payment (`return_submissions.
-- payment_id`, drizzle/0020 Q1). A method change can add a second one (the
-- top-up of a fee rise, B2). Every payment that funds a submission is a row
-- here, written by the SAME statement that binds it:
--   'original'       the acceptance's payment (lib/server/submissionScope.ts
--                    recordIntent) or a legacy one bound at cutover
--                    (lib/parcels/cutover.ts bindLegacyPayment) — exactly the
--                    row `return_submissions.payment_id` points at, which stays
--                    as the pointer existing readers use;
--   'method_change'  a payment a method change took (B2 adds the FK of
--                    `method_change_id` when it creates `method_changes`).
-- Both cancellation paths read this set (every payment refunded once, by
-- payment id) and both shared-payment checks read it.
--
-- Additive: a new table and its backfill; no existing column or constraint
-- changes. Old code keeps writing `payment_id` only — so this migration ships
-- WITH the code that writes both (deploy order in the B1 report). Run as one
-- transaction:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0023_submission_payments.sql

CREATE TABLE IF NOT EXISTS "submission_payments" (
  "submission_id" uuid NOT NULL,
  "payment_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "role" text NOT NULL,
  "method_change_id" uuid,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("submission_id", "payment_id"),
  -- Bound to the submission's OWN order and a payment OF that order.
  CONSTRAINT "submission_payments_submission_fk"
    FOREIGN KEY ("submission_id", "order_id") REFERENCES "return_submissions" ("id", "order_id"),
  CONSTRAINT "submission_payments_payment_fk"
    FOREIGN KEY ("payment_id", "order_id") REFERENCES "order_payments" ("id", "order_id"),
  CONSTRAINT "submission_payments_role_check" CHECK ("role" IN ('original', 'method_change')),
  -- A method change's payment names its change; an original names none.
  CONSTRAINT "submission_payments_change_check"
    CHECK (("role" = 'method_change') = ("method_change_id" IS NOT NULL))
);
-- One original payment per submission.
CREATE UNIQUE INDEX IF NOT EXISTS "submission_payments_one_original"
  ON "submission_payments" ("submission_id") WHERE "role" = 'original';
CREATE INDEX IF NOT EXISTS "submission_payments_payment_idx" ON "submission_payments" ("payment_id");

-- Backfill: every bound submission's payment is its original.
INSERT INTO "submission_payments" ("submission_id", "payment_id", "order_id", "role")
SELECT s."id", s."payment_id", s."order_id", 'original'
  FROM "return_submissions" s
 WHERE s."payment_id" IS NOT NULL
ON CONFLICT ("submission_id", "payment_id") DO NOTHING;

-- The postcondition, in the same transaction: no pointer without its row.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM return_submissions s
              WHERE s.payment_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM submission_payments sp
                                 WHERE sp.submission_id = s.id AND sp.payment_id = s.payment_id
                                   AND sp.role = 'original')) THEN
    RAISE EXCEPTION '0023: a submission payment_id has no original submission_payments row';
  END IF;
END $$;
