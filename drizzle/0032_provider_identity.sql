-- F4 cutover B4 (plan 2026-12-16 R2-6, Rev 3 D6-A): ONE provider identity
-- invariant through reconciliation, adoption, observation and release
-- (lib/server/amphoraIdentity.ts).
--
--   amphora_stock_holds.amphora_order_id   exclusive: one Amphora order holds
--                         at most ONE hold, released or not (an Amphora order
--                         id names one reservation for ever). Bound once; a
--                         later observation of another id is a conflict,
--                         never merged.
--   amphora_stock_holds.reserve_acknowledged_at
--                         Amphora accepted the reserve (`201 {}`) WITHOUT
--                         naming its order: acknowledged-unbound, a fact
--                         distinct from proven ownership (`amphora_order_id`,
--                         bound only from a complete read of exactly one
--                         order under our name, or an operator's attach
--                         checked the same way).
--   provider_identity_conflicts
--                         contradictory provider evidence about ONE owner's
--                         binding (a hold, or a parcel's Amphora return):
--                           mismatch   bound to A, Amphora's one record under
--                                      our key is B;
--                           ambiguous  Amphora holds several records under
--                                      our key;
--                           taken      the one record's id is already bound
--                                      to another owner.
--                         Durable, deduplicated per (owner, kind, bound id,
--                         observed ids); a repeat sighting moves last_seen_at.
--                         Its existence blocks the owner's automatic release
--                         and status moves until a human decides.
--
-- parcel_registrations.amphora_return_id is already UNIQUE (drizzle/0018).
--
-- CENSUS — run BEFORE applying; each must return ZERO rows, else the unique
-- index below fails and the rows it names are decided by hand first:
--
--   SELECT amphora_order_id, array_agg(id ORDER BY created_at) AS holds, count(*)
--     FROM amphora_stock_holds
--    WHERE amphora_order_id IS NOT NULL
--    GROUP BY amphora_order_id
--   HAVING count(*) > 1;
--
-- Additive: one new table, one nullable column, one unique index. Old code
-- never reads them. Run as one transaction, after 0031:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0032_provider_identity.sql

ALTER TABLE "amphora_stock_holds" ADD COLUMN IF NOT EXISTS "reserve_acknowledged_at" timestamp with time zone;

CREATE UNIQUE INDEX IF NOT EXISTS "amphora_stock_holds_amphora_order_uq"
  ON "amphora_stock_holds" ("amphora_order_id") WHERE "amphora_order_id" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "provider_identity_conflicts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The owner: exactly one of the two.
  "stock_hold_id" uuid REFERENCES "amphora_stock_holds" ("id"),
  "registration_id" uuid REFERENCES "parcel_registrations" ("id"),
  -- The Amphora collection read: /orders (reservations) or /returns.
  "resource" text NOT NULL CHECK ("resource" IN ('orders', 'returns')),
  -- OUR correlation key that was read (`#RSV-<hold id>`, or the submission id as external_id).
  "correlation_key" text NOT NULL CHECK ("correlation_key" ~ '[^[:space:]]'),
  "kind" text NOT NULL CHECK ("kind" IN ('mismatch', 'ambiguous', 'taken')),
  -- The id bound when the evidence was seen (null: unbound).
  "bound_id" text,
  -- Amphora's ids that carried our key, sorted.
  "observed_ids" text[] NOT NULL CHECK (cardinality("observed_ids") >= 1),
  "source" text NOT NULL CHECK ("source" IN ('amphora-create', 'amphora-reserve', 'amphora-reserve-release',
                                             'stock-hold-observe', 'stock-hold-attach')),
  -- The effect whose read or confirmation saw it, if one did.
  "effect_id" uuid REFERENCES "shipment_effects" ("id"),
  "first_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
  "last_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "provider_identity_conflicts_owner_check" CHECK (("stock_hold_id" IS NULL) <> ("registration_id" IS NULL)),
  CONSTRAINT "provider_identity_conflicts_owner_resource_check"
    CHECK (("stock_hold_id" IS NOT NULL) = ("resource" = 'orders')),
  CONSTRAINT "provider_identity_conflicts_kind_shape_check"
    CHECK (("kind" <> 'mismatch' OR ("bound_id" IS NOT NULL AND cardinality("observed_ids") = 1
                                     AND NOT ("bound_id" = ANY ("observed_ids"))))
       AND ("kind" <> 'ambiguous' OR cardinality("observed_ids") >= 2)
       AND ("kind" <> 'taken' OR cardinality("observed_ids") = 1))
);
CREATE UNIQUE INDEX IF NOT EXISTS "provider_identity_conflicts_uq"
  ON "provider_identity_conflicts" ((COALESCE("stock_hold_id", "registration_id")), "kind", (COALESCE("bound_id", '')), "observed_ids");
CREATE INDEX IF NOT EXISTS "provider_identity_conflicts_hold_idx"
  ON "provider_identity_conflicts" ("stock_hold_id") WHERE "stock_hold_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "provider_identity_conflicts_registration_idx"
  ON "provider_identity_conflicts" ("registration_id") WHERE "registration_id" IS NOT NULL;
