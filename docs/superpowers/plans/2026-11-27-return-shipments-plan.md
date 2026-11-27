# RS — Return shipments owned by the submission

Status: PLAN rev 1, 2026-11-27, against `main` @ `76ee0a2`. Tier **HEAVY** (labels, Amphora bookings, emails,
cancellation, a migration that moves existing data). Codex plan review ≤ 2 rounds. Prerequisite of DR
(`2026-11-27-defect-replacement-plan.md`, Santi's decision 2026-11-27). Inventory: grep of every `orders` shipment column (locator 316 hits/64 files, return_method 126/58, …) — reviewers re-run it.

Foundations (verbatim, Santi 17 Oct 2026): *1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag,
retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger
than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently. 2. Before designing
anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.* Reviewers
judge FOUNDATION vs PATCH per mechanism. Identity, state and ownership are explicit data with stable ids.
Official primitive: none of the LangChain skills apply (no agent). Reused: the submission ledger, the
`SELECT … FOR UPDATE` + guarded-statement pattern (F1 §10), the outbox, capability-minted writes.

## 1. The weakness

A return's physical journey (method, label, carrier, tracking, Amphora record, lifecycle, self-tracking review) is
stored ONCE per order on `orders` (`locator`, `carrier`, `carrier_url`, `return_status`, `return_method`,
`return_submitted_at`, `tracking_*`, `last_tracking_*`) and in `return_labels` keyed by order. Amphora records are
created with `external_id = order.id` and never stored; we re-find them by order. Consequences, all from that one
fact: a second return on an order reuses the first's label/collection silently (#310828); cancelling one return wipes
the order's state; item lists sent to Amphora and Correos customs are the WHOLE order's rows; the dashboard shows one
status per order; `return_method` is written before any agreement exists.

## 2. The model (migration 0017)

`return_shipments` — one row per accepted submission's journey:
- `submission_id uuid PK REFERENCES return_submissions`, `order_id text NOT NULL` (denormalised, = the submission's;
  CHECKed by a trigger-free rule: inserted only by the statement that reads it from the submission).
- `method` (`CORREOS|AMPHORA|SELF`) — copied from `return_submissions.return_method` (already NOT NULL there).
- `destination` (`amphora`) — explicit; DR adds `defect`.
- Booking claim: `booking_claimed_at`, `booking_claim_token uuid` — set by ONE guarded UPDATE before any external call
  (Correos pre-registration, Amphora create). A second caller sees the claim and does not call out; a claim older than
  10 min without `booked_at` is reported by recovery, never auto-retried blind (Correos labels cannot be cancelled).
- Outcome: `booked_at`, `amphora_return_id` (the `RET …` id Amphora returns, stored), `amphora_external_id`
  (= `submission_id` for new bookings), `locator`, `carrier`, `carrier_url`, `status` (Amphora lifecycle).
- Correos label: `return_labels` gains `submission_id` (NOT NULL for new rows) and `getLatestReturnLabel` reads by it.
- Tracking emails: `last_tracking_key`, `last_tracking_locator`.
- SELF review: `tracking_submitted_at`, `tracking_verified_at/by`, `tracking_attempt_id` (was
  `orders.tracking_submission_id`, renamed because it is not a submission id), `tracking_nudge_stage`, plus the CHECK
  `method <> 'SELF' OR locator IS NULL OR carrier IS NOT NULL` (moved from the hand-made `orders` constraint).
- `cancelled_at` — set by the cancellation that owns it.

Created in the SAME statement that accepts the submission (`acceptFreeSubmission`, `acceptPaidSubmission`; DR's
defect accept later) — no accepted submission exists without its shipment row.

## 3. Writers move (each to the submission's row, each guarded)

- Booking: `createReturnShipment(submission)` — takes the submission id, not `(orderId, method)`; the Stripe webhook
  and `submitReturnHandler` already hold it. Lanes: `createShippingLabel`, `createInternationalReturn`,
  `createSelfBookedReturn` claim, call out, then record the outcome on their row. Item lists and Correos customs come
  from the submission's `submission_lines` (quantity, variant) — never `order.products`.
- Amphora: `external_id = submission_id`; `findBooked` matches `external_id = submission_id` (one per submission —
  this is what ends the second-return reuse). `preregisterDomesticReturn` stores `created.id`.
- `persistReturnMethod` is deleted: the method lives on the submission (agreement) and its shipment row.
- `applyReturnStatus` (sync cron + webhook), `claimTracking`, `selfTrackingReview` confirm/reject,
  `selfReturnSweep`, `tracking-sync` → write `return_shipments` by `submission_id`.
- Cancellation: `finishCancellation` sets `cancelled_at` on ITS submissions' rows; `resetOrderReturnStatements` is
  deleted. Amphora cancel/approve address the stored `amphora_return_id` (see §6 verification).

## 4. Readers move

Matching Amphora → us (`amphoraReturnMatch.ts`): a record is OURS when its `external_id` is the id of one of our
shipments (`submission_id`) or, for history, equals its own order id (legacy rows, §5). Keyed result:
`Map<submissionId, ret>`; `order_id` (`SHP …`) remains only the order link. Callers (auto-approve, shortfall sweep,
amphora-sync, receipt observation) iterate submissions, and receipt matching compares Amphora items with THAT
submission's lines. The webhook resolves by `amphora_return_id` (stored), never by order number.
Customer page, success page, `cancelEligibility`, `claimForCancellation` in-transit check, `submitTracking`,
`activeSelfSubmission`, dashboard (`page.tsx`, `ReturnsTable`, `SelfTrackingReview`, `dashboardGrouping` → per
submission, as `settlementKeyOf` already is), `db/queries.ts` sweeps, `legacyTerms`, scripts
(`resend-return-label`, `watch-amphora-carriers`) → read `return_shipments`.

## 5. Existing data (step 0 + backfill, by explicit ids)

Step 0 (read-only, prod): capture the real DDL of `return_labels` and `orders_self_return_needs_carrier`; count orders
with shipment state by number of accepted submissions. Backfill (one script, dry-run then `--write`, Santi's OK):
- order with shipment state and exactly ONE accepted submission → its row, `amphora_external_id = order.id` (that is
  what Amphora holds).
- order with state and NO submission (pre-ledger returns) → a `legacy` submission is already the D1 mechanism
  (`lib/settlement/legacy.ts` records one on demand); the backfill records it the same way, then the row.
- order with state and ≥ 2 accepted submissions → listed, NOT guessed; Santi assigns each by id.
`return_labels` rows get `submission_id` by the same mapping. The `orders` columns stay, unwritten, for one release
(rollback safety), then a later migration drops them (contract step, its own PR).

## 6. Verification that cannot be done read-only

Whether Amphora's approve/cancel accept the `RET …` id (today we send `SHP <order>`). Proved on ONE real return with
Santi's approval before the deploy that depends on it; if they do not, the stored id is still the key and the call
keeps the order id ONLY for the legacy rows whose external id is the order — recorded as a fact, not a fallback.

## 7. Tests and proof

PGlite (+0017, `reset()`): accept creates the shipment row atomically; two submissions on one order book two labels
(the #310828 regression, revert-proved); concurrent booking → one external call (claim); cancellation of one return
leaves the other's state; matcher keys by submission and refuses foreign `external_id`; item lists equal the
submission's lines; backfill dry-run on a seeded copy. Existing pinned tests (inventory §D) are updated, not deleted.
Then Neon-branch E2E (prod snapshot first: the Amphora webhook/sync writes prod): Correos, Amphora international,
SELF, cancel, second return on the same order.

## 8. Rollout

0017 by Santi via `!` → backfill dry-run → Santi OK → `--write` → deploy (readers + writers in one deploy, since the
backfilled rows exist before it) → watch sync/tracking crons one cycle → later PR drops the `orders` columns.
