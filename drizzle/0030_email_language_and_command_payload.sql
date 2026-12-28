-- F4 cutover B2 (plan 2026-12-16 Rev 3, D11-A and D12-A): who decides the
-- language of a customer's email, and what a submit command asked for.
--
-- D11-A. The email language is the OWNER's, decided once and never changed:
--
--   return_submissions.email_locale       'es' | 'en', written by the SAME
--                                          insert that saves the agreement
--                                          (lib/server/submissionScope.ts
--                                          proposeSubmission): negotiated from
--                                          the customer's request at submit.
--   parcel_registrations.email_locale     'es' | 'en', the parcel's own
--                                          decision, for the emails a parcel
--                                          sends (milestones, incidents, the
--                                          collection-booked notice, the
--                                          label resend). A parcel may carry
--                                          several submissions, so it never
--                                          derives a language from them: its
--                                          OWNER decides at creation —
--                                          the lifecycle copies its one
--                                          submission's (lib/lifecycle/
--                                          intent.ts), a reissue keeps the
--                                          superseded parcel's, a legacy
--                                          parcel takes the census rule below.
--   *.email_locale_basis                  why that language, as data:
--     'request'       negotiated from the customer's request (submissions);
--     'submission'    copied from the parcel's owning submission (parcels);
--     'order-record'  census: the order's stored `orders.locale`, the language
--                     every email of that order has been sent in until now;
--     'no-record'     census: the order stores no language. Spanish is
--                     recorded — what every email of that order has been sent
--                     in until now (readEmailLocale's fallback) — and the
--                     basis says it was never the customer's stated choice.
--
--   Both columns are NOT NULL and immutable (trigger below): no reader ever
--   falls back to a default. Effect requests already frozen (shipment_effects
--   .request.locale) and a method change's frozen Checkout intent keep the
--   language they were created with: nothing here rewrites them.
--
-- D12-A. return_submissions.command_payload: the canonical original request
--   of the portal submit command (`{"v":1,"method":…,"payout":…}`), stored by
--   the same guarded proposal insert as `command_id`, immutable. A replay of
--   the command is compared with it — never with routing, fees or the window
--   recomputed at replay time. CHECK: a command id always has its payload. No
--   production row has a command id before this deploy (drizzle/0017 ships in
--   the same cutover), so the CHECK validates over existing data; a database
--   that already holds commands without a payload fails here, loudly.
--
-- Additive: new columns, filled by the census in this same transaction, then
-- NOT NULL. DEPLOY ORDER: apply in the cutover pause, after 0029 and BEFORE the
-- deploy that ships this code (every insert names the new columns). Run as one
-- transaction:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0030_email_language_and_command_payload.sql

ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "email_locale" text;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "email_locale_basis" text;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "command_payload" jsonb;
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "email_locale" text;
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "email_locale_basis" text;

-- The census: every existing row takes its order's stored language.
UPDATE "return_submissions" s
   SET "email_locale" = c.locale, "email_locale_basis" = c.basis
  FROM (SELECT x.id,
               CASE WHEN o.locale IN ('es', 'en') THEN o.locale ELSE 'es' END AS locale,
               CASE WHEN o.locale IN ('es', 'en') THEN 'order-record' ELSE 'no-record' END AS basis
          FROM "return_submissions" x LEFT JOIN "orders" o ON o.id = x.order_id) c
 WHERE c.id = s.id AND s."email_locale" IS NULL;

UPDATE "parcel_registrations" r
   SET "email_locale" = c.locale, "email_locale_basis" = c.basis
  FROM (SELECT x.id,
               CASE WHEN o.locale IN ('es', 'en') THEN o.locale ELSE 'es' END AS locale,
               CASE WHEN o.locale IN ('es', 'en') THEN 'order-record' ELSE 'no-record' END AS basis
          FROM "parcel_registrations" x LEFT JOIN "orders" o ON o.id = x.order_id) c
 WHERE c.id = r.id AND r."email_locale" IS NULL;

ALTER TABLE "return_submissions" ALTER COLUMN "email_locale" SET NOT NULL;
ALTER TABLE "return_submissions" ALTER COLUMN "email_locale_basis" SET NOT NULL;
ALTER TABLE "parcel_registrations" ALTER COLUMN "email_locale" SET NOT NULL;
ALTER TABLE "parcel_registrations" ALTER COLUMN "email_locale_basis" SET NOT NULL;

ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_email_locale_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_email_locale_check"
  CHECK ("email_locale" IN ('es', 'en'));
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_email_locale_basis_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_email_locale_basis_check"
  CHECK ("email_locale_basis" IN ('request', 'order-record', 'no-record'));
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_command_payload_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_command_payload_check"
  CHECK (("command_id" IS NULL) = ("command_payload" IS NULL)
         AND ("command_payload" IS NULL OR jsonb_typeof("command_payload") = 'object'));

ALTER TABLE "parcel_registrations" DROP CONSTRAINT IF EXISTS "parcel_registrations_email_locale_check";
ALTER TABLE "parcel_registrations" ADD CONSTRAINT "parcel_registrations_email_locale_check"
  CHECK ("email_locale" IN ('es', 'en'));
ALTER TABLE "parcel_registrations" DROP CONSTRAINT IF EXISTS "parcel_registrations_email_locale_basis_check";
ALTER TABLE "parcel_registrations" ADD CONSTRAINT "parcel_registrations_email_locale_basis_check"
  CHECK ("email_locale_basis" IN ('submission', 'order-record', 'no-record'));

-- Decided once: the language (and a submit command's payload) never change.
CREATE OR REPLACE FUNCTION "email_language_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."email_locale" IS DISTINCT FROM OLD."email_locale"
     OR NEW."email_locale_basis" IS DISTINCT FROM OLD."email_locale_basis" THEN
    RAISE EXCEPTION '%: the email language of % is decided once (% %, not % %)', TG_TABLE_NAME, OLD.id,
      OLD."email_locale", OLD."email_locale_basis", NEW."email_locale", NEW."email_locale_basis"
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION "command_payload_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."command_payload" IS DISTINCT FROM OLD."command_payload" THEN
    RAISE EXCEPTION 'return_submissions: the command payload of % is stored once', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS "return_submissions_email_language_immutable" ON "return_submissions";
CREATE TRIGGER "return_submissions_email_language_immutable"
  BEFORE UPDATE OF "email_locale", "email_locale_basis" ON "return_submissions"
  FOR EACH ROW EXECUTE FUNCTION "email_language_immutable"();
DROP TRIGGER IF EXISTS "return_submissions_command_payload_immutable" ON "return_submissions";
CREATE TRIGGER "return_submissions_command_payload_immutable"
  BEFORE UPDATE OF "command_payload" ON "return_submissions"
  FOR EACH ROW EXECUTE FUNCTION "command_payload_immutable"();
DROP TRIGGER IF EXISTS "parcel_registrations_email_language_immutable" ON "parcel_registrations";
CREATE TRIGGER "parcel_registrations_email_language_immutable"
  BEFORE UPDATE OF "email_locale", "email_locale_basis" ON "parcel_registrations"
  FOR EACH ROW EXECUTE FUNCTION "email_language_immutable"();
