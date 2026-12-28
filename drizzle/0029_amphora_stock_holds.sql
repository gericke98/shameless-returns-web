-- Exchange reservation plan (2026-12-06, rev 2 R2-2 + rev 3 R3-3): an
-- exchange's replacement is HELD at Amphora from acceptance until settlement.
--
--   amphora_stock_holds   one row per accepted CAMBIO line (submission ×
--                         productsorder row): the replacement SKU frozen at
--                         acceptance, the Amphora reserve_stock order that
--                         holds it, and its state:
--     requested ─observer─▶ reserved | short | unknown ─release─▶ released
--     (requested ─release─▶ released directly when nothing was ever sent)
--                         `amphora_name` (`#RSV-<id>`) is OUR identity for the
--                         Amphora order (Amphora picks its own id, read back
--                         by name and stored in `amphora_order_id`).
--                         One LIVE row per (submission, line); two lines on
--                         one SKU are two rows.
--   shipment_effects      kind gains `amphora_reserve` and
--                         `amphora_reserve_release`; such an effect names its
--                         hold (`stock_hold_id`): ownership is data, as 0025
--                         did with `method_change_id`. Never planned, one of
--                         each per hold.
--   settlement_holds      cause gains `stock-hold-release-refused` (R2-5:
--                         Amphora refused to cancel a reservation — the order
--                         moved past reservation; a human decides).
--
--   stock_hold_decisions  an operator's decision on ONE hold (by, evidence,
--                         decided_at, its own id): cancelled by hand at
--                         Amphora, Amphora's order id attached, or nothing
--                         at Amphora (scripts/resolve-stock-hold.ts).
--   shipment_effects.awaiting_confirmation_at
--                         a send the provider accepted whose effect is
--                         confirmed only by a later read (live check L2: an
--                         Amphora cancel answers 200 while the order stays
--                         reserved for up to ~60 s).
--
-- Additive: two new tables, two nullable columns, widened CHECKs. Old code
-- never writes the new kinds or the new cause.
--
-- DEPLOY ORDER: apply BEFORE the deploy that ships this code — lifecycle
-- recovery (*/15) reads shipment_effects.stock_hold_id and
-- awaiting_confirmation_at and amphora_stock_holds on its first run. Run as
-- one transaction, after 0028:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0029_amphora_stock_holds.sql

CREATE TABLE IF NOT EXISTS "amphora_stock_holds" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "submission_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "productsorder_id" integer NOT NULL,
  -- The replacement as acceptance checked it (never submission_lines.sku:
  -- that is the RETURNED garment).
  "replacement_variant_id" text NOT NULL,
  "replacement_sku" text NOT NULL,
  "units" integer NOT NULL CHECK ("units" > 0),
  -- Our name for the Amphora order: derived by the database from the row's
  -- own id, never typed by a writer.
  "amphora_name" text GENERATED ALWAYS AS ('#RSV-' || "id"::text) STORED,
  -- Amphora's id for that order, once read back (by `amphora_name`).
  "amphora_order_id" text,
  "state" text NOT NULL DEFAULT 'requested'
    CHECK ("state" IN ('requested', 'reserved', 'short', 'unknown', 'released')),
  -- Amphora's backstop only: we always release first (R2-1, unblock_at − 7 d).
  "unblock_at" timestamp with time zone NOT NULL,
  -- The last status the observer read, and when.
  "amphora_status" text,
  "observed_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "reserved_at" timestamp with time zone,
  "short_at" timestamp with time zone,
  "unknown_at" timestamp with time zone,
  -- Why the hold ends (R3-1: the first clause of exchangeLineEnded that
  -- matched; `settled` at admission; `expired`; `short`; `not-reserved` when
  -- nothing was ever held), written when the release is decided.
  "release_reason" text
    CHECK ("release_reason" IN ('cancelled', 'failed', 'not-accepted', 'settled', 'refunded', 'approved', 'voided',
                                'manual', 'disposition', 'expired', 'short', 'not-reserved')),
  "release_requested_at" timestamp with time zone,
  "released_at" timestamp with time zone,
  -- P2-6 (Santi, 2026-12-07): the replacement order (settlement_operations)
  -- whose admission released this hold — its returned unit is that order's.
  "settled_for_op" uuid,
  CONSTRAINT "amphora_stock_holds_submission_fk"
    FOREIGN KEY ("submission_id", "order_id") REFERENCES "return_submissions" ("id", "order_id"),
  CONSTRAINT "amphora_stock_holds_row_fk"
    FOREIGN KEY ("productsorder_id", "order_id") REFERENCES "productsorder" ("id", "order_id"),
  CONSTRAINT "amphora_stock_holds_name_uq" UNIQUE ("amphora_name"),
  CONSTRAINT "amphora_stock_holds_release_check"
    CHECK (("release_reason" IS NULL) = ("release_requested_at" IS NULL)),
  CONSTRAINT "amphora_stock_holds_released_check"
    CHECK (("state" = 'released') = ("released_at" IS NOT NULL)
       AND ("state" <> 'released' OR "release_reason" IS NOT NULL)),
  CONSTRAINT "amphora_stock_holds_settled_for_op_check"
    CHECK ("settled_for_op" IS NULL OR "release_reason" = 'settled'),
  CONSTRAINT "amphora_stock_holds_reserved_check"
    CHECK ("state" <> 'reserved' OR ("reserved_at" IS NOT NULL AND "amphora_order_id" IS NOT NULL))
);
-- One live hold per line of a submission (R2-2).
CREATE UNIQUE INDEX IF NOT EXISTS "amphora_stock_holds_one_live_uq"
  ON "amphora_stock_holds" ("submission_id", "productsorder_id") WHERE "state" <> 'released';
CREATE INDEX IF NOT EXISTS "amphora_stock_holds_live_idx"
  ON "amphora_stock_holds" ("submission_id") WHERE "state" <> 'released';

-- 0025's kinds plus the hold's two.
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_kind_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_kind_check"
  CHECK ("kind" IN ('shopify_return', 'correos_label', 'amphora_create', 'amphora_approve', 'amphora_pickup', 'notify',
                    'amphora_reserve', 'amphora_reserve_release'));
ALTER TABLE "shipment_effects" ADD COLUMN IF NOT EXISTS "stock_hold_id" uuid;
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_stock_hold_fk";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_stock_hold_fk"
  FOREIGN KEY ("stock_hold_id") REFERENCES "amphora_stock_holds" ("id");
-- A hold's effects exist only as its hold's, on a shipment, never planned.
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_stock_hold_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_stock_hold_check"
  CHECK (("kind" IN ('amphora_reserve', 'amphora_reserve_release')) = ("stock_hold_id" IS NOT NULL)
     AND ("stock_hold_id" IS NULL OR ("shipment_id" IS NOT NULL AND "seq" IS NULL)));
-- One reserve and one release per hold.
CREATE UNIQUE INDEX IF NOT EXISTS "shipment_effects_stock_hold_uq"
  ON "shipment_effects" ("stock_hold_id", "kind") WHERE "stock_hold_id" IS NOT NULL;

-- R2-5 (and L2): a send the provider accepted, awaiting the read that confirms it.
ALTER TABLE "shipment_effects" ADD COLUMN IF NOT EXISTS "awaiting_confirmation_at" timestamp with time zone;
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_awaiting_confirmation_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_awaiting_confirmation_check"
  CHECK ("awaiting_confirmation_at" IS NULL OR "dispatched_at" IS NOT NULL);

-- An operator's decision on a hold the system cannot end by itself.
CREATE TABLE IF NOT EXISTS "stock_hold_decisions" (
  "id" uuid PRIMARY KEY,
  "hold_id" uuid NOT NULL REFERENCES "amphora_stock_holds" ("id"),
  "decision" text NOT NULL CHECK ("decision" IN ('cancelled-by-hand', 'attach', 'nothing-at-amphora')),
  -- `attach` only: the Amphora order id the operator saw.
  "amphora_order_id" text,
  "decided_by" text NOT NULL CHECK ("decided_by" ~ '[^[:space:]]'),
  "evidence" text NOT NULL CHECK ("evidence" ~ '[^[:space:]]'),
  "decided_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "stock_hold_decisions_attach_check" CHECK (("decision" = 'attach') = ("amphora_order_id" IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS "stock_hold_decisions_hold_idx" ON "stock_hold_decisions" ("hold_id");

-- R2-5: Amphora refused to release a reservation.
ALTER TABLE "settlement_holds" DROP CONSTRAINT IF EXISTS "settlement_holds_cause_check";
ALTER TABLE "settlement_holds" ADD CONSTRAINT "settlement_holds_cause_check"
  CHECK ("cause" IN ('stock-short', 'exchange-rejected', 'legacy-plan', 'operator', 'stock-hold-release-refused'));
