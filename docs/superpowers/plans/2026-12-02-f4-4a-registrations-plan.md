# F4-4a — Parcel registrations (built before F4-3 rev 3) — plan rev 2, 2026-12-02

Base: `feat/f4-1-lifecycle` @ `0b7fa3c`. Tier: HEAVY. Codex plan r1 = REVISE (11 findings, docs
`2026-12-02-f4-4a-codex-r1.md`); each is answered below as [Fn]. Codex agreed with K1 (entity split).
Inputs: F4 plan rev 3 §C + R7, Codex F4-3 r2 + F4-4a r1, 0017, `legacy.ts`, `legacyTerms.ts`, `reconcile.ts:617`,
`receiptObservation.ts`, `receiptShortfall.ts`, `receiptShortfallSweep.ts`, `db/receiptShortfalls.ts`, `effects.ts`
(claim :345, confirm :402), `agreementCheck.ts:98`, `submissionCancellation.ts:145-160`, `trackingUpdate.ts`,
`selfReturnSweep.ts`, `amphoraWebhook.ts:133`, 0001/0005/0013, prod backlog counts (12-02).

Foundations (verbatim, Santi 17 Oct 2026): *1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag,
retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger
than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently. 2. Before designing
anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.*
Primitives: PostgreSQL constraints, composite FKs with `ON UPDATE CASCADE` (the 0017 `submission_lines` pattern),
explicit row locks in one total order, CAS; the ops-alert outbox; the S3 reconciliation ledger (extended, §6); the F4-1
effect engine. No new runtime.

## 1. Weakness
F4-1 keeps a return's physical facts on `return_shipments`, which is per SUBMISSION. A physical parcel is not: before
the lifecycle one Amphora record or Correos label could carry lines of several submissions and refunded siblings, and
the warehouse counts that parcel once. Root fix: the physical parcel is its own entity, and every receipt, membership
and physical-command decision is taken on it.

## 2. Model (K1, Codex agreed) [F11]
All tables carry `order_id`; every reference is a composite FK on `(id, order_id)`, so no row can join across orders.
`productsorder` gains UNIQUE `(id, order_id)`; `return_submissions (id, order_id)` UNIQUE exists (0017).
- **`parcel_registrations`**: `id`, `order_id`, `origin` (`lifecycle`|`legacy`), `state` (`live`|`cancelled`),
  `amphora_return_id UNIQUE`, `amphora_external_id UNIQUE`, `locator`, `carrier`, `carrier_url`, `status`,
  `received_items jsonb` + `received_observed_at` (the stored supply, §3), `awaiting_registration_since`,
  `cancelled_at`, `created_at`; UNIQUE `(id, order_id)`, `(id, state)`. A re-issued label is a NEW registration
  (new physical parcel), never an edit of `locator`.
- **`return_shipments`** loses the physical columns, gains `registration_id NOT NULL`; FK `(registration_id,
  order_id)` and FK `(registration_id, submission_id)` → `registration_links`.
- **`registration_links (registration_id, submission_id, order_id, shopify_return_id NULL, decided_by, decision_id,
  evidence jsonb, decided_at)`**, UNIQUE `(registration_id, submission_id)`; FKs to both parents on `(id, order_id)`.
  Lifecycle: written at intent with `decided_by='lifecycle'`, `shopify_return_id` NULL until the Shopify-confirmation
  transaction sets it (CHECK: NULL only while `decided_by='lifecycle'`). Legacy: written only from a decision (§5).
- **`parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id NULL,
  shopify_return_line_item_id, sku NOT NULL, quantity > 0, source)`**, PK `(registration_id, productsorder_id)`;
  FK `(registration_id, registration_state)` → `(id, state)` ON UPDATE CASCADE; partial UNIQUE `(productsorder_id)
  WHERE registration_state='live'`; FK `(productsorder_id, order_id)`; FK `(submission_id, productsorder_id)` →
  `submission_lines` (MATCH SIMPLE: NULL = travels but owed nothing — refunded / reconciled-done). `source` =
  `checked_request` | `shopify_return_manifest`.
- **`order_return_snapshots (order_id PK, order_columns jsonb, labels jsonb, taken_at)`**: trigger refuses
  UPDATE/DELETE.
- **`notification_history (order_id, registration_id NULL, key, locator, source, copied_at)`** [F10]: the verbatim
  `orders.last_tracking_key/locator` pair and `tracking_nudge_stage`, nothing inferred (no lower milestones, no
  synthetic effects). F4-3's dispatcher decides suppression from it; this phase only preserves the evidence.
- **`tracking_attempts`** gains `source` (`portal`|`legacy_order`|`amphora_override`). Legacy SELF numbers become
  attempts keeping `id = orders.tracking_submission_id` when present; when absent (Amphora override cleared it,
  `amphoraWebhook.ts:133`) a new id is minted and stored with `source='amphora_override'`.
- **`receipt_shortfalls.registration_id`** NULL + CHECK `resolved_at IS NOT NULL OR registration_id IS NOT NULL`
  [F8]: every OPEN case is bound; resolved historical cases keep `amphora_return_id` only and are never re-bound.
  Writers (`recordShortfall`, resolution) take and scope by `registration_id`; resolve-by-order is removed.
- **`parcel_investigations (registration_id, submission_id NULL, cause, since, alert_stage, resolved_at,
  resolution)`** UNIQUE `(registration_id, submission_id, cause) WHERE resolved_at IS NULL` [F9] (§4).
- **`line_dispositions (productsorder_id PK, order_id, disposition, evidence jsonb, decided_by, decided_at)`** [F3]
  (§6).
- Migration home (K2): 0017 edited only if prod AND every live preview Neon branch show no `return_shipments`
  (builder records the query output in the docs); else `0018_parcel_registrations.sql`, which first creates one
  registration per existing shipment from its own columns, then drops them. Either way it runs inside the pause.

## 3. One lock order [F7]
Total order, everywhere: **submission → shipment(s) (by id) → registration → effect → hold/operation rows.**
- Claim already locks shipment then effect (`effects.ts:351`); it adds the registration between them.
- Confirmation (`effects.ts:402`) changes: shipment, registration, then the effect lock, then `onConfirmed`.
- Adoption/resolve-effect, cancellation (`claimForCancellation`), admission (§4), the webhook/sync observer and
  cutover writers take the same order. An observer of a registration locks its live shipments (ORDER BY id) first.
- Every guarded decision re-reads state after the last lock. Provider freshness is not claimed by locking: the stored
  supply carries `received_observed_at` from a by-id read; F4-3 owns the refresh protocol.
- Two-connection pg16 tests: claim vs observer, confirmation vs cancellation, admission A vs admission B on one
  registration, observer vs SELF approve — both orders each.

## 4. The receipt decision: aggregate, conserved, under the registration lock [F1, F9]
- Supply = the registration's stored `received_items` (written only from a by-id Amphora read with
  `time_processed` set). Demand = all its `parcel_lines`.
- Per SKU: `received − (settled + admitted/in-flight units) ≥ all remaining unsettled units` → **covered** for every
  line of that SKU on the registration. Otherwise **short** for every unsettled line of that SKU; no ordering decides
  who is paid. Admitted/in-flight = lines with a non-rejected `settlement_operations` row.
- The decision is taken INSIDE admission's transaction, after locking the registration, over the EXPANDED admission
  unit (`admission.ts:55` exchange-sibling expansion included); admission refuses unless every expanded line is
  covered. Because demand is the whole registration, two admissions cannot both spend one unit.
- A short SKU that the evidence cannot split goes to a human: `registration-ops allocate --registration --sku
  --rows <ids>` records an explicit allocation (`parcel_allocations(registration_id, productsorder_id, units,
  decided_by, evidence)`); the decision then counts allocated units per line instead of the aggregate.
- **Exhaustive outcomes** per (registration, submission) for the gate and sweep, each typed:
  `covered` → settle; `short` → shortfall case (alert at once, escalate 7 d — existing stages);
  `unreadable_count`, `closed_in_shopify_with_payable_lines`, `non_open_shopify_return`, `no_registration_record`
  → investigation, alert at once; `not_counted`, `not_in_warehouse`, `awaiting_registration` → investigation
  anchored at `received_observed_at` / `awaiting_registration_since` / the snapshot's submit time for legacy SELF,
  alert at 14 d, escalate at 21 d. Every investigation ends only by settlement, a disposition (§6) or an operator
  `resolve-investigation` with evidence. A timeout never substitutes for receipt evidence.
- `receiptShortfall.ts` / `receiptObservation.ts` become this per-registration function; CLOSED/CANCELED alone no
  longer resolves a case.

## 5. Membership manifest and the legacy writer [F2, F4, F5, F6]
- **Lifecycle** [F5]: `agreementCheck` resolves SKUs for EVERY lane (behaviour change: today only when
  `amphora_create` is planned, `agreementCheck.ts:98`; test `agreementCheck.test.ts:171` is rewritten), frozen on
  `submission_lines.sku` before Shopify dispatch. The Shopify-confirmation transaction (incl. adoption, which reuses
  the frozen rows) writes `parcel_lines` and the link's `shopify_return_id`. Tested for pre-registration-off CORREOS.
- **Legacy manifest** [F2]: the independent source of membership is the Shopify Return itself, read by id:
  its `returnLineItems` (id, fulfillment line → line item id, quantity). Cutover checks it both ways against our rows
  by `return_line_item_id`: every manifest line has exactly one row with that id and quantity, every row claiming that
  return is in the manifest. Any mismatch → unresolved. Refunded siblings are in the manifest, so they are never lost.
- **Which returns travel in which registration** is a decision, never inferred. Automatic decision only when the
  order has exactly ONE Shopify return with confirmed rows and exactly ONE Amphora record whose `external_id` is the
  order id (the only shape the pre-lifecycle `createInternationalReturn` produced) — then there is nothing to choose.
  Every other order (several returns, RET records, no record) → `registration-ops link --order --amphora <id>|--none
  --returns <gid,…>`, recorded with a `decision_id`.
- **Atomic legacy writer** [F4]: `recordLegacyParcel(decision)` inserts, in ONE transaction under the lock order:
  the registration (if new), the accepted legacy submission(s) (one per Shopify return × tender, as today), their
  `submission_lines`, links, shipments, and `parcel_lines` for the whole manifest. `submissionForRow` (admission)
  and `recordApprovedLegacySubmission` (S3) call it and refuse when no decision covers the row's Shopify return —
  after cutover no legacy submission exists without its parcel.
- **Registration-wide physical commands** [F6]: Amphora cancel/approve, SELF tracking and pinning act on the
  registration and are owned by its sole live shipment, checked under the lock. A registration with ≥2 live shipments
  (only possible for legacy; 0 on prod today) refuses automatic physical commands with an alert, and the customer's
  cancellation refuses it as `needs-support` (extends `submissionCancellation.ts:153` from "legacy with others" to
  "shared registration").

## 6. Cutover — `scripts/cutover-registrations.ts` (dry run default, `--write`, idempotent; inside the pause)
1. Snapshot every order with any shipment state, plus its `return_labels`.
2. Evidence per order: every Shopify Return of its rows (by id: status, manifest), every Amphora record (by
   `order_names` all pages, then each by id), labels, SELF tracking. Stored as `cutover_evidence(order_id, read_at,
   payload)` so the decision cites what was read.
3. **Unowned confirmed unrefunded rows** [F3]: extend S3 (`reconcile.ts`) with population `unrefunded-unowned`
   (today it requires `refunded = true`, `reconcile.ts:617`), classified from Shopify payment evidence by the same
   explicit-identity rules: `paid` → reconciled `done` op (existing writer); `unpaid` → `recordLegacyParcel` via a
   decision (§5); `ambiguous` → unresolved op + alert (existing), which is NOT terminal; `missing-identity` (no
   `return_id` / `return_line_item_id`) → must get a `line_dispositions` row (`not-a-return` | `paid-outside` |
   `return-recreated:<gid>`) by `registration-ops dispose --row --disposition --evidence`. The 59 ancient orders go
   through exactly this; age is never evidence.
4. Decisions: automatic ones (§5) are written; the rest are printed as items.
5. `recordLegacyParcel` per decision. Registration physical facts from the by-id Amphora read (status, carrier) and
   the label/locator from the snapshot — never the order-level `return_status` copied to several parcels [F10].
6. Active state: SELF tracking → attempts (§2); `notification_history` verbatim; open shortfalls → `registration_id`
   by `amphora_return_id` (unmatched → `resolve-shortfall` with evidence, or the operator binds it).
7. **Postconditions** (SQL; all 0 rows or exit 1):
   a. confirmed unrefunded row with none of: live submission, `done` reconciliation op, `line_dispositions` row;
   b. live submission with an unsettled line and no shipment / no link / a link with no decision;
   c. **membership vs manifest**: any `cutover_evidence` manifest line with no `parcel_lines` row, or any parcel line
      (or confirmed row claiming that return) not in its manifest, or quantity ≠;
   d. parcel line whose `submission_id` ≠ the live submission holding that row, or non-NULL for a settled row;
   e. AMPHORA / SELF-with-ticket / pre-registered CORREOS registration without `amphora_return_id` and without
      `awaiting_registration_since`;
   f. open shortfall without `registration_id`;
   g. snapshot count ≠ orders with shipment state; SELF order with a locator and no attempt; order with
      `last_tracking_key` and no `notification_history` row;
   h. `ambiguous` reconciliation op still unresolved for a row with no other terminal state.

| Refusal / item | Disposition (one audited command) |
|---|---|
| unpaid, identity present | decision → `recordLegacyParcel` |
| paid (payment evidence) | S3 extended `--write` → reconciled `done` |
| ambiguous | existing `resolve-operation` on the unresolved op |
| missing identity | `registration-ops dispose` |
| `line-held-by-another-submission` | existing `resolve-operation` / `resolve-hold` |
| parcel decision needed | `registration-ops link` |
| short SKU not splittable | `registration-ops allocate` |
| not registered at Amphora yet | `registration-ops awaiting-registration` (starts the §4 investigation clock) |
| unmatched open shortfall | `registration-ops resolve-shortfall` / `bind-shortfall` |

## 7. Code changed in this phase
Lifecycle: `intent.ts`, `effects.ts` (lock order, outcome writes), `steps.ts`, `resolveEffect.ts`, `recovery.ts`,
`lanes.ts`, `agreementCheck.ts`, providers `amphoraCreate`, `amphoraApprove`, `correosLabel`, `notify`,
`shopifyReturn`. Server: `amphoraReturnOf.ts`, webhook resolution → registration, `backfillAmphoraReturnIds.ts`
(writes registrations; H1 rule unchanged), `submissionScope.ts`, `submissionCancellation.ts`, `cancelReturn.ts`
(one cancel per registration), `shipping.ts`. Settlement: `legacy.ts`, `legacyTerms.ts`, `admission.ts` (receipt
decision under the lock), `reconcile.ts` (new population). Receipt: `receiptShortfall.ts`, `receiptObservation.ts`,
`receiptShortfallSweep.ts`, `db/receiptShortfalls.ts`, `autoApproveGate.ts` + route (typed outcomes; the silent
CLOSED hold test `autoApproveRoute.test.ts:484-491` is rewritten). SELF: `selfReturnSweep.ts`, `submitTracking.ts`,
`selfTrackingReview.ts` → attempts. **Same-deploy dependency (F4-2, explicit)**: dashboard (`app/dashboard/page.tsx:
77-81`), success page / `returnOutcome`, admin SELF review UI, label resend (`resend-return-label.ts:55-74`,
selected by shipment → registration → its label) — F4-2's plan must name each selection rule; cutover is blocked
until they ship in the same build.

## 8. Tests (each revert-proved) and gates
Schema (pg16): cross-order link/line refused; second live parcel for a row refused; cascade on cancel frees the row;
snapshot UPDATE refused; open shortfall without registration refused. Receipt: A and B one unit each of SKU X, one
received → both short, concurrently admitted → neither paid; with an allocation → only the allocated one; admission
expansion to an exchange sibling covered/short; refunded sibling consumes first; uncounted → investigation.
Lifecycle: SKU frozen for every lane; parcel lines + `shopify_return_id` in the confirmation tx incl. adoption and
pre-registration-off CORREOS. Legacy writer: no decision → refused; decision → submission+link+shipment+lines in one
tx. Cancel: shared registration → `needs-support`; sole member → one Amphora cancel. Cutover on PGlite fixtures of
each prod shape (CORREOS, AMPHORA, SELF verified / unverified / override, ancient no-method, two returns one record,
manifest mismatch): dry run lists; `--write` twice identical; each postcondition fails on its seeded violation. Whole
suite green single-fork; build "26 steps, 1 workflow".

## 9. Calls
- **K1** entity split — Codex agreed.
- **K2** migration home decided by the recorded check (§2).
- **K3 (rev)** reuse S3's ledger and classification, extended with the `unrefunded-unowned` population and durable
  `line_dispositions` for missing identity.
- **K4 (rev)** membership = the Shopify Return manifest read by id (stable return-line ids, both directions); the
  only automatic parcel decision is the one-return/one-order-record shape where nothing is chosen; everything else is
  an operator decision with a `decision_id`.
- **K5 (new)** receipt is decided in aggregate per registration and SKU; a split of a short SKU is a human allocation.
- **K6 (new)** registration-wide physical commands belong to the sole live shipment; shared registrations go to
  support.

---

# REV 3 — Codex r2 (cap reached) answered; Santi's decisions 2026-12-02. SUPERSEDES rev 2 where it differs.

**Santi:** (S1) every legacy parcel link is a HUMAN decision on a prefilled sheet, nothing auto-links; (S2) exchange
residuals are decided BEFORE cutover (approve-file amount, or a recorded no-payment disposition); (S3) shared legacy
parcels cancel at PARCEL level only, by one audited registration command; partial cancel is refused.

## R3-1 Receipt units are reserved, write-once, capacity-checked [Codex r2 #1, K5]
- `receipt_reservations (productsorder_id PK, registration_id, order_id, sku, units > 0, source, decided_by NULL,
  created_at)`; FK `(registration_id, productsorder_id)` → `parcel_lines`. `source` = `historical` (cutover: a line
  settled before the ledger or by a `done` operation) | `admission` | `allocation` (operator). One reservation per
  line, never deleted or released: a rejected payment keeps it, recovery resends money only (`ledger.ts:1158`), and a
  later money-only obligation (residual, approval) reuses it.
- Capacity, per (registration, SKU): `received − Σ reservations`. A BEFORE INSERT trigger locks the registration row
  and refuses a non-`historical` reservation that exceeds capacity (historical ones are the past; they may make
  capacity negative, which holds everyone else as short).
- Admission (`ledger.ts:345`, the real writer) inserts the reservations of the EXPANDED unit in its CAS transaction,
  and only when `capacity ≥ all unreserved unsettled demand of that SKU on the registration` (no ordering decides who
  is paid). Otherwise the outcome is `short`; a human splits it with `registration-ops allocate` (reservations,
  same trigger).
- Money-only payments on a CLOSED Shopify return (approved legacy, `plan.ts:173`) need an existing reservation for
  the line; they never reserve again and never process goods. CLOSED-with-payable-lines is an investigation only when
  a payable line has NO reservation.

## R3-2 Complete census and human links [r2 #2, S1, K4 replaced]
- Census per order, independently enumerated: Shopify `order.returns` (ALL, by order id, all pages — not our row
  pointers), each read by id with its manifest; Amphora records by `order_names` (all pages) plus each by id (incl. RET
  records via their `order_id` field); every `return_labels` row and `orders.locator`. Stored in `cutover_evidence`.
- `registration-ops sheet` writes one CSV row per discovered return / Amphora record / label with a SUGGESTED
  registration (suggestion only). The operator edits and runs `registration-ops decide --file <csv> --by <name>`; each
  row becomes a decision (`decision_id`, operator, evidence ids). Nothing links without a decision row.
- Postcondition (replaces rev 2 7c): every discovered return, Amphora record and label belongs to exactly one
  registration OR has a `parcel_dispositions` row (`never-shipped` | `historical-settled` | `duplicate-record`) with
  operator + evidence; plus manifest ↔ `parcel_lines` both ways for every linked return.

## R3-3 Obligations, terminality, executable repairs [r2 #3, #4, S2]
- Terminal for postcondition (a) only: a live submission; a `done` reconciliation op **with no admissible residual**;
  or a disposition whose transaction also makes the row inadmissible (`legacySubmissionCtes` / `noOwningSubmission`
  refuse rows with a `line_dispositions` row — tested).
- Residuals (S2): the dry run lists every line where `approvalBasisOf` (`reconcile.ts:654`) admits a payment; each
  needs an approval via the existing `--approve-file` (becomes a legacy submission through `recordLegacyParcel`) or a
  `line_dispositions` `no-payment-decided`. Postcondition (i): no listed residual without one.
- Dispositions: `not-a-return`, `paid-outside`, `no-payment-decided` (terminal); `return-recreated` is REMOVED — a
  recreated return is re-linked (`set-line-action` / normal identity) and then follows the normal path.
- Repairs per refusal class: `null-action` → existing `set-line-action`; foreign-return `needs-human` → a link
  decision (R3-2); `line-held` by a stale `awaiting_payment` submission → existing abandonment transition (session
  expired, verified at Stripe) via `registration-ops release-stale --submission`; held by any other live submission →
  that submission owns the line (no repair; postcondition (a) is satisfied by it). `resolve-operation` / `resolve-hold`
  are NOT used for line-held.

## R3-4 Field authority at cutover [r2 #5]
CORREOS registrations: `locator` and `carrier='correos'` from the label/snapshot; Amphora's carrier is ignored and
logged (`cutover_evidence`), exactly as approved §D. AMPHORA/SELF: carrier from the Amphora by-id read / attempt.
Test: conflicting Amphora carrier on a CORREOS registration keeps Correos.

## R3-5 Lock sequences (replaces rev 2 §3) [r2 #6]
Order: **submission → shipment(s) ORDER BY id → registration → effect / registration_command → ops rows.**
- claim: submission, shipment, registration, then the effect UPDATE.
- confirmation (`effects.ts:402`) and adoption/resolve-effect: submission, shipment, registration, effect, then
  `onConfirmed` (which may update the submission — already locked).
- cancellation and the registration command: every member submission ORDER BY id, their shipments, the registration.
- admission: submission (existing), its shipment, the registration, then reservations.
- observer (webhook/sync): the registration's live member submissions, shipments, registration.
- SELF approve gets a `claimGuard`: the frozen request carries `tracking_attempt_id`; the guard (after the locks)
  requires that attempt `verified`, of this registration, and the registration `live` — else `refused`.
  `pinSelfTracking.ts` (direct approve) goes through the same guard or is removed.
- F4-3 still owns provider-refresh freshness.

## R3-6 Investigations [r2 #7]
`parcel_investigations (id uuid PK, subject_key text NOT NULL` (`reg:<id>` or `reg:<id>:sub:<id>`)`, cause,
blocked_since NOT NULL` (set once, on first observation of that cause, never updated)`, alert_stage, resolved_at,
resolution` (`settled` | `disposition:<id>` | `transferred:<investigation id>`)`)`; partial UNIQUE `(subject_key,
cause) WHERE resolved_at IS NULL`. Clocks run from `blocked_since` for every cause (not from observation stamps).
Also mapped: unreadable Shopify read, missing return identity, any other admission refusal.

## R3-7 Ownership constraints [r2 #8]
`parcel_lines` FK `(registration_id, submission_id)` → `registration_links` (MATCH SIMPLE). `submission_id` is the
historical owner and is NOT cleared at settlement (rev 2 postcondition (d)'s "non-NULL for a settled row" dropped);
NULL only for lines no submission ever owned. Test: same-order, wrong-registration line refused.

## R3-8 Labels, reissue, writer inventory [r2 #9]
`return_labels.registration_id` (FK `(registration_id, order_id)`); new labels write it; legacy labels are bound by
the census decision (R3-2). A reissued label = operator `registration-ops reissue` creating a new registration and
moving the shipment's `registration_id` in one transaction; the old registration becomes `superseded` (state value
added; uniqueness is for `live` only) and keeps its labels, lines and links as history.
Added to §7's list: `settlement/ledger.ts` (admission reservations, finalization), `reconcileLedger.ts`,
`scripts/reconcile-legacy.ts`, `db/schema.ts`, `db/queries.ts` (SELF/label queries), `lifecycle/preconditions.ts`
(`labelOnFile` → by registration), `pinSelfTracking.ts`.

## R3-9 Registration command [r2 #10, S3]
`registration_commands (id, registration_id, kind 'amphora_cancel', members uuid[], state, claim_token,
dispatched_at, outcome jsonb, decided_by)` reusing the effect-engine states and fence. `registration-ops cancel
--registration --by` claims every member's cancellation hold (lock order R3-5), dispatches the Amphora cancel once,
records the outcome, then cancels all members. A customer cancel of a member of a registration with ≥2 live
shipments is refused `needs-support`. Partial cancel does not exist.

## R3-10 Migration ordering [K2]
Check application state by `information_schema` for every 0017 object on prod and each live preview branch
(recorded). In one transaction: create tables/columns nullable → backfill registrations from existing shipments (if
any) → bind the 5 open shortfalls (cutover step) → add CHECK / NOT NULL / FKs → drop moved columns. The DDL part that
needs census decisions runs after the cutover script; the gate is the postconditions.

## Fix round record (2026-12-03, coordinator)
Codex code review NOT SHIP (16) → fix round 5ab7d3a..5dcdb4c: F1–F8, F10–F16 fixed, F9 guard half fixed
(`claimGuard` bound to the frozen request). Additions beyond the spec text, accepted: `residual_census` table;
investigation subject `row:<po>` + `productsorder_id`; R3-9 cancel is a resumable command with per-step outcomes
and `registration-ops resolve-cancel`; shared `cancellationPayment`.
**F9 / pinSelfTracking — decided (coordinator, option A, consistent with main F4 R4 and the 17track plan rev 3):**
customer submit, admin confirm and reject write `tracking_attempts` under R3-5; the pin is the lifecycle's durable
`amphora_approve` keyed by the attempt; legacy SELF shipments (no run) need an effect scope — designed in the F4-2
plan. Option B (a second approve command beside the lifecycle) rejected. Until F4-2, pinSelfTracking keeps today's
commit-then-dispatch check (PATCH, tracked; F4 does not deploy before F4-2).

## Fix round 2 record (2026-12-03, coordinator) — supersedes the matching rev 3 text
Codex verify 1: 13/16 closed; F4/F10/F12 open + 3 new. Fixed in 9331f23, bc76502, 19a0345:
- **R3-9 cancel (amended):** member holds carry `return_submissions.holder_command` (FK registration_commands;
  CHECK only with holder='cancellation'); the claim refuses a member held by any other holder, incl. a customer
  cancel. Every release is ONE statement: the command's fenced transition + release of only its own holds.
  New terminal state `finished`, written in the finish transaction; finished commands never resume. Legacy members
  of one order share ONE refund of the order's portal payment, key `parcel-<commandId>`; refused before dispatch if
  a non-cancelled legacy sibling of that order is outside the parcel. `refundFee` takes an obligation key.
- **R3-5 locks (amended):** member sets are frozen once (`withFrozenMembers`, `registrationMembers`, `rowHolders`)
  and locked in order; a member that joins meanwhile → `membership-changed`, the caller re-plans with the new set.
- **R3-4 status sync (amended):** the parcel write is decided from the parcel's own stored state (status if it
  differs; tracking only when the parcel has none), independent of the order-level decision.
- **R3-6 investigations (amended):** completion counts every live line of the subject; an unowned line is complete
  only when some submission settled its row or the customer never confirmed it.
Gates (implementer): tsc 0, eslint clean, 182 files / 2092 passed, build OK. Codex verify 2 pending.

## Fix round 3 decisions (2026-12-03, coordinator) — after Codex verify 2 (6/6 closed, 3 new)
- **R3-6 (re-amended, supersedes round 2's rule):** a subject line is complete only on terminal evidence —
  `settled_at` on an owning/settling row, a historical receipt reservation, or a `line_dispositions` row. Selection
  state (`confirmed`) is never evidence.
- **holder_command:** composite FK (holder_command, order) → registration_commands(id, order); NULL-safe CHECK.
- **R3-5:** no automatic retry on `membership-changed` (rule 1); the refusal is returned/persisted and the next
  invocation (command re-run, cron tick, webhook redelivery, operator) re-plans with the new set.

## Fix round 3 record (b8c2100, f86e94d, 2425ccf)
- Completion on evidence (settled row / historical reservation / disposition); `confirmed` ignored.
- `registration_commands_id_order_key (id, order_id)`; composite `return_submissions_holder_command_fk`; NULL-safe CHECK.
- `withFrozenMembers` returns `{ok:false, refused:'membership-changed'}`, no loop. Callers: ops CLI prints and the
  claim rolls back (still claimable); `recordReceivedCount` → `recorded:false` (sweep/auto-approve retry next tick);
  `applyReturnStatus` → refused, nothing written, no email; webhook answers 503 so Amphora redelivers; amphora-sync
  cron logs and leaves it to the next tick; `recordLegacyParcel` → `held:'membership-changed'`.
Implementer gates: tsc 0, eslint clean, 182 files / 2097 passed, build OK.

## Fix round 4 decision (Codex verify 3: 3/3 closed, 1 new P1)
Settlement eligibility requires a receipt observation that SUCCEEDED in the same invocation; a refused observation
(`membership-changed`) defers that registration with hold `receipt:observation-refused`; next tick re-observes.

## F4-4a status (2026-12-03): Codex verify 4 = SHIP at 9fcc07a (pinSelfTracking excluded → F4-2)
Round 4 fix 9fcc07a: auto-approve holds a refused-observation parcel (`receipt:observation-refused`). Other
settlement paths (recovery, admin settleRow, reconcile-legacy) admit on committed stored coverage under the
registration lock — stored count is the authority there (Codex upheld). Local only; F4 deploys at the single cutover.
Next: F4-2 (attempt-scoped SELF writers + pin as amphora_approve, readers), then F4-3 rev 3, then 17track rev 3.
