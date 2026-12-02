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
