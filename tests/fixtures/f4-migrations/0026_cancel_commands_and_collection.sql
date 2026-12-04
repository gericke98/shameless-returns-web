-- Codex code review 283822e — K1 (cancellation owns its refunds) and K3
-- (booking is an explicit parcel fact; columns at the end).
--
-- K1: BOTH cancellation paths run on ONE durable command
-- (`registration_commands`): the registration cancel (`amphora_cancel`, as
-- before) and the customer's own (`customer-cancel`, new). The command's claim
-- statement freezes the payment set (`payments`) and inserts one refund
-- obligation per payment in the new ledger state `conditional` — owed only if
-- the cancellation happens, never dispatchable:
--
--   conditional ──Amphora cancel confirmed (same statement)──▶ undispatched ─▶ … (0024)
--        └──────── cancel rejected / refused (same statement) ──▶ void (kept, audited)
--
-- `settlement-recovery` resumes every unfinished command (lib/cancellation/
-- commands.ts). B1 divergence 5 (obligations recorded after the Amphora cancel,
-- in their own transaction) is revoked.
--
-- 0024 is NOT edited: its CHECKs are replaced here, widened.
--
-- REFUSES to run while a registration command is unfinished
-- (undispatched | dispatched | confirmed | unknown): such a command was planned
-- by the pre-K1 code, which records its refunds itself; finish or resolve it
-- (scripts/registration-ops.ts cancel / resolve-cancel) on the old code first.
--
-- Run as one transaction, after 0025:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0026_cancel_commands_and_collection.sql

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM registration_commands
              WHERE state IN ('undispatched', 'dispatched', 'confirmed', 'unknown')) THEN
    RAISE EXCEPTION '0026: an unfinished registration command exists — finish or resolve it on the old code first';
  END IF;
END $$;

-- ── K1: the command ──────────────────────────────────────────────────────────
ALTER TABLE "registration_commands" DROP CONSTRAINT IF EXISTS "registration_commands_kind_check";
ALTER TABLE "registration_commands" ADD CONSTRAINT "registration_commands_kind_check"
  CHECK ("kind" IN ('amphora_cancel', 'customer-cancel'));
-- The payment set frozen by the claim statement (each refunded once, by id).
-- Every command claimed from now on has it; a pre-K1 (finished) row has NULL.
ALTER TABLE "registration_commands" ADD COLUMN IF NOT EXISTS "payments" uuid[];
ALTER TABLE "registration_commands" DROP CONSTRAINT IF EXISTS "registration_commands_payments_check";
ALTER TABLE "registration_commands" ADD CONSTRAINT "registration_commands_payments_check"
  CHECK ("payments" IS NOT NULL OR "state" IN ('rejected', 'refused', 'resolved', 'finished'));
-- One open cancellation per parcel, whichever path opened it.
DROP INDEX IF EXISTS "registration_commands_one_open";
CREATE UNIQUE INDEX IF NOT EXISTS "registration_commands_one_open"
  ON "registration_commands" ("registration_id") WHERE "state" NOT IN ('rejected', 'refused', 'resolved', 'finished');

-- ── K1: conditional obligations ──────────────────────────────────────────────
-- The command a conditional (or voided) obligation belongs to.
ALTER TABLE "payment_refunds" ADD COLUMN IF NOT EXISTS "command_id" uuid;
ALTER TABLE "payment_refunds" DROP CONSTRAINT IF EXISTS "payment_refunds_command_fk";
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_command_fk"
  FOREIGN KEY ("command_id", "order_id") REFERENCES "registration_commands" ("id", "order_id");
ALTER TABLE "payment_refunds" DROP CONSTRAINT IF EXISTS "payment_refunds_state_check";
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_state_check"
  CHECK ("state" IN ('conditional', 'void', 'undispatched', 'dispatched', 'confirmed', 'rejected', 'unknown', 'resolved'));
ALTER TABLE "payment_refunds" DROP CONSTRAINT IF EXISTS "payment_refunds_dispatch_check";
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_dispatch_check"
  CHECK ("state" IN ('conditional', 'void', 'undispatched') OR ("claim_token" IS NOT NULL AND "dispatched_at" IS NOT NULL));
ALTER TABLE "payment_refunds" DROP CONSTRAINT IF EXISTS "payment_refunds_outcome_check";
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_outcome_check"
  CHECK ("state" IN ('conditional', 'undispatched', 'dispatched') OR "outcome_at" IS NOT NULL);
-- A conditional or void obligation names the command it was conditional on;
-- neither was ever claimed for a send.
ALTER TABLE "payment_refunds" DROP CONSTRAINT IF EXISTS "payment_refunds_conditional_check";
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_conditional_check"
  CHECK ("state" NOT IN ('conditional', 'void') OR ("command_id" IS NOT NULL AND "claim_token" IS NULL AND "dispatched_at" IS NULL));
CREATE INDEX IF NOT EXISTS "payment_refunds_command_idx" ON "payment_refunds" ("command_id") WHERE "command_id" IS NOT NULL;

-- ── K3: booking is an explicit parcel fact ────────────────────────────────
-- "Collection booked" is recorded, never inferred from Amphora assigning a
-- carrier. Every `milestone:collection` booking claim (a non-CORREOS parcel)
-- requires it (lib/parcels/collectionFact.ts). Written for a change-owned
-- parcel by confirmMethodChange (the ticket reply, by observation); the
-- normal AMPHORA lane's writer is pending (cm-plan N1). All three together,
-- or none.
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "collection_confirmed_at" timestamp with time zone;
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "collection_confirmed_by" text;
ALTER TABLE "parcel_registrations" ADD COLUMN IF NOT EXISTS "collection_evidence" jsonb;
ALTER TABLE "parcel_registrations" DROP CONSTRAINT IF EXISTS "parcel_registrations_collection_check";
ALTER TABLE "parcel_registrations" ADD CONSTRAINT "parcel_registrations_collection_check"
  CHECK (("collection_confirmed_at" IS NULL AND "collection_confirmed_by" IS NULL AND "collection_evidence" IS NULL)
      OR ("collection_confirmed_at" IS NOT NULL
          AND "collection_confirmed_by" IS NOT NULL AND btrim("collection_confirmed_by") <> ''
          AND "collection_evidence" IS NOT NULL AND jsonb_typeof("collection_evidence") = 'object'));
