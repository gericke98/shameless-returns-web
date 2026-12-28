-- F4 cutover R1-A9 (whole-branch review A9; D4-A, D6-A): recovery examines
-- EVERY eligible item eventually, whether or not the items before it resolve.
--
-- Lifecycle recovery selected its unplanned effects, and the stock-hold
-- observer its holds, `ORDER BY created_at, id LIMIT n`. An item that stays
-- eligible (an incomplete read keeps an effect `dispatched`, a provider is
-- unconfigured, a hold stays `requested`) is selected again every pass, so
-- with n such items ahead of it, item n+1 (a cancellation email, a stock
-- release, a collection ask) is never examined.
--
--   shipment_effects.recovery_examined_at    when lifecycle recovery last
--                                            examined this effect (started its
--                                            executor, or found it waiting for
--                                            configuration);
--   amphora_stock_holds.observed_at          when the hold observer last
--                                            examined this hold (any phase);
--   lifecycle_wakes.recovery_examined_at     when recovery last tried to
--                                            deliver this owed wake.
--
-- The hold observer's re-reads of releases awaiting Amphora's CANCELLED use
-- shipment_effects.recovery_examined_at too (the observer runs inside
-- lifecycle recovery).
--
-- Both are a durable scan position: selection orders by it NULLS FIRST, then
-- created_at, id — least recently examined first, the planned lifecycle's
-- checked-at rotation (return_submissions.last_settle_check_at). They are
-- scheduling data only: no state, guard, send fence or identity reads them.
--
-- Census: none needed — new nullable columns, NULL for every existing
-- row, which sorts first (every existing item is examined before any item
-- examined since). Census query, for the record (any count is valid):
--   SELECT (SELECT count(*) FROM shipment_effects WHERE seq IS NULL) AS unplanned_effects,
--          (SELECT count(*) FROM amphora_stock_holds) AS holds,
--          (SELECT count(*) FROM lifecycle_wakes WHERE delivered_at IS NULL) AS owed_wakes;
--
-- Additive: three nullable columns, two plain indexes. Run as one transaction,
-- after 0035:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0036_recovery_rotation.sql

ALTER TABLE "shipment_effects" ADD COLUMN IF NOT EXISTS "recovery_examined_at" timestamptz;
ALTER TABLE "amphora_stock_holds" ADD COLUMN IF NOT EXISTS "observed_at" timestamptz;
ALTER TABLE "lifecycle_wakes" ADD COLUMN IF NOT EXISTS "recovery_examined_at" timestamptz;

CREATE INDEX IF NOT EXISTS "shipment_effects_recovery_rotation_idx"
  ON "shipment_effects" ("recovery_examined_at" NULLS FIRST, "created_at", "id") WHERE "seq" IS NULL;
CREATE INDEX IF NOT EXISTS "amphora_stock_holds_observed_rotation_idx"
  ON "amphora_stock_holds" ("observed_at" NULLS FIRST, "created_at", "id");
