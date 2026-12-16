-- Change-method B2 (plan rev 1 C1, rev 2 R2-3/R2-5/R2-8, rev 3 R3-3..R3-7):
-- changing an accepted SELF return to an Amphora collection is a COMMAND with
-- explicit identity, not an edit.
--
--   method_changes               the command: the caller's id (its idempotency
--                                key), the immutable request, the frozen target
--                                (shipment, registration, Amphora return AND
--                                order ids), the frozen money, the pay link, the
--                                booking evidence and the state:
--     awaiting_payment ─paid─▶ committed ─approve─▶ approved ─ticket─▶ ticket_sent
--        │        │                                                     │ confirm
--        │        └─paid, ineligible─▶ refused_after_payment             ▼
--        ├─expired─▶ expired                     confirmed ─booked email─▶ done
--        ├─pay link definitively not created─▶ failed (pay-link-not-created)
--        └─creation unknown past the key's 24 h─▶ unknown ─operator─▶ awaiting_payment | failed
--     (any refusal at request: refused; approve or ticket refused: failed)
--   method_change_confirmations  every `method-change confirm` attempt, its own
--                                idempotent row (R3-8 item 6), naming the
--   method_change_observations   immutable snapshot of Amphora's messages it
--                                was decided on (K5).
--   lifecycle_wakes              the wake a committed change owes the SELF
--                                lifecycle, delivered or not (R3-4).
--   return_submissions.holder    gains 'method_change' + holder_method_change
--                                (R3-7 revised): the physical sends exclude
--                                reissue and both cancellations.
--   shipment_effects             kind gains 'amphora_pickup'; a change's
--                                effects name it (method_change_id).
--   submission_payments          method_change_id becomes an FK (deferred from
--                                B1).
--
-- Additive: new tables, nullable columns, a widened CHECK. Old code never
-- writes holder 'method_change' or the new kind. Run as one transaction,
-- after 0024:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0025_method_changes.sql

CREATE TABLE IF NOT EXISTS "method_changes" (
  -- The caller's idempotency key: replay answers from this row; a different
  -- request under it is `idempotency-conflict` (never a second row).
  "id" uuid PRIMARY KEY,
  "submission_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "from_method" text NOT NULL CHECK ("from_method" = 'SELF'),
  "to_method" text NOT NULL CHECK ("to_method" = 'AMPHORA'),
  -- The immutable request, as the caller sent it (canonical jsonb).
  "request" jsonb NOT NULL,
  "requested_by" text NOT NULL,
  "requested_date" date NOT NULL,
  "state" text NOT NULL,
  -- A closed code (lib/methodChange/refusals.ts), set with the refusal.
  "refusal" text,
  -- R2-8 / R3-5: the frozen physical target. NULL only on a refusal decided
  -- before a target existed.
  "shipment_id" uuid,
  "registration_id" uuid,
  "amphora_return_id" text,
  "amphora_order_id" text,
  -- R2-4 / R3-8 item 2: the frozen money. `agreement_version` is the
  -- `admission_seq` the agreement was built from; `new_agreement` the one the
  -- commit writes (lib/settlement/agreementVersion.ts).
  "agreement_version" integer,
  "old_charged_fee_cents" integer,
  "new_charged_fee_cents" integer,
  "settlement" text CHECK ("settlement" IN ('deduct', 'pay-link', 'waived')),
  "amount_cents" integer CHECK ("amount_cents" >= 0),
  "new_agreement" jsonb,
  -- R2-3: the pay link. The session is attached by compare-and-set after the
  -- row exists, so a lost response is always findable.
  "stripe_session_id" text,
  "pay_url" text,
  "session_expires_at" timestamp with time zone,
  "payment_id" uuid,
  "payment_applied_at" timestamp with time zone,
  -- K7 (Codex 283822e): the Checkout creation, as data. `checkout_intent` is
  -- the COMPLETE create request (its expires_at computed at the first attempt,
  -- now + 24 h), persisted before Stripe is called and sent unchanged on every
  -- retry under the idempotency key `method-change:<id>`; `checkout_requested_at`
  -- is that first use of the key (Stripe keeps a key's result 24 h);
  -- `checkout_ambiguous_at` the first attempt that may have created a session.
  "checkout_intent" jsonb,
  "checkout_requested_at" timestamp with time zone,
  "checkout_ambiguous_at" timestamp with time zone,
  "checkout_last_error" text,
  -- Why a change failed (closed, lib/methodChange/states.ts CHANGE_FAILURES).
  "failure" text,
  -- An operator's resolution of an `unknown` pay link (resolve-method-change).
  "resolution" jsonb,
  -- R3-3: the refresh records carrier assignment only; a date is confirmed
  -- only by `method-change confirm`, from Amphora's ticket reply.
  "carrier_assigned_at" timestamp with time zone,
  "carrier_evidence" jsonb,
  "ticket_id" text,
  "ticket_message_id" text,
  "confirmed_date" date,
  "confirmed_by" text,
  "confirmation_evidence" jsonb,
  "confirmed_at" timestamp with time zone,
  "last_error" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "committed_at" timestamp with time zone,
  CONSTRAINT "method_changes_submission_fk"
    FOREIGN KEY ("submission_id", "order_id") REFERENCES "return_submissions" ("id", "order_id"),
  CONSTRAINT "method_changes_shipment_fk" FOREIGN KEY ("shipment_id") REFERENCES "return_shipments" ("id"),
  CONSTRAINT "method_changes_registration_fk"
    FOREIGN KEY ("registration_id", "order_id") REFERENCES "parcel_registrations" ("id", "order_id"),
  CONSTRAINT "method_changes_payment_fk"
    FOREIGN KEY ("payment_id", "order_id") REFERENCES "order_payments" ("id", "order_id"),
  CONSTRAINT "method_changes_session_uq" UNIQUE ("stripe_session_id"),
  CONSTRAINT "method_changes_state_check"
    CHECK ("state" IN ('awaiting_payment', 'unknown', 'committed', 'approved', 'ticket_sent', 'confirmed', 'done',
                       'refused', 'refused_after_payment', 'expired', 'failed')),
  -- K7: a failed change says why, from a closed set; nothing else carries one.
  -- K4: its parcel re-issued (`target-replaced`) or the return cancelled (`cancelled`).
  CONSTRAINT "method_changes_failure_check"
    CHECK (("state" = 'failed') = ("failure" IS NOT NULL)
           AND ("failure" IS NULL OR "failure" IN ('effect-refused', 'pay-link-not-created', 'target-replaced', 'cancelled'))),
  -- K7: the creation intent is persisted with its first use, only for a pay link.
  CONSTRAINT "method_changes_checkout_intent_check"
    CHECK (("checkout_intent" IS NULL) = ("checkout_requested_at" IS NULL)
           AND ("checkout_intent" IS NULL OR "settlement" = 'pay-link')
           AND ("checkout_ambiguous_at" IS NULL OR "checkout_requested_at" IS NOT NULL)),
  -- K7: `unknown` = a pay link whose creation may have happened, past the key's
  -- 24 h: no session known, no payment; an operator resolves it.
  CONSTRAINT "method_changes_unknown_check"
    CHECK ("state" <> 'unknown'
           OR ("settlement" = 'pay-link' AND "payment_id" IS NULL AND "stripe_session_id" IS NULL
               AND "checkout_ambiguous_at" IS NOT NULL)),
  -- A refusal carries its code; nothing else does.
  CONSTRAINT "method_changes_refusal_check"
    CHECK (("state" IN ('refused', 'refused_after_payment')) = ("refusal" IS NOT NULL)),
  -- Every accepted change froze its target and its money.
  CONSTRAINT "method_changes_target_check"
    CHECK ("state" = 'refused'
           OR ("shipment_id" IS NOT NULL AND "registration_id" IS NOT NULL AND "amphora_return_id" IS NOT NULL
               AND "amphora_order_id" IS NOT NULL AND "agreement_version" IS NOT NULL
               AND "settlement" IS NOT NULL AND "amount_cents" IS NOT NULL AND "new_agreement" IS NOT NULL)),
  -- A pay link is owed money and a waiver waives some (W-10); a deduction takes none.
  CONSTRAINT "method_changes_money_check"
    CHECK ("settlement" IS NULL OR ("settlement" = 'deduct') = ("amount_cents" = 0)),
  -- Waiting for money means a pay-link change; a paid refusal names its payment.
  CONSTRAINT "method_changes_awaiting_check"
    CHECK ("state" <> 'awaiting_payment' OR ("settlement" = 'pay-link' AND "payment_id" IS NULL)),
  CONSTRAINT "method_changes_paid_refusal_check"
    CHECK ("state" <> 'refused_after_payment' OR "payment_id" IS NOT NULL),
  -- A payment is applied once, and only to a pay-link change.
  CONSTRAINT "method_changes_payment_check"
    CHECK (("payment_id" IS NULL) = ("payment_applied_at" IS NULL)
           AND ("payment_id" IS NULL OR "settlement" = 'pay-link')),
  -- Committed or past it, a pay-link change has its payment.
  CONSTRAINT "method_changes_committed_paid_check"
    CHECK ("state" NOT IN ('committed', 'approved', 'ticket_sent', 'confirmed', 'done')
           OR "settlement" <> 'pay-link' OR "payment_id" IS NOT NULL),
  -- A change failed before its commit (its pay link never created, K7) has no commit time.
  CONSTRAINT "method_changes_committed_at_check"
    CHECK (("state" IN ('committed', 'approved', 'ticket_sent', 'confirmed', 'done')
            OR ("state" = 'failed' AND "failure" IS DISTINCT FROM 'pay-link-not-created'))
           = ("committed_at" IS NOT NULL)),
  -- R3-3: a confirmed date exists only with who confirmed it and from what.
  -- K4: a confirmed change whose parcel was then re-issued or cancelled is
  -- `failed` and keeps the date it had (history, never shown: /success reads
  -- only a change whose target is current).
  CONSTRAINT "method_changes_confirmed_check"
    CHECK (("state" NOT IN ('confirmed', 'done') OR "confirmed_date" IS NOT NULL)
           AND ("confirmed_date" IS NULL OR "state" IN ('confirmed', 'done')
                OR ("state" = 'failed' AND "failure" IN ('target-replaced', 'cancelled')))
           AND ("confirmed_date" IS NULL
                OR ("confirmed_by" IS NOT NULL AND "confirmation_evidence" IS NOT NULL
                    AND "ticket_message_id" IS NOT NULL AND "confirmed_at" IS NOT NULL)))
);
-- C1: one live change per return.
-- K7: `unknown` keeps the slot (a session, and a payment, may exist).
CREATE UNIQUE INDEX IF NOT EXISTS "method_changes_one_live"
  ON "method_changes" ("submission_id")
  WHERE "state" IN ('awaiting_payment', 'unknown', 'committed', 'approved', 'ticket_sent', 'confirmed');
-- The reconcile (amphora-sync) and the unconfirmed alert read open changes.
CREATE INDEX IF NOT EXISTS "method_changes_open_idx"
  ON "method_changes" ("created_at") WHERE "state" IN ('awaiting_payment', 'ticket_sent');

-- K5 (Codex 283822e): what confirm READ from Amphora, kept as an immutable,
-- locally identified record — our id, the ticket on the change's frozen
-- order, its Amphora-side messages with their full bodies, the read time.
-- Amphora gives a message no id; a confirmation names THIS record and the
-- message's stamp within it, and two Amphora messages with that stamp in it
-- refuse (`message-ambiguous`): the observation never picks one.
CREATE TABLE IF NOT EXISTS "method_change_observations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "method_change_id" uuid NOT NULL REFERENCES "method_changes" ("id"),
  "amphora_order_id" text NOT NULL,
  "ticket_id" text NOT NULL,
  -- The ticket as listed on that order (null: not on it), and its Amphora-side messages.
  "ticket" jsonb,
  "messages" jsonb NOT NULL CHECK (jsonb_typeof("messages") = 'array'),
  "read_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION "method_change_observations_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'method_change_observations are immutable (%)', OLD.id;
END $$;
DROP TRIGGER IF EXISTS "method_change_observations_no_update" ON "method_change_observations";
CREATE TRIGGER "method_change_observations_no_update"
  BEFORE UPDATE ON "method_change_observations" FOR EACH ROW EXECUTE FUNCTION "method_change_observations_immutable"();

-- R3-8 item 6: every confirm attempt is its own idempotent row.
CREATE TABLE IF NOT EXISTS "method_change_confirmations" (
  "id" uuid PRIMARY KEY,
  "method_change_id" uuid NOT NULL REFERENCES "method_changes" ("id"),
  "request" jsonb NOT NULL,
  "state" text NOT NULL CHECK ("state" IN ('confirmed', 'refused')),
  "refusal" text,
  "evidence" jsonb,
  -- K5: the observation this attempt was decided on (null only when nothing was read).
  "observation_id" uuid REFERENCES "method_change_observations" ("id"),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "method_change_confirmations_refusal_check" CHECK (("state" = 'refused') = ("refusal" IS NOT NULL)),
  CONSTRAINT "method_change_confirmations_observation_check" CHECK ("state" <> 'confirmed' OR "observation_id" IS NOT NULL)
);
-- One confirmation that took per change.
CREATE UNIQUE INDEX IF NOT EXISTS "method_change_confirmations_one_confirmed"
  ON "method_change_confirmations" ("method_change_id") WHERE "state" = 'confirmed';

-- R3-4: the wake a committed change owes the submission's lifecycle,
-- inserted by the commit statement; `delivered_at` set only after
-- lib/lifecycle/run.ts wakeLifecycle answered. Recovery delivers every row
-- with it NULL, whatever stage the change has reached since.
CREATE TABLE IF NOT EXISTS "lifecycle_wakes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "submission_id" uuid NOT NULL REFERENCES "return_submissions" ("id"),
  "method_change_id" uuid NOT NULL REFERENCES "method_changes" ("id"),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "delivered_at" timestamp with time zone,
  CONSTRAINT "lifecycle_wakes_change_uq" UNIQUE ("method_change_id")
);
CREATE INDEX IF NOT EXISTS "lifecycle_wakes_owed_idx"
  ON "lifecycle_wakes" ("created_at") WHERE "delivered_at" IS NULL;

-- R3-7 revised: the change holds the submission (the SOLE member of its
-- parcel, C2) while its physical sends are in flight.
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_holder_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_holder_check"
  CHECK ("holder" IS NULL OR "holder" IN ('settlement', 'cancellation', 'manual', 'method_change'));
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "holder_method_change" uuid;
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_holder_method_change_fk";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_holder_method_change_fk"
  FOREIGN KEY ("holder_method_change") REFERENCES "method_changes" ("id");
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_holder_method_change_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_holder_method_change_check"
  CHECK (("holder" IS NOT DISTINCT FROM 'method_change') = ("holder_method_change" IS NOT NULL));

-- The ticket that asks Amphora for the collection date (C4).
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_kind_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_kind_check"
  CHECK ("kind" IN ('shopify_return', 'correos_label', 'amphora_create', 'amphora_approve', 'amphora_pickup', 'notify'));
-- A change's effects name it: ownership is data, not a parse of command_key.
ALTER TABLE "shipment_effects" ADD COLUMN IF NOT EXISTS "method_change_id" uuid;
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_method_change_fk";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_method_change_fk"
  FOREIGN KEY ("method_change_id") REFERENCES "method_changes" ("id");
-- The pickup exists only as a change's effect.
ALTER TABLE "shipment_effects" DROP CONSTRAINT IF EXISTS "shipment_effects_pickup_owner_check";
ALTER TABLE "shipment_effects" ADD CONSTRAINT "shipment_effects_pickup_owner_check"
  CHECK ("kind" <> 'amphora_pickup' OR "method_change_id" IS NOT NULL);
CREATE INDEX IF NOT EXISTS "shipment_effects_method_change_idx"
  ON "shipment_effects" ("method_change_id") WHERE "method_change_id" IS NOT NULL;

-- B1 deferred: a method-change payment names a real change.
ALTER TABLE "submission_payments" DROP CONSTRAINT IF EXISTS "submission_payments_method_change_fk";
ALTER TABLE "submission_payments" ADD CONSTRAINT "submission_payments_method_change_fk"
  FOREIGN KEY ("method_change_id") REFERENCES "method_changes" ("id");
