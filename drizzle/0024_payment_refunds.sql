-- Change-method B1, R3-2 (plan rev 3): one refund ledger, owned by the PAYMENT.
--
-- A refund is an obligation OF A PAYMENT (`order_payments`), never of a
-- submission, shipment or registration: it must still run after the
-- submission is cancelled, the parcel superseded, or a method change refused
-- after the customer paid. Every planner — the customer's cancel, the
-- registration cancel command, and (B2) a paid-but-refused method change —
-- INSERTs here (`ON CONFLICT (payment_id) DO NOTHING`, so one payment is
-- refunded once whoever asks) and the executor (lib/payments/refundLedger.ts)
-- sends it with the effect engine's rules:
--
--   undispatched ──claim──▶ dispatched ──outcome──▶ confirmed | rejected | unknown
--        ▲                       │                                  │ (a human)
--        └── not sent (provably) ┘                                  ▼
--                                                                resolved
--
-- The claim is a guarded UPDATE with a fresh claim token BEFORE the Stripe
-- call (idempotency key `payment-refund:<payment id>`); an outcome write is
-- fenced by that token and `state IN ('dispatched','unknown')`; a dispatched
-- row past the send fence with no outcome becomes `unknown` and is never sent
-- again automatically — an operator resolves it
-- (scripts/resolve-payment-refund.ts). The `settlement-recovery` cron runs
-- every obligation nobody is running.
--
-- Additive: a new table. Run as one transaction, after 0023:
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0024_payment_refunds.sql

CREATE TABLE IF NOT EXISTS "payment_refunds" (
  "payment_id" uuid PRIMARY KEY,
  "order_id" text NOT NULL,
  -- why it is owed, with the id of whatever asked: cancellation:<submission>,
  -- registration-cancel:<command>, method-change:<change>
  "reason" text NOT NULL,
  "requested_by" text NOT NULL,
  "state" text NOT NULL DEFAULT 'undispatched',
  "claim_token" uuid,
  "dispatched_at" timestamp with time zone,
  -- Stripe's refund id, once confirmed
  "external_id" text,
  "outcome" jsonb,
  "outcome_at" timestamp with time zone,
  "last_error" text,
  "resolution" text,
  "resolved_by" text,
  "resolution_evidence" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "payment_refunds_payment_fk"
    FOREIGN KEY ("payment_id", "order_id") REFERENCES "order_payments" ("id", "order_id"),
  CONSTRAINT "payment_refunds_state_check"
    CHECK ("state" IN ('undispatched', 'dispatched', 'confirmed', 'rejected', 'unknown', 'resolved')),
  CONSTRAINT "payment_refunds_dispatch_check"
    CHECK ("state" = 'undispatched' OR ("claim_token" IS NOT NULL AND "dispatched_at" IS NOT NULL)),
  CONSTRAINT "payment_refunds_outcome_check"
    CHECK ("state" IN ('undispatched', 'dispatched') OR "outcome_at" IS NOT NULL),
  CONSTRAINT "payment_refunds_resolution_check"
    CHECK ((("state" = 'resolved') = ("resolution" IS NOT NULL))
       AND ("resolution" IS NULL OR "resolution" IN ('confirmed', 'rejected'))
       AND ("resolution" IS NULL OR ("resolved_by" IS NOT NULL AND "resolution_evidence" IS NOT NULL)))
);
-- What recovery reads: every obligation nobody has finished.
CREATE INDEX IF NOT EXISTS "payment_refunds_open_idx"
  ON "payment_refunds" ("created_at") WHERE "state" IN ('undispatched', 'dispatched');
