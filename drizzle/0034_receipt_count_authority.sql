-- F4 cutover R1-A1 (whole-branch review A1; M6, R2-3, D3-A): the CURRENT
-- validity of a parcel's receipt count, recorded apart from the last count
-- that was ever read.
--
-- `received_items` is the last count Amphora gave as FINISHED and readable.
-- Until now nothing recorded whether the LATEST authoritative read still
-- carried a count: a fresh FINISHED read with an empty or malformed `items`
-- list (M6: `unreadable_count`) wrote nothing, so `received_items` kept the
-- older positive count and coverage paid from it.
--
--   count_state   what the latest read whose status was written (D6: a stale
--                 or conflicting read decides nothing) says about the count:
--                   counted           a readable FINISHED count — the one
--                                     state that authorizes a reservation;
--                   not_counted       in the warehouse, count not finished;
--                   not_in_warehouse  the read's status is not a warehouse
--                                     status (an exception, out of rank, …);
--                   unreadable_count  FINISHED with no usable count (empty
--                                     list, a line with no SKU, a count that
--                                     does not parse).
--                 NULL only while no authoritative read was ever written.
--   count_detail  the read's reason for a non-counted state (audit).
--
-- `received_items` stays as the audit of the last real count; only
-- `count_state = 'counted'` makes it current authority: coverage
-- (lib/parcels/receipt.ts coverageSql — the gate, the dry projection, the
-- prepare and the locked admission CAS all read it) and, below, the
-- reservation trigger: no non-historical reservation spends units of a parcel
-- whose current count is not `counted`.
--
-- Census (existing rows): every row with a stored count got it from a counted
-- read (the only writer, lib/parcels/refresh.ts), so it is `counted`; rows
-- without one stay NULL. The armed auto-approve observes every parcel it
-- decides from before admitting (fact_version authority), so its own read
-- re-establishes the state; the census value only stands for operator
-- allocation and reports until then. Census query (expected: the count of
-- registrations with a stored count, all then `counted`):
--   SELECT count(*) FROM parcel_registrations WHERE received_items IS NOT NULL;
--
-- Additive: two nullable columns, a backfill of the new column, CHECKs every
-- row passes after it, and the reservation trigger function replaced (same
-- trigger). Old code never reads the columns; old code's refresh would leave
-- count_state unchanged, so it must not run after this file (the cutover
-- pause). Run as one transaction, after 0033:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0034_receipt_count_authority.sql

ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "count_state" text;
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "count_detail" text;

UPDATE "parcel_registrations" SET "count_state" = 'counted'
 WHERE "received_items" IS NOT NULL AND "count_state" IS NULL;

ALTER TABLE "parcel_registrations" DROP CONSTRAINT IF EXISTS "parcel_registrations_count_state_check";
ALTER TABLE "parcel_registrations" ADD CONSTRAINT "parcel_registrations_count_state_check"
  CHECK ("count_state" IS NULL OR "count_state" IN ('counted', 'not_counted', 'not_in_warehouse', 'unreadable_count'));
-- A current count is a stored count; a stored count was once current (never derived the other way).
ALTER TABLE "parcel_registrations" DROP CONSTRAINT IF EXISTS "parcel_registrations_count_current_check";
ALTER TABLE "parcel_registrations" ADD CONSTRAINT "parcel_registrations_count_current_check"
  CHECK (("count_state" IS DISTINCT FROM 'counted' OR "received_items" IS NOT NULL)
         AND ("received_items" IS NULL OR "count_state" IS NOT NULL)
         AND (("count_state" IS NULL OR "count_state" = 'counted') = ("count_detail" IS NULL)));

-- drizzle/0018's capacity trigger, now also refusing a non-historical
-- reservation of a parcel whose CURRENT count is not `counted`.
CREATE OR REPLACE FUNCTION receipt_reservation_capacity() RETURNS trigger AS $$
DECLARE
  received integer;
  reserved integer;
  line_qty integer;
  current_count text;
BEGIN
  PERFORM 1 FROM parcel_registrations WHERE id = NEW.registration_id FOR UPDATE;
  SELECT quantity INTO line_qty FROM parcel_lines
   WHERE registration_id = NEW.registration_id AND productsorder_id = NEW.productsorder_id AND sku = NEW.sku;
  IF line_qty IS NULL THEN
    RAISE EXCEPTION 'receipt reservation: row % travels in parcel % with no SKU %',
      NEW.productsorder_id, NEW.registration_id, NEW.sku USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.units <> line_qty THEN
    RAISE EXCEPTION 'receipt reservation: % units for row % must be its whole % in the parcel',
      NEW.units, NEW.productsorder_id, line_qty USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.source = 'historical' THEN
    RETURN NEW; -- the past: may make capacity negative, which holds everyone else short
  END IF;
  SELECT count_state, COALESCE((received_items ->> NEW.sku)::integer, 0) INTO current_count, received
    FROM parcel_registrations WHERE id = NEW.registration_id;
  IF current_count IS DISTINCT FROM 'counted' THEN
    RAISE EXCEPTION 'receipt reservation: parcel % has no current count (%); row % refused',
      NEW.registration_id, COALESCE(current_count, 'never counted'), NEW.productsorder_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT COALESCE(sum(units), 0) INTO reserved FROM receipt_reservations
   WHERE registration_id = NEW.registration_id AND sku = NEW.sku;
  IF NEW.units > COALESCE(received, 0) - reserved THEN
    RAISE EXCEPTION 'receipt reservation: parcel % has % of % received and % reserved; % more refused',
      NEW.registration_id, NEW.sku, COALESCE(received, 0), reserved, NEW.units USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
