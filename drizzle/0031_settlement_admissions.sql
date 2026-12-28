-- F4 cutover B3 (plan 2026-12-16 R2-2, Rev 3 D2-A): every admission is a
-- recorded fact with its own identity.
--
-- An admission is the guarded commit that takes a submission for settlement
-- and writes its operations (lib/settlement/ledger.ts insertAdmission). Until
-- now nothing recorded WHICH commit admitted what: operations were inserted
-- `ON CONFLICT (scope_key) DO NOTHING`, `admission_seq` also moves on a stock
-- hold, and a submission may be admitted several times (one line now, its
-- sibling later). So a caller that lost the answer to its COMMIT could not
-- tell its own admission from an earlier or a competing one.
--
--   settlement_admissions   one row per committed admission, written by the
--                           SAME statement as the admission's CAS, its
--                           reservations and its operations (it commits with
--                           them or not at all):
--     id             the admission's id, chosen by the caller BEFORE the
--                    commit — so an uncertain commit is resolved by reading
--                    this id back, never by "some operation exists";
--     run_id         the caller's run (an auto-approve run, a dashboard
--                    click, a recovery sweep): the cap counts committed
--                    admissions per run from here, at commit;
--     submission_id, admission_seq   the fence value this admission set;
--     members        the productsorder rows it admitted (goods and money-only);
--     operation_ids  the operations THIS commit inserted (not those an
--                    earlier admission already owned under the same scope).
--
-- Immutable: a fact, never changed or removed.
--
-- Additive: one new table, its index and trigger. Run as one transaction,
-- after 0030:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0031_settlement_admissions.sql

CREATE TABLE IF NOT EXISTS "settlement_admissions" (
  "id" uuid PRIMARY KEY,
  "run_id" uuid NOT NULL,
  "submission_id" uuid NOT NULL REFERENCES "return_submissions" ("id"),
  "admission_seq" integer NOT NULL,
  "members" integer[] NOT NULL,
  "operation_ids" uuid[] NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "settlement_admissions_members_check" CHECK (cardinality("members") > 0),
  CONSTRAINT "settlement_admissions_fence_uq" UNIQUE ("submission_id", "admission_seq")
);

CREATE INDEX IF NOT EXISTS "settlement_admissions_run_idx" ON "settlement_admissions" ("run_id");

CREATE OR REPLACE FUNCTION "settlement_admissions_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'settlement_admissions are immutable (%)', OLD.id;
END $$;
DROP TRIGGER IF EXISTS "settlement_admissions_immutable" ON "settlement_admissions";
CREATE TRIGGER "settlement_admissions_immutable"
  BEFORE UPDATE OR DELETE ON "settlement_admissions" FOR EACH ROW EXECUTE FUNCTION "settlement_admissions_immutable"();
