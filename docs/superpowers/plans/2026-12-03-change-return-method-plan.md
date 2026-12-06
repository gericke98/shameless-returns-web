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

---
# REV 3 — Codex r2 (REVISE; cap reached). Coordinator decisions, binding. SUPERSEDES rev 1–2 where it differs.
- **R3-1 Payment relation is authoritative for EVERY writer [r2 #1].** `acceptPaidSubmission`
  (`submissionScope.ts:352`), cutover `bindLegacyPayment` (`cutover.ts:374`), the method-change payment application
  and any other binder write `submission_payments` in the same statement as today's write. `return_submissions.
  payment_id` stays as the pointer to the `original` row (kept for existing readers); a migration test + a
  postcondition (cutover (k)) assert every non-null `payment_id` has its `original` row. Both shared-payment checks
  (`claimForCancellation`, `cancelRegistration` planner) read `submission_payments`. Free = `payment_provenance='free'`
  (`schema.ts:361`). Test: a submission accepted AFTER the migration, topped up, then cancelled → both payments
  refunded once.
- **R3-2 One refund ledger, owned by the payment [r2 #2].** New table `payment_refunds (payment_id PK →
  order_payments, reason, requested_by, state undispatched|dispatched|confirmed|unknown|rejected, claim_token,
  outcome, timestamps)`; executor `lib/payments/refundLedger.ts` = claim → `refundPayment` (key
  `payment-refund:<payment id>`) → record, with the effect engine's fence/unknown rules; dispatched after commit and
  recovered by the existing `settlement-recovery` cron, independent of submission, shipment or registration state.
  Both cancellation paths and the method change INSERT into it (`ON CONFLICT (payment_id) DO NOTHING`) instead of
  calling Stripe themselves. Test: cancellation finishes before the top-up webhook, crash before refund dispatch →
  recovery refunds once.
- **R3-3 Booking confirmation only from explicit collection+date evidence [r2 #3].** Refresh records carrier
  assignment only (`carrier_assigned_at`, evidence). `confirmed_date` is written ONLY by
  `method-change confirm --change <id> --date --ticket-message <id> --by` (the operator, or the shameless-agent reading
  Amphora's ticket reply), bound to the change's frozen target. The dated customer email is inserted by that writer.
- **R3-4 Wake obligation independent of stage [r2 #4].** C4 inserts `lifecycle_wakes (id, submission_id,
  method_change_id, delivered_at)` in the commit statement; the hook payload carries `{kind:'method-change', id}`;
  recovery selects every undelivered wake regardless of the command's later stage; `delivered_at` set only after
  `wakeLifecycle` answers. Test: approve confirmed, crash before wake → recovery wakes; SELF run ends.
- **R3-5 Two Amphora identifiers [r2 #5].** The command freezes `amphora_return_id` (RET/SHP, for approve) AND
  `amphora_order_id` (the return's explicit `order_id`, `amphora.ts:109`, for tickets). Ticket lookup/create uses the
  order id; the returned ticket id is persisted and reused. Test: `RET 5` owned by `SHP 123`.
- **R3-6 One payment application, first wins [r2 #6].** `applyMethodChangePayment(changeId, session)` locks the
  command row; if a payment is already applied it returns the stored disposition (no C2 re-check, no refund);
  otherwise it decides commit vs `refused_after_payment` once. Webhook and reconcile both call it. Tests: sequential
  redelivery; concurrent webhook + reconcile (pg16).
- **R3-7 Registration-scoped exclusion for physical sends [r2 #7].** C4 sets the registration's existing
  `holder='method_change', holder_command=<change id>` (F4-4a holder mechanism) under the shared locks; reissue,
  `cancelRegistration` and customer cancel refuse `held` while it is set; it is released only from a recorded
  terminal outcome of the approve AND pickup effects, or an explicit `resolve-effect`. Test: sender paused after
  claim while reissue and both cancel paths try → all refuse; release after outcome.
Build order: B1 foundations (R2-1 fence, R3-1 relation, R3-2 refund ledger, R3-7 holder) → B2 command + effects +
confirmation + wake (C1–C5, R2-3..R2-9, R3-3..R3-6) → B3 gateway API (C6) → one Codex code review.
Live check before arming (unchanged): approve-without-carrier on one controlled case with Santi's OK.

## R3-8 Gateway contract review (shameless-gateway-87, 2026-12-03) — all 7 accepted (coordinator, binding; builds in B3)
1. `GET /api/returns?shopifyOrderId=<gid>` → `[{submissionId, method, state, amphoraReturnId, amphoraOrderId}]`,
   read-only; never by order name.
2. Preview returns `agreementVersion` (= `admission_seq`) and `currency:'EUR'`. POST carries `expected
   {agreementVersion, oldChargedFeeCents, newChargedFeeCents, settlement, amountCents}`; the request statement
   compares it under the locks; any difference → refusal `price-changed`, persisted like every refusal.
3. Same key + different body → **422 `idempotency-conflict`** (distinct from 409 refusals); a closed refusal-code enum
   (`RefusalCode` union, exported in the API doc) — the enum is generated from the type, no free-text codes.
4. GET command echoes the immutable request, `terminal: boolean`; unknown id → 404 `{"error":"command-not-found"}`.
   The command row (accepted or refused) is written in the SAME transaction that decides the POST's answer; for a
   pay link the row is inserted `awaiting_payment` first, then the Stripe session (idempotency key
   `method-change:<id>`) is attached by CAS, so a lost response is always findable.
5. returns-web sends the pay-link email (effect `notify pay-link:<id>`, owned by the command); POST/GET return
   `payUrl` + `payExpiresAt`. Email copy → Santi (with the D4 copy batch).
6. `POST /api/returns/commands/{id}/confirm {date, amphoraTicketId, ticketMessageId, by, idempotencyKey}` — the same
   function as the CLI; it READS Amphora to verify the ticket belongs to the frozen `amphora_order_id` and the message
   exists on it; same replay/conflict rules; confirm attempts are their own idempotent rows.
7. `pickupDate` = Europe/Madrid calendar date; refusal codes `pickup-too-soon`, `pickup-weekend`,
   `pickup-too-soon-for-pay-link`; Bearer `GATEWAY_SECRET` (gateway stores it as RETURNS_WEB_SECRET); NO customer
   email/address in any response (ids and money only).
The gateway will not call POST until the live approve-without-carrier check has passed and is recorded.

## B1 record (feat/change-method dbfd45b R2-1, 5a156c3 R3-1) + R3-7 revised (coordinator, binding)
Accepted divergences: worker played through ledger phases (R2-1 test); `method_change_id` FK deferred to B2;
`CancellationMember.payments[]` + `unbound-payment` refusal; postcondition (k) and the in-migration DO check;
refund resolution as its own operator script; `confirmed` may close a `rejected` refund paid by hand ONLY via
`resolve-payment-refund` with evidence.
**R3-7 revised.** `holder` lives on `return_submissions`. C2 already requires the change's submission to be the SOLE
member of its registration, so holding the submission is holding the parcel. New column
`return_submissions.holder_method_change uuid → method_changes(id)`; CHECKs: `holder='cancellation'` ⇔
`holder_command IS NOT NULL`, `holder='method_change'` ⇔ `holder_method_change IS NOT NULL`. Reissue gains a holder
check; the customer claim maps `holder='method_change'` → refusal `held` (other holders unchanged). Release only from
the recorded terminal outcomes of the change's approve and pickup effects, or `resolve-effect`. Moves to **B2** (it
needs `method_changes`).
R3-2 sender: `lib/server/refundPayment.ts` gains a classified sender `sendPaymentRefund → confirmed | rejected |
not-sent | ambiguous` (Stripe error type + status; a refund already existing under our idempotency key = confirmed);
`refundPayment` keeps its signature by delegating, so existing callers stay green.

## R3-2 record (61f7d05 sender, 6663a9d ledger, 5904a63 recovery, a878e93 both cancel paths) + follow-ups
Accepted divergences 1–4, 6–8, 11 (see commit bodies). Divergence 5 (obligations recorded after the Amphora cancel in
their own transaction; crash window covered by the 1 h stuck-cancellation alert / command re-run) → judged in the
Codex code review. Follow-ups decided (coordinator): `blocked` class (401/403/no client) alerts once per payment
(`payment-refund-blocked:<payment id>`) and stays undispatched; the customer cancel answer carries refund states only
(no payment ids); a pg16 race test for the ledger claim.

## B1 DONE (feat/change-method @ 39530ec): coordinator gates tsc 0, eslint 0, 209 files / 2180 passed.
Follow-ups 302b4fb (blocked class + one alert), ecece2a (customer answer `{refunds:[{state}]}` with public states
refunded | pending | needs-support — ACCEPTED; describeError for detail), 39530ec (pg16 claim race, 8 rounds).
**B2 scope (binding):** C1, C2 (with R2-6), C3 (R2-4), C4 (R2-1 helper `rewriteAgreementStatement`), C5, C7, R2-3, R2-5,
R2-7→R3-4, R2-8→R3-5, R2-9, R3-3, R3-6, R3-7 revised, R3-8 items 2/4/5/6 at the domain level (expected money,
immutable request + terminal, pay-link email effect, confirm function used by CLI and later API). Method-change
payments write `submission_payments role method_change` and refunds go through `payment_refunds`.
Customer copy (pay-link email, "arranging your collection", "collection booked for <date>") is built as templates
marked PENDING SANTI and shown to him with the D4 batch before arming.

## B2 record, part 1 (432c7fe schema, c8633f5 request + pay link) — coordinator decisions
Accepted divergences 1–9, 11: cancellation holder without command (customer cancel sets it), effects carry
`method_change_id`, `onlyIf` params, eligibility codes + `state-changed` in the closed union, too-soon before weekend,
payment application does not re-read Amphora (approve read-back does), Amphora read failure → `unavailable`, order
credential minted at entry points (credential factory), post-commit follow-up failures retried by replay/reconcile,
reconcile reads Stripe only.
**Divergence 10 decided:** a top-up below `STRIPE_MINIMUM_CENTS` follows `buildAgreement`'s existing waiver
(`waived_cents`), recorded on the change; it never makes a pay link. Same rule the agreement already applies.
Remaining B2: sections 4–11 + final gates.

## B2 record, part 2 (10eb25d §4, 8384f00 §5, cf02771 §6, 03eeca9 §7, 927154b §8, fac7f5b §9, c3ce388 §10, 8ae289e §11)
Accepted divergences 1–11: ticket message identity = Amphora's message `date` + `side:'amphora'` (Amphora messages
carry no id; same as the agent's tickets.py) → Codex to judge; ticket id = listing `gap` read back after create;
approve confirmed from the PATCH answer when already APROVED, else engine read-back; >1 open order ticket → change
fails + alert (never picks one); claim-guard refusal fails the change; booked email refused → change stays
`confirmed` + effect alert; refresh never confirms (R3-3); holder on the submission (R3-7 revised); unconfirmed clock
= pickup outcome time, in lifecycle-recovery; reminder wording; paid change supersedes its unsent pay-link email.
**Divergence 12 decided (root, ordering):** F4-2/3 + 17track + change-method deploy in ONE cutover. No SELF run will
ever exist on code that lacks the method-change wake, so no compatibility path is built. Migrations in order:
0020 → 0021 → 0022 → 0023 → 0024 → 0025, all before the code serves.
Pre-existing, not a gate: `tsconfig.scripts.json` cannot resolve `workflow` (59 errors, unchanged since base).
Customer copy PENDING SANTI: lib/emails.ts buildMethodChangePayLinkEmail / buildCollectionArrangingEmail /
buildCollectionBookedEmail; i18n success.collectionArranging / success.collectionBookedFor.
Next: B3 (C6 + R3-8 API) → coordinator gates → ONE Codex code review of ba0a053..HEAD.

## B3 record (4ca6aef..887b0f1; doc docs/api/returns-gateway.md) + W-10 (coordinator, binding)
Accepted divergences 2–9 (ids in error bodies, 503 unavailable without detail, full state list + effectUnknown,
replay status, non-UUID handling, amphoraOrderId from the frozen change only, listing scope + strict query,
behaviour-neutral domain additions, GATEWAY_SECRET read like CRON_SECRET).
**W-10 — B2 divergence 10 was NOT implemented; build it.** `settlement ∈ deduct | pay-link | waived`
(`CHANGE_SETTLEMENTS`, 0025 CHECK edited in place — unapplied — and request types). Rule, from the two agreements:
top-up = `new.stripeChargeCents − old.stripeChargeCents`. top-up = 0 and no waiver change → `deduct`; top-up ≥
`STRIPE_MINIMUM_CENTS` → `pay-link` for exactly that; 0 < top-up < minimum → `waived`: the rewritten agreement keeps
`stripe_charge_cents` = old and adds the top-up to `waived_cents`, `amountCents` = the waived amount, no Stripe call.
A change whose new agreement waives more than the old (`new.waivedCents > old.waivedCents`) is also `waived`, with
`amountCents` = the increase. Preview, POST `expected` and GET report it; the doc regenerates from the list.
Tests: rise of 30 cents on a paid exchange → waived, no pay link, admission pays the new pay_cents; owed 480 / leg
500 → waived 20; ≥ minimum → pay-link; revert proofs.

## Codex code review (283822e): NOT SHIP, 4 P1 + 4 P2 — fix decisions (coordinator, binding)
- **K1 Cancellation owns its refunds [P1].** Both cancel paths run on ONE durable command: the customer cancel also
  creates a `registration_commands` row (kind `customer-cancel`) at claim, with the frozen payment set in the claim
  statement. Refund obligations are inserted at claim in a new ledger state `conditional` (never dispatchable); the
  statement that records the Amphora cancel `confirmed` flips them to `undispatched`; a `rejected` cancel marks
  them `void` (kept, audited). `settlement-recovery` resumes unfinished commands (dispatched past
  fence → unknown + alert; confirmed but not finished → finish + activate). B1 divergence 5 is REVOKED.
- **K2 One refund-object classifier [P1].** Created and recovered refund objects go through the same
  `classifyRefund(status)`: succeeded/pending → confirmed (pending recorded as such), failed/canceled → rejected with
  the rejected-refund alert, even when the identity key matches.
- **K3 Booking is an explicit parcel fact [P1].** `parcel_registrations.collection_confirmed_at`,
  `collection_confirmed_by`, `collection_evidence`. Every `milestone:collection` producer (refresh, parcelNotify) reads
  it, never carrier assignment. Writers: (a) a change-owned registration — ONLY `confirmMethodChange`; (b) a normal
  AMPHORA-lane registration — refresh on carrier assignment with evidence `amphora:carrier-assigned` (TODAY's
  behaviour, preserved, named explicitly). **Open for Santi:** should normal-lane collections also wait for ticket
  confirmation before "collection scheduled" (Eleanor #310741 says carrier assignment ≠ collection)?
- **K4 Booking belongs to the live target [P1].** `confirmMethodChange` and the booked-notice claim re-check under
  the shared locks that the change's frozen `registration_id` is still the shipment's registration and live; reissue
  and both cancels, in their own statements, move a non-terminal change to `failed` (`target-replaced` /
  `cancelled`), supersede its unsent notices and alert. `/success` reads only a change whose target is current.
- **K5 Confirmation evidence [P2].** Confirm snapshots the ticket's Amphora-side messages into an immutable
  `method_change_observations` row (our id, full bodies, read time). The operator/agent attests collection + date
  naming the observation id and the message `date`; if more than one Amphora-side message in that observation has
  that `date`, confirm REFUSES `message-ambiguous` (never picks). The stored evidence is the matched message body.
- **K6 SELF-only notices are a typed set [P2].** `SELF_ONLY_NOTICES` = instructions, reminder, tracking-rejected,
  tracking-in-use-to-customer (every SELF-purpose notify); one definition used by in-flight refusal, atomic
  supersession and the claim guard (lane must be SELF).
- **K7 Pay-link creation outcome [P2].** The session expiry is computed at creation time (now + 24 h), never from
  `created_at`. Creation outcome classified: definitive not-sent → change `failed` (`pay-link-not-created`), slot
  released, alert; uncertain → reconcile by idempotency key `method-change:<id>` within Stripe's 24 h key window, then
  `unknown` + alert for operator resolution (`resolve-method-change`).
- **K8 Public request echo [P2].** GET echoes only closed fields (submissionId, method, pickupDate, expected);
  `reason` is stored privately and never returned. Privacy test seeds customer data inside `reason`.

## K record, part 1 (fa3f29b K2, 050c56b K8, 4200111 K6, 44b6d40 K7, c1efaa1 K5) — 232 files / 2441 green ×2
Accepted divergences: K2 `requires_action` → ambiguous; K6 set = instructions, reminder, tracking-rejected,
tracking-confirmed ("tracking-in-use-to-customer" does not exist — tracking-in-use is ops-only); K8 also withholds
expectedState/requestedBy; K7 24 h window from the key's first use, `blocked` state + one alert, `unknown` is
non-terminal and holds the slot, a session paid while `unknown` applies only after the operator attaches it
(`scripts/resolve-method-change.ts`); K5 a ticket listed twice → `ticket-not-on-order`. 0025 edited in place (unapplied).
**K4 scope decided:** applies to committed | approved | ticket_sent | confirmed (failure `target-replaced` /
`cancelled`); `awaiting_payment` stays with the payment step's existing recheck (refuse after payment + refund) —
failing it would strand a payment.
Remaining: K4, K3 (migration 0026), K1 (`conditional`/`void` ledger states in 0026, not 0024).

## N1 — normal-lane collections are confirmed before "scheduled" (Santi 2026-12-04, supersedes K3's normal-lane writer)
Santi chose "Ticket + confirm". Amphora's API exposes no collection date/booked field for a return (company-api.yaml:
only SHIPPED_PUDO), and the portal never asks the customer for a date, so the only evidence is Amphora's ticket reply.
- **Booking is a registration fact, not a change fact.** `parcel_registrations.collection_confirmed_at/_by/_evidence`
  + `collection_confirmed_date` (0026). ONE domain writer `confirmCollection(registrationId, observationId,
  messageStamp, date, by, key)`; `confirmMethodChange` becomes a caller of it (change state moves in the same
  transaction). Observation + ambiguity rules of K5 apply unchanged (observation table keyed by registration).
- **Ask:** every AMPHORA-lane registration whose approve is confirmed plans one `amphora_pickup` effect
  (`collection-ask:<registration id>`) on the frozen Amphora ORDER id, asking Amphora for the booked collection date
  (no requested date). Change-owned registrations keep their own pickup effect (requested date) — never two asks.
- **Tell:** `milestone:collection` for AMPHORA is planned ONLY by `confirmCollection`, and its copy names the date
  ("booked for <date>"). Carrier assignment never plans it (refresh writes `carrier_assigned_at` only, for every
  lane). The change-method `collection-booked` email and the normal-lane milestone become ONE notice
  (`milestone:collection`), so a change never gets two booked emails. Copy PENDING SANTI.
- **Chase:** `collection-unconfirmed:<registration id>` 3 days after the ask's recorded outcome (replaces the
  change-only alert; one alert per registration).
- **Who confirms:** shameless-agent via `POST /api/returns/registrations/{id}/confirm-collection` (gateway auth,
  same contract as the change confirm) or ops via `scripts/collection.ts confirm`.
- **Cutover:** AMPHORA registrations already past approve and not yet RECEIVED get the ask at cutover (census list
  for ops review first, like A3); none gets an automatic "scheduled" email.
- CORREOS and SELF lanes unchanged.

## N1 REV 2 (Codex round 1: REVISE, 4 P1 + 3 P2 — scratchpad/codex-n1-r1.md). Supersedes N1 where they differ.
**One owner: `collection_requests`** (0026). Columns: `id`, `registration_id` UNIQUE (one request per parcel, ever,
terminal states included), `order_id`, `owner` ∈ normal | method_change, `method_change_id` (NOT NULL iff owner =
method_change), `amphora_return_id` + `amphora_order_id` (both frozen, NOT NULL), `requested_date` (method change
only), `state` ∈ planned | asked | confirmed | failed | invalidated, `ticket_id`, `confirmed_date`,
`confirmation_id`, `failure`, timestamps. Ownership never changes after insert; terminal states keep it.
- **R2-1 Prerequisite + ids (P1-1).** Normal AMPHORA registrations are auto-approved inside `amphora_create`. Its
  confirmation already reads the Amphora return back; it now also records the read-back's explicit `order_id`
  ("SHP <n>") and status, and in the SAME statement inserts the `planned` request (owner normal) when the status is
  APROVED or later. No read-back order id → no request + alert `collection-order-unknown:<registration>`; never
  derived from order name, return id or a member shipment. A method change inserts its request at commit (owner
  method_change, ids from the change's frozen read). The pickup effect is owned by `collection_request_id`
  (0026 replaces `method_change_id` on pickup effects; approve effects keep `method_change_id`). Ticket id: the
  documented create response's id, verified by reading the ticket back and checking its order.
- **R2-2 One ask (P1-2).** The registration UNIQUE is the guard: both planners `INSERT … ON CONFLICT
  (registration_id) DO NOTHING` under the shared locks, and a method change whose registration already has a
  request REFUSES `collection-already-requested` at request time (eligibility) and at commit. Tests: concurrent
  planners; change in approved / ticket_sent / failed / done.
- **R2-3 Exclusion + invalidation (P1-3).** Physical-operation exclusion moves to the registration:
  `parcel_registrations.holder_kind` ∈ collection_request | registration_command, `holder_id`. The pickup sender
  claims it; reissue, both cancel paths (K1) and settlement admission refuse `held` while set; released only by the
  ask's recorded outcome or resolve-effect. The method-change submission holder (R3-7) stays for the change's own
  approve/commit window. K4 invalidation targets the request: reissue/cancel move a non-terminal request to
  `invalidated` (and its change per K4), supersede its unsent notices. Booking failure never creates a refund;
  only a confirmed cancel activates K1 obligations; paid-after-cancellation refund path unchanged.
- **R2-4 Notices + cutover (P1-4).** Every AMPHORA `milestone:collection` claim requires the registration's request
  `confirmed` and freezes `confirmation_id` into the notice; anything else is withheld. Cutover dispositions for
  existing AMPHORA `milestone:collection`: unsent/queued → superseded (reason `awaiting-confirmation`); dispatched or
  unknown → left to ops resolve, request marked `notice_unresolved`; sent / historical → kept, request flagged
  `already_notified` so confirmation records the fact but plans no second email. Census: AMPHORA registrations past
  approve, not RECEIVED; ops approves the list; apply re-checks eligibility under locks (live, not cancelled/
  superseded, not moving/received) and inserts with ON CONFLICT — idempotent on rerun. Tests: queued unconfirmed
  milestone, historical notice, unknown send, cancel between census and apply.
- **R2-5 Confirm contract (P2-5).** Keep the single-call read-and-persist contract: `confirmCollection(requestId,
  ticketId, messageStamp, date, by, key)` reads Amphora, writes the immutable observation (now keyed by request),
  then the attempt row (own id, caller key; replay = stored answer; same key/different body = conflict). Binding:
  ticket's order = request's frozen `amphora_order_id`. One `confirmed` per request (partial unique). The stamp
  selects within the observation; ambiguity refuses. `confirmMethodChange` is removed; the gateway confirm route
  takes the request id (`POST /api/returns/collection-requests/{id}/confirm`); doc regenerated.
- **R2-6 Change completion (P2-6).** The milestone notice carries `collection_request_id`. Its outcome writer, in the
  same statement, moves an owning change: sent → `done`; suppressed by a later milestone → `done`
  (`superseded-by-journey`); `already_notified` at confirmation → `done`; rejected/unknown → change stays
  `confirmed` + effect alert. Recovery and the GET command doc list these.
- **R2-7 Consumers (P2-7).** `/success` for AMPHORA reads the request: arranging (planned/asked) / booked for
  <date> (confirmed). The dated booked email renders without a tracking number and adds it when present.
  CORREOS and SELF unchanged; tests pin that.

## N1 REV 3 — coordinator decisions after the 2-round cap (Codex r2: scratchpad/codex-n1-r2.md; 5 CLOSED, 2 OPEN, 1 NEW)
- **R3-a Current target (OPEN P1-3).** ONE predicate `collectionTargetCurrent(request)`, evaluated under the
  frozen-member locks by the pickup claim, `confirmCollection` and the milestone notice claim: registration live
  and not superseded; `request.amphora_return_id` = the registration's current Amphora return id; membership
  unchanged since the request froze it; no cancellation command on the registration past claim. Non-terminal =
  planned | asked | confirmed-while-its-notice-is-unsent. Reissue and BOTH cancel paths invalidate any non-terminal
  request in their own statement (K1: in the cancel-claim statement, not at confirmation), keeping
  `confirmation_id` + evidence. Holders are reciprocal: a pickup claim refuses while a registration_command holds;
  a cancel/reissue claim refuses while a collection request holds; an `unknown` send keeps the holder until
  resolve-effect. Existing exact-ticket + awaiting-confirmation checks stay.
- **R3-b One logical notice (OPEN P1-4).** The AMPHORA `milestone:collection` effect row is INSERTED with the
  request, in state `planned` with prerequisite `collection-confirmed:<request id>` (unclaimable until then);
  confirmation writes `confirmation_id` onto that SAME row. No supersede-then-reinsert; the 0020 key is never
  reused. Cutover: an existing unsent AMPHORA `milestone:collection` row is re-bound to its request's prerequisite
  (same identity); dispatched/unknown rows resolve through the existing resolve-effect outcomes (sent → request
  `notice_effect_id` set, completion per R2-6; proven not-sent → back to planned-with-prerequisite); sent/historical
  rows → `notice_effect_id` set, confirmation plans nothing. The `notice_unresolved`/`already_notified` flags of
  REV 2 are DROPPED — the effect's own state is the truth.
- **R3-c Collectible (NEW P2).** ONE predicate `collectible(registration)`: Amphora status exactly APROVED (from the
  read-back being recorded) AND no movement fact (TRAVELLING/RECEIVED/FINISHED, carrier movement) on the
  registration. Used by normal planning, cutover apply and the pickup claim. Test: delayed create recovery after
  movement/receipt plans no ask.
Build order: finish K4 → K1 → K3 (change-owned part), then N1 (REV 2 + REV 3) as one build; then ONE Codex code
review of the whole branch.

## K record, part 2 (e4d505b K4, 9ac362d K1, 19c581f K3 change-owned) — 236 files / 2482 green ×2, build 0
Accepted divergences: K4 refusal named `target-not-current`; K1 recovery refuses a never-sent customer-cancel after
the fence, leaves an operator's never-sent amphora_cancel to re-run; one open command per registration across both
kinds; a second finishCancellation throws; R3-a applied (change failed `cancelled` in BOTH claim statements, reciprocal
holders incl. unknown sends). Migration 0026_cancel_commands_and_collection.sql refuses to run over any unfinished
registration command (finish/resolve them on the old code first). K3 one predicate lib/parcels/collectionFact.ts
(booking recorded OR CORREOS-only), read by refresh, the Correos producer and the claim guard; only writer today =
confirmMethodChange.
**Branch state at 19c581f: normal AMPHORA lane sends NO "collection scheduled" email** (no writer yet) — intended
interim, closed by N1 (REV 2 + REV 3). NOT shippable until N1 is built. Also open until N1 R3-b: a change-owned
parcel can get both the booked email and milestone:collection.

## N1 build record (aceb9c4 A+B, c477c08 div-6 fix, d706a81 C, e22ccaf D) — 239 files / 2537 green ×2, tsc 0, eslint 0, build 0
Accepted: A+B 1–5,7,8; div 6 fixed (ask hold inside insertAdmission's CAS, pg16 race test). C-1 booking lives only on
the request, change gains `completion`; C-2 gateway: `POST /api/returns/collection-requests/{id}/confirm`,
`messageStamp`, `requestId`, 404 `collection-request-not-found`, old `/commands/{id}/confirm` removed → shameless-gateway
must move (tell it after the code review); C-3 GET command adds collectionRequestId + completion; C-4 CLI
scripts/collection.ts; C-5 unowned non-CORREOS notice = definitive no + alert; C-6 nullable consequence alert;
C-7 normal AMPHORA lane now sends the PENDING-SANTI booked copy (approved "programada" copy retired) — copy approval
is a cutover gate; C-8 membership change during confirm → 503, nothing stored; D-1 `/success` view
collection-requested; D-2 census reads Amphora for pre-N1 order ids; D-4 already-notified parcels still get the ask
(confirmation emails nothing); D-5 approval = reviewed file + --approved-by actor; D-6 census status range.
**D-3 decided:** a pre-cutover notice that is refused/rejected/superseded on a collectible parcel gets census
disposition `notify-by-hand` (explicit, listed for ops); its key is never reused. Low volume; recorded, not patched.
Next: ONE Codex code review of 283822e..e22ccaf (K1–K8 + N1) → then gateway hand-off.

## Codex code review 2 (283822e..e22ccaf): NOT SHIP, 2 P1 + 2 P2 — fix decisions (coordinator, binding)
- **Q1 [P1] cancel outcome.** One Amphora cancel classifier, same semantics as the engine's: only evidence that the
  cancel did NOT happen (a definitive 4xx refusal, or a read-back showing the return not cancelled) → rejected/void;
  5xx, network, timeout, unknown shape after send → `unknown` (holds + conditional refunds kept, alert, resolve-effect).
- **Q2 [P1] reissue vs cancellation.** Reissue uses the SAME shared held predicate as the cancel claims
  (lib/cancellation/held.ts), so an open cancellation command refuses reissue under the common locks. The cancel
  command freezes its `registration_id` + members at claim; finishing acts ONLY on that frozen registration — never
  the shipments' current registration.
- **Q3 [P2] Checkout attempt.** Persist `checkout_attempted_at` (attempt marker) BEFORE the Stripe call in its own
  committed statement. A recorded attempt with no recorded outcome past the key window → `unknown` + alert (operator
  resolves via resolve-method-change), never `failed`. `failed / pay-link-not-created` only from a classified
  definitive rejection of THAT attempt.
- **Q4 [P2] cutover observation.** Census carries the Amphora read-back (status + order id) in the file; apply writes
  it through the shared registration-fact writer under the parcel locks BEFORE planning, and `collectible` reads the
  resulting facts. A RECEIVED/TRAVELLING read-back plans nothing.
- **Deploy premise (Codex):** 0025–0027 were edited in place → cutover checklist step: verify with information_schema
  that `method_changes`, `collection_requests` and `registration_commands.payments` do NOT exist on ShamelessReturns
  (and no preview branch applied them) before applying 0025 → 0026 → 0027.

## Q record (6636256 Q1, 6075918 Q2, 1fc70b6 Q3, 136dd93 Q4) — 242 files / 2575 green ×2, build 0
Accepted divergences: Q1 429 / never-sent / unconfigured → rejected (nothing happened at Amphora); Q2 reissue also
refuses open/manual settlement holds (one shared predicate); Q3 `checkout_attempt` uuid fences outcomes, past the key
window an ambiguous attempt goes to `unknown` without calling Stripe; Q4 census carries `fact_version`, `unread`
disposition, every refresh records the read-back order id. 0025 edited in place (checkout_attempt columns + CHECK).
Codex code review for this round is spent; findings closed by failing-first tests. Branch is feature-complete for
the cutover pending Santi's copy approval, gateway hand-off and the cutover gates.

## Gateway contract update (15d05f6) — supersedes R3-8 item 1, R3-8 item 6 and the C-3 field list
- Listing entry: `{submissionId, method, state, amphoraReturnId, amphoraOrderId, collection}` where `collection` =
  null | `{requestId, state, askTicketId, amphoraOrderId, confirmedDate, owner}`, bound submission → live shipment →
  live registration → request (stable ids; one shipment per submission, one request per registration — schema UNIQUEs).
  The top-level `amphoraOrderId` stays change-only; gateways use `collection.amphoraOrderId`.
- Command GET adds `askTicketId` (request's ticket_id, null until asked).
- Confirm: `POST /api/returns/collection-requests/{id}/confirm`, `messageStamp` (exact raw Amphora `date`),
  `idempotencyKey` RFC 9562 UUID (zod v4), `by` non-blank free text. `ticketMessageId` and `/commands/{id}/confirm` are
  SUPERSEDED.

---

## G2 — gateway recovery: attempt lookup + key fence (2026-12-05, against 15d05f6)

Source: shameless-gateway-c5's Codex review of its gateway plan (relayed 2026-12-05). Both gaps concern a POST whose answer the caller lost (timeout / 5xx).

**Already true (no change):**
- A replay of the SAME POST with the same key and body is safe. The decision INSERT is `ON CONFLICT (id) DO NOTHING` on the key (method_changes.id, collection_confirmations.id), followed by `answer()`.
- 422 `idempotency-conflict` is produced only after a stored row under that key was read (request.ts `answer`, confirm.ts `answer`). Doc: "422 ⇒ a stored decision exists; GET it".

**G2-1. Confirm attempt lookup.** `GET /api/returns/collection-requests/confirmations/{confirmationId}`, gateway-authenticated like `commands/{id}`.
- Reads `collection_confirmations` by id only. The row is immutable and never deleted, so it stays readable after the request is invalidated or the parcel is reissued.
- Answers `{confirmationId, requestId, outcome: 'confirmed'|'refused', refusal, date, ticketId, messageStamp, bySha256, createdAt}`.
  - `date`, `ticketId` and `messageStamp` come from the stored canonical `request`.
  - `bySha256` = lowercase hex SHA-256 of the stored `request.by` UTF-8 bytes (node:crypto). `by` itself is never returned (K8).
- 404 `confirmation-not-found`.
- One reader, `readConfirmation(id)` in lib/collection/confirm.ts. The POST's `answer()` uses it as well.

**G2-2. Key fence: absence becomes a stored fact.**
- Migration `0028_gateway_key_fences.sql` (additive):
  `command_keys (kind text CHECK kind IN ('method-change','collection-confirmation'), id uuid, fenced_at timestamptz, fenced_by text, created_at timestamptz DEFAULT now(), PRIMARY KEY (kind, id), CHECK ((fenced_at IS NULL) = (fenced_by IS NULL)), CHECK (fenced_by IS NULL OR fenced_by ~ '[^[:space:]]'))`.
  An immutability trigger allows no UPDATE and no DELETE.
- **Claim inside the decision.** Both deciding transactions (requestMethodChange's `decide` transaction; confirmCollection's transaction) take two statements, placed BEFORE their locks:
  - `INSERT INTO command_keys (kind, id) VALUES (...) ON CONFLICT (kind, id) DO NOTHING`;
  - `SELECT assert_true(NOT EXISTS (SELECT 1 FROM command_keys WHERE kind=… AND id=… AND fenced_at IS NOT NULL), 'fenced:<kind>:<id>')`.
  The primary key serialises a claim against a fence. The second inserter waits for the first to commit or roll back, and READ COMMITTED gives the next statement a fresh snapshot. RG001 carrying exactly that message maps to outcome `{kind:'fenced'}`, so nothing is decided, charged or sent.
  Pre-check (an optimisation only, not the authority): before the Amphora read, a stored fence answers `fenced` at once.
- **Fence.** `fenceKey(kind, id, by)` in a new lib/gateway/fence.ts runs one transaction:
  - `INSERT INTO command_keys (kind,id,fenced_at,fenced_by) VALUES (…, now(), by) ON CONFLICT DO NOTHING RETURNING id`.
  - Inserted → `{fenced:true, fencedAt}`.
  - Not inserted → read the key's row. A fence → `{fenced:true}` (idempotent). A claim → read the decision row (method_changes / collection_confirmations) and return it as GET would, `{fenced:false, command|attempt}`.
  - A claim whose decision row is missing cannot exist: claim and decision commit in one transaction. If it is seen anyway, the answer is 500 with an ops alert, never a fence.
- **Routes:**
  - `POST /api/returns/commands/{commandId}/fence` and `POST /api/returns/collection-requests/confirmations/{confirmationId}/fence`.
  - Body `{by}`: non-blank, the same rule as the confirm `by`. The id must be a strict uuid (zod v4 `z.uuid()`).
  - 200 with the answer above. A POST to a fenced key gets 409 `fenced`.
- **CLI:** scripts/collection.ts confirm and the method-change CLI hit the same claim, so a fenced key refuses there too. No CLI fence command.
- **Keys not covered:** preview (writes nothing). Customer cancel commands are not gateway-posted, so they are out of scope.
- **Doc:** docs/api/returns-gateway.md gets both routes, 409 `fenced`, the 422 statement, and the recovery recipe: lost answer → GET → 404 → fence → `fenced:true` means "did not happen", a fact; `fenced:false` gives the decision.
- **Tests:**
  - fence then POST → 409, and zero rows in method_changes, submission_payments, shipment_effects and collection_*;
  - POST then fence → the stored decision;
  - concurrency: fence and POST racing on two connections; exactly one wins, and both answers agree;
  - fenced key replay;
  - a GET of a confirmation after its request is invalidated;
  - bySha256;
  - every route's 401/503 gate.

Primitive (rule 2): Postgres primary-key uniqueness plus READ COMMITTED re-check, the same mechanism the existing `ON CONFLICT (id)` replay uses. No advisory lock and no timeout. This is the store-side half of the idempotency-key pattern (cf. Stripe idempotency keys); no library primitive fits a cross-call abandon.

### G2 REV 2 (Codex r1 REVISE: P1 + P2, both adopted)

- **R2-1 (P1) — every decision has an unfenced key, by construction.**
  - (a) Adoption: G2 ships in the SAME cutover deploy as 0025–0027, and 0028 runs with them inside the pause. method_changes and collection_confirmations do not exist on prod before that deploy, so no pre-G2 writer ever writes them on prod.
  - (b) 0028 backfills in its own transaction: `INSERT INTO command_keys (kind,id) SELECT 'method-change', id FROM method_changes UNION ALL SELECT 'collection-confirmation', id FROM collection_confirmations ON CONFLICT DO NOTHING`. This covers preview branches that already hold rows.
  - (c) The fence's own definition is "no decision exists". Its INSERT is `… SELECT … WHERE NOT EXISTS (decision row with that id)`, so a fence never succeeds over a stored decision, even one with no claim.
  - Tests:
    - a fence on a pre-existing decision with its key row deleted answers the decision, not `fenced`;
    - a fence on a backfilled key answers the decision.
- **R2-2 (P2) — capability and shape.**
  - `fenceKey(target: SystemTarget, kind, id, by)`. The route mints `systemTarget('gateway-fence')` after `gatewayRefusal`; `by` is attribution only.
  - One fixed `writeDb(target).transact([...])` batch: the fence INSERT (with R2-1c) `RETURNING`. After commit, the JS branches on the result: inserted → `fenced:true`. Otherwise it READS the key row and the decision via the shared projections (`readCommand` + the commands GET body mapper, extracted to lib/server/gatewayReturns.ts or a sibling; `readConfirmation` + its mapper).
- **R2-3** RG001 → `fenced` only when SQLSTATE is RG001 AND the message equals the locally built `fenced:<kind>:<id>`. Every other RG001 propagates.
- **R2-4** Doc: the pre-check prevents a decision and every mutating provider call. An Amphora READ already in flight can still overlap a fence.
- **R2-5** Add a two-connection identical-key POST regression: one agreement-version increment, one wake, one effect set (the safety rests on commit.ts commitPending's wake guard).

### G2 build record (2026-12-05)
- Commits: d648ce7 (0028, claim in both deciding transactions, readConfirmation), 97374c6 (fence, lookup routes, 409 fenced, doc), b8625f8 (tests), then 839fcf2 (test-only: `weekdayAfter`, so weekend runs no longer collide on dates; this fixed 3 failures that also failed on 15d05f6).
- Implementer deviations, accepted by Codex: claim helpers in lib/gateway/commandKeys.ts (import cycle); pre-check after the stored-answer read and before not-found; a repeat fence returns the stored fencedAt; 500 `key-inconsistent` + ops alert; 409 bodies carry the key; non-uuid fence id → 400.
- Checks: new tests 70/70 (38 PGlite + 5 pg16 races + shape/doc); revert proof: removing the claim fails all 5 race tests; full suite 2626 passed / 3 failed (the date collision, now fixed) / 1 skipped; tsc 0; eslint 0.
- Codex code review (codex-g2-code.md): SHIP, no P1/P2, every mechanism FOUNDATION. It relies on R2-1a.
- **Cutover checklist:** 0028 runs right after 0027 inside the same pause, before the deploy.
- Pushed to origin/feat/change-method @ 839fcf2. 0028 is applied on the preview branch DB.

### Copy approval (2026-12-05)
Santi approved every PENDING SANTI text ("ok to all"), plus: 3b with no markdown asterisks, and 1c retires "programada" on the normal lane. Markers removed; the test now asserts that none remain. Cutover gate "copy approval" is CLOSED.

### Live approve-without-carrier check: decided (Santi, 2026-12-06)
The FIRST real change-of-method case after the cutover IS the live check, with Santi watching. No synthetic case: Amphora approvals are irreversible and a fake return becomes a real ticket. History: the only empty-body PATCH approve, #310905 (2026-07-30), got no carrier, before Amphora fixed assignment in August. The design copes either way: the ask ticket plus confirmation gates "booked". If it fails, refund the collection fee; the customer keeps the SELF label. Gate CLOSED on that basis.

### OPEN before cutover: collection vs drop-off (2026-12-06)
57/84 Amphora returns are DHP (DHL Parcel, 10 EU countries), 27 UPS. #313772 (DE) and #313044 (IT), both DHP, got a drop-off label to print, while our emails (live collection email; the approved 1c and 2c texts) say "courier collects, nothing to print". Amphora exposes no pickup/drop-off field (company-api.yaml). Santi OK: ask Amphora on a ticket; until then the wording must cover both. Never infer the service from the carrier name (rule 4).

### Collection vs drop-off: evidence (2026-12-06)
Amphora on the #313044 ticket (zendesk 1070558, 30 Nov and 2 Dec): "La devolución está creada para ser recogido de un PUDO", with the DHL label PDF attached in the ticket. The customer had not received the label; we had told her DHL would collect. #313772 (zendesk 1089037) is the same case. So DHP returns are booked as PUDO drop-off, and the customer is NOT reliably given the label. Our code never fetches GET /returns/{id}/shipping_label (lib/server/amphora.ts has no call). 66 DHP returns total, 24 still APROVED/PENDING. The interim wording "the warehouse will email you instructions" is NOT applied: the evidence says that is not reliably true. A new ticket was refused ("Ticket already exists": both example orders have open chn_ret threads).
## DHP label: Santi decisions 2026-12-06
- Customer work: send the drop-off label ONLY where we KNOW the collection failed: (a) customer wrote that nobody came / asked about courier or label, or (b) Amphora wrote on that order's ticket that it is PUDO and the customer has no label. Tracking silence or age alone = "suspected", listed for Santi, no email. Handed to shameless-agent-84 (drafts only).
- Correction to the earlier "24 open": prod has 28 DHP not received (26 APROVED, 1 TRAVELLING, 1 PROCESSING_WAREHOUSE); 40 of 68 DHP returns DID reach the warehouse, so the label does reach many customers by some route (unknown which: Amphora email, DHL email, or customer asking).
- Root fix: AGREED. Portal fetches GET /returns/{id}/shipping_label when the return has one and emails it with drop-off instructions; collection wording only when there is no label. HEAVY tier (email sending): plan -> Codex plan review (available 9 Dec) -> build -> one Codex code review. Cutover blocker for collection copy until shipped.
- Ask Amphora on the #313044 thread: NOT approved (Santi did not answer item 2). Not posted.

## DHP label: shameless-agent findings 2026-12-06 (supersedes "labels not delivered")
- Only 1 of 26 qualifies under Santi's rule: #313196 Mattia (asked 26 Nov if he must print; we answered "DHL collects, print nothing"). #313044 Vittoria already dropped at a DHL point (in transit 5 Dec). #313772 Julia was told on 6 Dec DHL will collect and ticket 1089037 asks for home collection, so no label. 19 others are "suspected" only (no mail, no ticket).
- Amphora ALREADY emails DHP customers the label ("Información sobre tu devolución", not sent from hello@; Vittoria received it 25 Nov; Julia got it 5 minutes after our "no need to print" mail). Tested against 2 customer mails, not against Amphora docs. So the defect is OUR copy contradicting Amphora's mail, not customers missing a label. This supersedes the "label isn't reliably delivered" claim above.
- GET /Shameless/returns/{id}/shipping_label returns 403 "Missing Authentication Token" (API Gateway unknown route) for both id shapes: the endpoint isn't usable with our key. The root-fix plan must not rely on it.
- Root fix reframed (still HEAVY, plan before 9 Dec Codex): our emails must stop promising a collection where Amphora booked a drop-off. Open design question for the plan: what explicit data tells us drop-off vs collection (rule 4: not the carrier name).
