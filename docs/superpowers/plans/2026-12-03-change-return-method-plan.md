# Change return method (SELF → Amphora collection) — plan rev 1, 2026-12-03
Base: `feat/f4-track17` @ ba0a053 (ships after the F4 cutover). Tier: HEAVY (money, irreversible Amphora approve,
customer email). Inputs: scratchpad/cm-scope.md (inventory, case map, Santi S1–S3), shameless-agent memory (Eleanor
rebook, exchange-not-booked), skill refs returns.md / returns-portal.md / amphora-api.md, the code cited below.
Foundations (verbatim, Santi 17 Oct 2026): *1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag,
retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger
than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently. 2. Before designing
anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.*
Primitives reused: F4 effect engine (claim/fence/unknown/resolve-effect, effectDispatch with prerequisites), frozen
member locks (R3-5), `buildAgreement` (pure), Stripe Checkout + webhook + `order_payments`, the ops-alert outbox,
`wakeLifecycle` + W2 recovery, the Amphora tickets API (`scripts/amphora-tickets.ts`, `amphora-request-pickup.ts`).
No LangChain primitive applies (deterministic ops path).

## C1 The command (explicit identity)
Table `method_changes`: `id uuid` = the caller's idempotency key (gateway action id), `submission_id`, `from_method`
('SELF'), `to_method` ('AMPHORA'), `pickup_date date`, `reason text`, `requested_by text`, frozen money
(`old_charged_fee_cents`, `new_charged_fee_cents`, `deduct_cents`, `pay_link_cents`), `payment_id` (nullable →
order_payments), `state` (`awaiting_payment | committed | done | refused | expired | failed`), `outcome jsonb`,
timestamps. UNIQUE `(submission_id) WHERE state IN ('awaiting_payment','committed')` — one live change per return.
Replay with the same id answers from the stored row; a different body under the same id → `conflict`.

## C2 Eligibility (read under the R3-5 locks, frozen members; any failure = refusal, nothing written)
Submission `processing` (accepted), lane SELF, shipment live and not cancelled, sole member of a live registration
whose `amphora_create` is confirmed (PENDING Amphora return with stored `amphora_return_id`), no tracking attempt in
`submitted|verified` (the parcel may already be moving), not held (operator hold / cancellation holder), no
settlement operation, `expectedState` from the caller equal to `{method:'SELF', state:'processing'}`, pickup date ≥
today + 3 days (Europe/Madrid) and not a weekend.

## C3 Money (S2) — re-run the agreement, never re-price
New terms = `buildAgreement` over the submission's FROZEN inputs (line returned/replacement cents, stored
`return_leg_cents`, `outbound_leg_cents`, fee, tender) with `selfBooked=false`. Difference = new charged fee − old.
- If the old `owed_cents` ≥ difference (refund / credit lanes): commit directly; the new per-line `pay_cents` and
  submission totals replace the old in the commit statement (settlement pays `pay_cents`, so the deduction is exact).
- Otherwise: a Stripe Checkout for `new stripe_charge − old stripe_charge`, idempotency key `method-change:<id>`,
  metadata `method_change_id`; state `awaiting_payment` (session expiry 24 h → `expired`, nothing changed). The webhook
  gains a branch for `method_change_id` that, on a paid session, records the `order_payments` row and commits (C4).
  The cancellation planner's "one payment per submission" becomes "every payment bound to the submission or its
  method changes", each refunded by its own `payment-refund:<payment id>` key.

## C4 Commit (one statement, under the locks, re-checking C2)
Sets `return_submissions.return_method`, `return_shipments.method` = AMPHORA and the new money; inserts three
unplanned effects on the shipment with command keys bound to the change id: `amphora_approve` `collection:<id>`
(approve the PENDING return WITHOUT carrier_data → Amphora assigns the warehouse and arranges the collection),
`amphora_pickup` `<id>` (prerequisite: the approve confirmed; opens or replies on the Amphora `chn_ret` ticket with
the date, via a provider ported from `amphora-request-pickup.ts` using the portal's own AMPHORA_* env), `notify`
`collection:<id>` (prerequisite: the approve confirmed). After commit: `startEffectDispatch` for each, then
`wakeLifecycle`. The SELF wait (`workflows/returnLifecycle.ts` `selfWaitState`) treats `return_method ≠ SELF` as
ended; `reminderClaimGuard` and the day-10 alert also require SELF. Recovery covers a crash between commit and
dispatch (unplanned effects) and the wake (W2).
`amphoraApprove` gains the `collection:<id>` kind: guard = lane AMPHORA via a committed method change of this
shipment, PENDING record, same frozen request; refuses everything else (the existing SELF / domestic kinds
unchanged).

## C5 Customer-facing
`/success` reads `return_method` (already) → shows "collection booked". Email: the existing `collection` template plus
the pickup date. No cancellation email (no cancel happens). The tracking-confirmed email does not apply.

## C6 Gateway API (contract for shameless-gateway)
Auth: `Authorization: Bearer $GATEWAY_SECRET` (constant-time, like `verifyCronRequest`; new env added by Santi),
then `systemTarget('gateway:<action id>')`. All responses JSON.
- `GET /api/returns/{submissionId}/change-method/preview?method=AMPHORA&pickupDate=YYYY-MM-DD` →
  `{eligible, refusal?, oldChargedFeeCents, newChargedFeeCents, settlement: 'deduct'|'pay-link', amountCents}`.
  Read-only.
- `POST /api/returns/{submissionId}/change-method` body `{method:'AMPHORA', pickupDate, reason, idempotencyKey,
  expectedState}` → `{commandId, state, payUrl?}` (202). Refusals 409 with a code.
- `GET /api/returns/commands/{commandId}` → `running | awaiting_payment | done | failed | unknown` plus effect states
  (approve, ticket, email) and `refusal`/`error`. `unknown` = an effect is `unknown` (ops resolves with
  `resolve-effect`).

## C7 Ops alerts
Refused/failed effects alert per command (`method-change-failed:<id>`); an expired pay link alerts once
(`method-change-expired:<id>`); the ticket provider records the Amphora ticket id in the effect's `external_id`.

## C8 Tests
Eligibility refusals (each clause); deduct vs pay link from buildAgreement (refund, credit, exchange); replay and
conflict under one id; two concurrent changes → one live (pg16); webhook commit once; expired link changes nothing;
commit → three effects, SELF run ends, no reminder after; approve kind guard refuses a non-committed shipment;
cancellation after a paid change refunds both payments; API auth; `/success` shows collection.

## Open (verify before arming)
- Live: does approving a PENDING SELF-created Amphora return without carrier_data produce a collection (Eleanor's
  recipe used cancel+recreate)? One controlled case with Santi's OK before the gateway is given the secret.
- Ricardo #313268 is already handled by hand (operator hold, €24 refund): not a test candidate.
