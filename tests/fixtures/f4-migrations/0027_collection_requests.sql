-- cm-plan N1 (REV 2 + REV 3): a normal AMPHORA-lane collection waits for a
-- CONFIRMED booking before the customer is told it is booked — exactly as a
-- method change's does. Amphora's API exposes no booked/date field for a
-- return, so the only evidence is Amphora's reply on the order's ticket.
--
--   collection_requests       ONE per parcel (registration), ever — terminal
--                             states included. Its owner (`normal`: the
--                             AMPHORA lane's auto-approved create;
--                             `method_change`: a change's commit) is fixed at
--                             insert, with the frozen Amphora RETURN and ORDER
--                             ids and the frozen member shipments:
--       planned ─ask sent─▶ asked ─confirmCollection─▶ confirmed
--          │                  │                          │ (notice unsent)
--          └──────────────────┴── reissue / cancel ──────┴──▶ invalidated
--          └── the ask definitively refused ──▶ failed
--   collection_observations   immutable snapshot of what confirm READ from
--                             Amphora (K5, now keyed by the request).
--   collection_confirmations  every confirm attempt, its own idempotent row.
--   shipment_effects          the ask (`amphora_pickup`) is the PARCEL's
--                             effect, owned by its request
--                             (`collection_request_id`); the one logical
--                             `milestone:collection` notice names its request
--                             and, once confirmed, the confirmation it tells.
--   parcel_registrations      `amphora_order_id`: the explicit order id of the
--                             Amphora return, from the create's read-back.
--
-- Additive: new tables, nullable columns; the pickup owner CHECK (0025) is
-- replaced (no pickup row exists before this code). Run as one transaction,
-- after 0026:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0027_collection_requests.sql

-- The Amphora return's own order id ("SHP <n>"), recorded from a read-back,
-- never derived from an order name, a return id or a member shipment.
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "amphora_order_id" text;

CREATE TABLE IF NOT EXISTS "collection_requests" (
  "id" uuid PRIMARY KEY,
  "registration_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "owner" text NOT NULL CHECK ("owner" IN ('normal', 'method_change')),
  "method_change_id" uuid REFERENCES "method_changes" ("id"),
  -- Frozen at insert: what Amphora is asked about, and on which order's ticket.
  "amphora_return_id" text NOT NULL,
  "amphora_order_id" text NOT NULL,
  -- The member shipments of the parcel when the request froze it (sorted):
  -- a reissue or a member joining makes the target not current.
  "members" uuid[] NOT NULL CHECK (cardinality("members") > 0),
  -- A method change asks for the customer's date; a normal ask asks Amphora for theirs.
  "requested_date" date,
  "state" text NOT NULL DEFAULT 'planned',
  "ticket_id" text,
  "asked_at" timestamp with time zone,
  "confirmed_date" date,
  "confirmation_id" uuid,
  "confirmed_at" timestamp with time zone,
  "failure" text,
  "invalidated_reason" text,
  "invalidated_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "collection_requests_registration_fk"
    FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id"),
  -- R2-2: one request per parcel, ever.
  CONSTRAINT "collection_requests_registration_uq" UNIQUE ("registration_id"),
  CONSTRAINT "collection_requests_id_order_uq" UNIQUE ("id", "order_id"),
  CONSTRAINT "collection_requests_state_check"
    CHECK ("state" IN ('planned', 'asked', 'confirmed', 'failed', 'invalidated')),
  CONSTRAINT "collection_requests_ownership_check"
    CHECK (("owner" = 'method_change') = ("method_change_id" IS NOT NULL)
       AND ("owner" = 'method_change') = ("requested_date" IS NOT NULL)),
  -- Asked or later, the ticket it was asked on is known (or the ask failed first).
  CONSTRAINT "collection_requests_asked_check"
    CHECK ("state" NOT IN ('asked', 'confirmed') OR ("ticket_id" IS NOT NULL AND "asked_at" IS NOT NULL)),
  -- A confirmation is all of it or none; only a confirmed request — or one
  -- invalidated after it was confirmed (evidence kept) — carries one.
  CONSTRAINT "collection_requests_confirmed_check"
    CHECK ((("confirmation_id" IS NULL) = ("confirmed_date" IS NULL))
       AND (("confirmation_id" IS NULL) = ("confirmed_at" IS NULL))
       AND (("state" = 'confirmed') <= ("confirmation_id" IS NOT NULL))
       AND ("confirmation_id" IS NULL OR "state" IN ('confirmed', 'invalidated'))),
  CONSTRAINT "collection_requests_failed_check"
    CHECK ((("state" = 'failed') = ("failure" IS NOT NULL)) AND ("failure" IS NULL OR "failure" IN ('ask-refused', 'change-failed'))),
  CONSTRAINT "collection_requests_invalidated_check"
    CHECK ((("state" = 'invalidated') = ("invalidated_reason" IS NOT NULL))
       AND (("state" = 'invalidated') = ("invalidated_at" IS NOT NULL))
       AND ("invalidated_reason" IS NULL OR "invalidated_reason" IN ('target-replaced', 'cancelled')))
);
CREATE UNIQUE INDEX IF NOT EXISTS "collection_requests_change_uq"
  ON "collection_requests" ("method_change_id") WHERE "method_change_id" IS NOT NULL;
-- The chase alert reads asked requests.
CREATE INDEX IF NOT EXISTS "collection_requests_asked_idx" ON "collection_requests" ("asked_at") WHERE "state" = 'asked';

-- Ownership and the frozen target never change after insert (rule 4).
CREATE OR REPLACE FUNCTION "collection_requests_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.registration_id IS DISTINCT FROM OLD.registration_id OR NEW.order_id IS DISTINCT FROM OLD.order_id
     OR NEW.owner IS DISTINCT FROM OLD.owner OR NEW.method_change_id IS DISTINCT FROM OLD.method_change_id
     OR NEW.amphora_return_id IS DISTINCT FROM OLD.amphora_return_id
     OR NEW.amphora_order_id IS DISTINCT FROM OLD.amphora_order_id
     OR NEW.members IS DISTINCT FROM OLD.members OR NEW.requested_date IS DISTINCT FROM OLD.requested_date THEN
    RAISE EXCEPTION 'collection_requests: owner and frozen target are immutable (%)', OLD.id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS "collection_requests_frozen" ON "collection_requests";
CREATE TRIGGER "collection_requests_frozen"
  BEFORE UPDATE ON "collection_requests" FOR EACH ROW EXECUTE FUNCTION "collection_requests_frozen"();

-- K5, keyed by the request: what confirm READ from Amphora — our id, the
-- ticket on the request's frozen ORDER, its Amphora-side messages with their
-- full bodies, the read time. A confirmation names this record and a message's
-- stamp within it; two Amphora messages with that stamp refuse.
CREATE TABLE IF NOT EXISTS "collection_observations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "collection_request_id" uuid NOT NULL REFERENCES "collection_requests" ("id"),
  "amphora_order_id" text NOT NULL,
  "ticket_id" text NOT NULL,
  "ticket" jsonb,
  "messages" jsonb NOT NULL CHECK (jsonb_typeof("messages") = 'array'),
  "read_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION "collection_observations_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'collection_observations are immutable (%)', OLD.id;
END $$;
DROP TRIGGER IF EXISTS "collection_observations_no_update" ON "collection_observations";
CREATE TRIGGER "collection_observations_no_update"
  BEFORE UPDATE ON "collection_observations" FOR EACH ROW EXECUTE FUNCTION "collection_observations_immutable"();

-- Every confirm attempt (the caller's key), answered from this row on replay.
CREATE TABLE IF NOT EXISTS "collection_confirmations" (
  "id" uuid PRIMARY KEY,
  "collection_request_id" uuid NOT NULL REFERENCES "collection_requests" ("id"),
  "request" jsonb NOT NULL,
  "state" text NOT NULL CHECK ("state" IN ('confirmed', 'refused')),
  "refusal" text,
  "evidence" jsonb,
  "observation_id" uuid REFERENCES "collection_observations" ("id"),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "collection_confirmations_refusal_check" CHECK (("state" = 'refused') = ("refusal" IS NOT NULL)),
  CONSTRAINT "collection_confirmations_observation_check" CHECK ("state" <> 'confirmed' OR "observation_id" IS NOT NULL)
);
-- One confirmation that took per request.
CREATE UNIQUE INDEX IF NOT EXISTS "collection_confirmations_one_confirmed"
  ON "collection_confirmations" ("collection_request_id") WHERE "state" = 'confirmed';
ALTER TABLE "collection_requests" DROP CONSTRAINT IF EXISTS "collection_requests_confirmation_fk";
ALTER TABLE "collection_requests" ADD CONSTRAINT "collection_requests_confirmation_fk"
  FOREIGN KEY ("confirmation_id") REFERENCES "collection_confirmations" ("id");

-- ── the request's effects ────────────────────────────────────────────────────
ALTER TABLE "shipment_effects" ADD COLUMN IF NOT EXISTS "collection_request_id" uuid;
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_collection_request_fk";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_collection_request_fk"
  FOREIGN KEY ("collection_request_id") REFERENCES "collection_requests" ("id");
-- The confirmation the notice tells (written by confirmCollection on the SAME row).
ALTER TABLE "shipment_effects" ADD COLUMN IF NOT EXISTS "collection_confirmation_id" uuid;
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_collection_confirmation_fk";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_collection_confirmation_fk"
  FOREIGN KEY ("collection_confirmation_id") REFERENCES "collection_confirmations" ("id");

-- A parcel owns its emails AND its collection ask (never planned).
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_one_owner_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_one_owner_check"
  CHECK (("shipment_id" IS NULL) <> ("registration_id" IS NULL)
     AND ("registration_id" IS NULL OR ("order_id" IS NOT NULL AND "seq" IS NULL AND "kind" IN ('notify', 'amphora_pickup'))));
-- The ask exists only as its request's, on the request's parcel (replaces 0025's change-owned pickup).
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_pickup_owner_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_pickup_owner_check"
  CHECK ("kind" <> 'amphora_pickup' OR ("collection_request_id" IS NOT NULL AND "command_key" LIKE 'collection-ask:%'));
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_collection_request_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_collection_request_check"
  CHECK ("collection_request_id" IS NULL
         OR ("registration_id" IS NOT NULL AND "method_change_id" IS NULL
             AND ("kind" = 'amphora_pickup' OR ("kind" = 'notify' AND "command_key" = 'milestone:collection'))));
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_collection_confirmation_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_collection_confirmation_check"
  CHECK ("collection_confirmation_id" IS NULL OR ("collection_request_id" IS NOT NULL AND "kind" = 'notify'));
-- One ask and one notice per request.
CREATE UNIQUE INDEX IF NOT EXISTS "shipment_effects_collection_request_uq"
  ON "shipment_effects" ("collection_request_id", "kind") WHERE "collection_request_id" IS NOT NULL;
