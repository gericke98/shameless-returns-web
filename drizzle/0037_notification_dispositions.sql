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
--                           kinds keep drizzle/0018's per-kind vocabulary)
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
-- Bound XOR disposed (R1 round 2, P2-1) is a database invariant, whatever
-- writes: two triggers refuse a `notification` disposition of a bound history
-- row, and binding (registration_id set) a disposed one. Each takes the
-- history row's lock (the disposition side explicitly, the binding side by
-- updating it) and then reads the other side in its own statement, so two
-- concurrent writers serialize on that row and the second sees the first
-- (READ COMMITTED: a PL/pgSQL statement takes a fresh snapshot). RG001 is the
-- refusal code every writer maps (assert_true, 0016a).
--
-- Additive: one nullable column with its foreign key, CHECKs widened to the
-- new kind, two triggers. Run as one transaction, after 0036:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0037_notification_dispositions.sql

ALTER TABLE "parcel_dispositions" ADD COLUMN IF NOT EXISTS "notification_order_id" text;

ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_notification_fk";
ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_notification_fk"
  FOREIGN KEY ("notification_order_id") REFERENCES "notification_history" ("order_id");

ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_subject_kind_check";
ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_subject_kind_check"
  CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label', 'notification'));

ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_disposition_check";
-- The FULL per-kind vocabulary (F4 merge Rev 7.1 change 1): drizzle/0018's,
-- restated, plus the notification kind — so a disposition written between
-- 0018 and here (the cutover's `decide`) passes this CHECK unchanged.
ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_disposition_check"
  CHECK (("subject_kind" = 'notification' AND "disposition" = 'unbindable')
      OR ("subject_kind" = 'shopify_return'
          AND "disposition" IN ('never-shipped', 'historical-settled', 'duplicate-record', 'closed-without-refund', 'declined-request'))
      OR ("subject_kind" IN ('amphora_record', 'label')
          AND "disposition" IN ('never-shipped', 'historical-settled', 'duplicate-record', 'closed-return-parcel', 'no-shopify-return')));

-- Exactly one target per kind: a notification disposition names its history
-- row (and only it); any other kind names a discovered subject and no row.
ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_target_check";
ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_target_check"
  CHECK (CASE WHEN "subject_kind" = 'notification'
              THEN "notification_order_id" IS NOT NULL
                   AND "subject_id" = "notification_order_id" AND "order_id" = "notification_order_id"
              ELSE "notification_order_id" IS NULL END);

CREATE OR REPLACE FUNCTION notification_disposition_exclusive() RETURNS trigger AS $$
BEGIN
  IF NEW.subject_kind = 'notification' THEN
    PERFORM 1 FROM notification_history WHERE order_id = NEW.notification_order_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM notification_history
                WHERE order_id = NEW.notification_order_id AND registration_id IS NOT NULL) THEN
      RAISE EXCEPTION 'notification-bound:%', NEW.notification_order_id USING ERRCODE = 'RG001';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "parcel_dispositions_notification_exclusive" ON "parcel_dispositions";
CREATE TRIGGER "parcel_dispositions_notification_exclusive" BEFORE INSERT OR UPDATE ON "parcel_dispositions"
  FOR EACH ROW EXECUTE FUNCTION notification_disposition_exclusive();

CREATE OR REPLACE FUNCTION notification_binding_exclusive() RETURNS trigger AS $$
BEGIN
  IF NEW.registration_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM parcel_dispositions
                  WHERE subject_kind = 'notification' AND notification_order_id = NEW.order_id) THEN
    RAISE EXCEPTION 'history-disposed:%', NEW.order_id USING ERRCODE = 'RG001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "notification_history_binding_exclusive" ON "notification_history";
CREATE TRIGGER "notification_history_binding_exclusive" BEFORE INSERT OR UPDATE OF "registration_id" ON "notification_history"
  FOR EACH ROW EXECUTE FUNCTION notification_binding_exclusive();
