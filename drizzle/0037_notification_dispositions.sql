-- F4 cutover Rev 4 (whole-branch review A7, remainder; Santi 17 Dec: B): an
-- audited disposition for a historical notification that cannot be bound.
--
-- `notification_history` (drizzle/0018, one row per order: its primary key
-- `order_id` is the row's id) holds what the legacy code last told the
-- customer. A mapped key (lib/parcels/cutover.ts LEGACY_TRACKING_KEYS) is bound
-- by a person to the ONE parcel it was about (`registration-ops bind`), which
-- plans its `historical` effect and so suppresses a duplicate email. A row
-- that cannot be bound to any parcel was, until now, only an ops item: its
-- suppression was lost without any record of who decided that, or why.
--
-- It now gets a `parcel_dispositions` row of a new kind `notification`:
--   subject_kind            'notification'
--   notification_order_id   the history row it disposes (FK, NOT NULL for
--                           this kind and NULL for every other kind: exactly
--                           one target per kind)
--   subject_id              that same id, so the existing UNIQUE
--                           (subject_kind, subject_id) refuses a second
--                           disposition of the row
--   disposition             'unbindable' (only for this kind; the other
--                           kinds keep their three values)
--   decided_by, decided_at, evidence   who decided, when, why and on what.
-- Postcondition l (lib/parcels/cutover.ts) and the activation gate count an
-- unbound mapped notification as resolved only through such a row.
--
-- Census: none needed — no existing row is of the new kind, and every
-- existing row satisfies the new CHECKs (its kind and disposition are among
-- the old values, its new column NULL). Census query, for the record (any
-- count is valid):
--   SELECT subject_kind, disposition, count(*) FROM parcel_dispositions GROUP BY 1, 2;
--
-- Additive: one nullable column with its foreign key, CHECKs widened to the
-- new kind. Run as one transaction, after 0036:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0037_notification_dispositions.sql

ALTER TABLE "parcel_dispositions" ADD COLUMN IF NOT EXISTS "notification_order_id" text;

ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_notification_fk";
ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_notification_fk"
  FOREIGN KEY ("notification_order_id") REFERENCES "notification_history" ("order_id");

ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_subject_kind_check";
ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_subject_kind_check"
  CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label', 'notification'));

ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_disposition_check";
ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_disposition_check"
  CHECK (("subject_kind" = 'notification' AND "disposition" = 'unbindable')
      OR ("subject_kind" <> 'notification' AND "disposition" IN ('never-shipped', 'historical-settled', 'duplicate-record')));

-- Exactly one target per kind: a notification disposition names its history
-- row (and only it); any other kind names a discovered subject and no row.
ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_target_check";
ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_target_check"
  CHECK (CASE WHEN "subject_kind" = 'notification'
              THEN "notification_order_id" IS NOT NULL
                   AND "subject_id" = "notification_order_id" AND "order_id" = "notification_order_id"
              ELSE "notification_order_id" IS NULL END);
