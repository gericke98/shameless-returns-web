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

---
# REV 2 — Codex r1 (REVISE, 6 P1 + 3 P2). SUPERSEDES rev 1 where it differs.
Codex is right that the root fix is broader than an endpoint: it needs payment ownership, agreement-version fencing and
collection-confirmation state. All three are built here, not worked around.

## R2-1 Agreement version fences settlement [r1 #1]
Every agreement change (this command's commit is the first writer after acceptance) advances
`return_submissions.admission_seq` in the SAME statement that rewrites totals, line `pay_cents`,
`stripe_funded_cents` and residuals. Settlement's existing `admission_seq` CAS (`admission.ts:112`, `ledger.ts:405`)
then refuses a worker that loaded the old money. Test (pg16): a worker paused after loading old money, C4 commits,
the worker resumes → refused, zero operations; the next run pays the new `pay_cents`.

## R2-2 One payment-ownership model [r1 #2]
New table `submission_payments (submission_id, payment_id → order_payments, role 'original'|'method_change',
method_change_id NULL, PRIMARY KEY (submission_id, payment_id))`. Migration backfills one `original` row per existing
`return_submissions.payment_id`. It is THE ownership: the 0020 CHECK on `payment_id` stays for the original payment;
a submission that was free and becomes chargeable keeps `payment_id` NULL and is chargeable-by-change, so the CHECK
is widened to `payment_id IS NOT NULL OR provenance='free' OR EXISTS change-owned payment` — enforced instead by a
trigger-free rule: the commit statement asserts (`assert_true`) a linked paid payment exists when the new agreement
has `stripe_charge > old`. Both cancellation paths (`claimForCancellation` and `cancelRegistration`) read the payment
SET under their locks (in the claim statement, not before), plan one refund per payment id
(`payment-refund:<payment id>`, deduplicated by id).

## R2-3 Pay link lifecycle and paid-but-refused [r1 #3]
`method_changes` stores `stripe_session_id`, `pay_url`, `session_expires_at`, and the immutable request. The webhook
validates session id, amount, EUR and `paid` against the row, then in ONE statement: binds the payment
(`order_payments` + `submission_payments role method_change`) ALWAYS, and either commits (C4, re-checking C2) or marks
the change `refused_after_payment` with an `refund` obligation effect `payment-refund:<payment id>` + alert
`method-change-refunded:<id>`. A reconcile step (in the existing stale-proposal cron, by stored session id, via
`expireAndRead`) settles changes whose webhook never came; local age never decides. Pay-link changes require the
pickup date ≥ today + 4 days at request (link lives 24 h, date still ≥ 3 days at commit).

## R2-4 Money compares cash obligations [r1 #4]
Deduct vs pay is decided from the two agreements' Stripe obligations, not payout units: if
`new.stripeChargeCents == old.stripeChargeCents` → deduct (payouts shrink, in their own tender units); else pay link
for `new.stripeChargeCents − old.stripeChargeCents`. Codex's €10 net / €11.50 credit / €11 rise case → pay link €1.

## R2-5 Booking confirmation is state, not inference [r1 #5]
`method_changes` gains `requested_date`, `ticket_id`, `ticket_message_id`, `confirmed_date`, `confirmed_by`,
`confirmation_evidence`. Command states: `awaiting_payment → committed → approved → ticket_sent → confirmed → done`
(+ `refused`, `refused_after_payment`, `expired`, `failed`). Confirmation writers (explicit): (a) the Amphora refresh,
when the change's frozen `amphora_return_id` gets a carrier + tracking (evidence = the record); (b) an operator command
`method-change confirm --change <id> --date --by --evidence` (ticket reply). The customer email ("your collection is
booked for <confirmed date>") is inserted by the confirmation writer, never at approve. Before confirmation `/success`
says "we're arranging your collection" — `successView` reads the method change state, not `amphora_create`.
A change stuck in `ticket_sent` 3 days → alert `method-change-unconfirmed:<id>`.

## R2-6 Eligibility uses the real predicates [r1 #6]
Submission state via the centralized accepted predicate (`accepted`, after Shopify confirmation); movement via
`attemptDispatched` (includes `superseded`); `expectedState = {method:'SELF', state:'accepted'}`.

## R2-7 Method-change wake has its own identity [r1 #7]
`method_changes.wake_delivered_at`, set only after `wakeLifecycle` answers (woken or HookNotFound). Recovery selects
committed changes with it NULL, independent of lane. The SELF wait and every other wait point re-read Postgres on wake;
`return_method ≠ SELF` ends the SELF wait (existing hook primitive, no new hook).

## R2-8 Frozen physical target [r1 #8]
The command freezes `shipment_id`, `registration_id`, `amphora_return_id` at request (FKs). C4 and every effect
re-check the shipment is still a member of that registration and the registration still holds that Amphora id
(membership assert, `membership-changed` refusal). The approve and ticket providers address Amphora by the frozen
return id only (the ported ticket code never selects by order name). Approve evidence for `collection:<id>` = read-back
`internal_status` APROVED on that id with no carrier_number from us; the carrier-number reconciliation does not apply.

## R2-9 Old SELF notices and refusals [r1 #9]
C4 supersedes the shipment's unclaimed SELF effects (`notify instructions`, reminders) in the same statement
(`historical`-style `superseded` state); a claimed or dispatched instructions email makes C4 refuse
`self-notice-in-flight` (the caller may re-request later; nothing retries). Every refusal is persisted with the
immutable request (state `refused`, `refusal` code) so replay and polling stay truthful; a new attempt needs a new id.

## C8 additions
The nine interleavings above: paused settlement worker; free→chargeable payment ownership; cancellation racing a
paid change (both payments refunded once); paid-then-ineligible → refund obligation; webhook lost → reconcile;
credit-unit case; approve OK but ticket fails → no booked email, alert; confirmation by refresh and by operator;
crash before wake → recovery wakes; reissue between request and commit → membership-changed; instructions email in
flight → refusal persisted.
