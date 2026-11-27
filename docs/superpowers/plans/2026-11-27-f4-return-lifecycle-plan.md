# RS — Return shipments owned by the submission

Status: superseded by REV 3 at the end of this file; was PLAN **rev 2**, 2026-11-27, against `main` @ `76ee0a2`. Tier **HEAVY**. Codex round 1:
`2026-11-27-return-shipments-codex-review1.md` (0 P0, 8 P1, 1 P2 — every finding answered below, marked [R1-n]).
Round 2 is the last; whatever stays open goes to Santi as A/B. Prerequisite of DR (Santi, 2026-11-27).

Foundations (verbatim, Santi 17 Oct 2026): *1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag,
retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger
than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently. 2. Before designing
anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.* Reviewers
judge FOUNDATION vs PATCH per mechanism. Identity, state and ownership are explicit data with stable ids.
Primitives reused: the submission ledger; data-modifying CTEs (one statement); `SELECT … FOR UPDATE` + guarded
statement (F1 §10); the outbox; capability-minted writes; the settlement-recovery cron as the driver of persisted
obligations; Vercel project pause as the write barrier.


> **RS IS F4** (`2026-11-24-foundation-plan.md` §F4, decided 2026-11-24, next in the order F1 → F4 → …). Missed in
> rev 1–2 (records-first failure, caught by Codex round 2). Rev 3 is the F4 spec: it inherits F4's full scope
> (submit command id, `accepted` only after the Shopify return exists, REQUESTED-return handling, atomic lookup
> snapshot) and **Decision 1: runtime = Vercel Workflow** — which settles Codex round 2 decision 1 (A). Codex round 2
> decisions 2–5 go to Santi.

## 1. The weakness

A return's physical journey is stored ONCE per order (`orders.locator, carrier, carrier_url, return_status,
return_method, return_submitted_at, tracking_*, last_tracking_*`, `return_labels` by order), Amphora records carry
`external_id = order.id` and are never stored, and every customer path names only the order. So a second return
reuses the first's label/collection (#310828), cancelling one return wipes the order, Amphora/customs item lists are
the whole order, the dashboard shows one status per order, and `return_method` is written before any agreement.

## 2. The model (migration 0017, additive)

`return_shipments`
- `id uuid PK`; `submission_id uuid NULL UNIQUE`; `order_id text NOT NULL`;
  FK `(submission_id, order_id) → return_submissions(id, order_id)` (0017 adds `UNIQUE (id, order_id)` on
  submissions) — ownership is a constraint, not a convention [R1-9]. `submission_id IS NULL` only for
  `origin = 'archived'` (§5).
- `origin` `booked|archived`; `method` `CORREOS|AMPHORA|SELF`; `destination` `amphora` (DR adds `defect`).
- `state` `pending → booking → booked | failed`, `cancelled_at`. `pending` is written by acceptance; it IS the
  obligation [R1-4].
- One row per EXTERNAL EFFECT, not one claim for two [R1-4]: `shipment_effects (shipment_id, kind
  'correos_label'|'amphora_return', claim_token, claimed_at, done_at, external_id, result jsonb, PK (shipment_id,
  kind))`. A claim is one guarded INSERT/UPDATE before the call; `done_at` + the external id after it.
- Outcome: `amphora_return_id UNIQUE` (`RET …`), `amphora_external_id` (= `submission_id` for new bookings),
  `locator`, `carrier`, `carrier_url`, `status`; `last_tracking_key/locator`; SELF review: `tracking_submitted_at`,
  `tracking_verified_at/by`, `tracking_attempt_id` (explicit attempt id; resets key on it, never on locator content
  [R1-9]), `tracking_nudge_stage`; CHECK `method <> 'SELF' OR locator IS NULL OR carrier IS NOT NULL`.
- `return_labels.shipment_id` (NOT NULL for new rows).

Every insertion path of an accepted submission creates its shipment row in the SAME statement, via a CTE fed by the
guarded `UPDATE … RETURNING` / `INSERT … RETURNING` [R1-1]: `acceptFreeSubmission`, `acceptPaidSubmission`
(`submissionScope.ts:180,196`), and `legacySubmissionCtes` (`legacyTerms.ts:156`, used by `legacy.ts:60,204` — a
legacy submission is recorded for a return already in Shopify; its shipment is `archived`-linked, §5). A test
enumerates every `INSERT INTO return_submissions` / `state = 'accepted'` writer and fails on a new one without a
shipment.

## 3. Writers (each to its row, each guarded)

- **Booking is an obligation driven by recovery.** The Stripe webhook and `submitReturnHandler` call
  `bookShipment(submissionId)` right away; the 15-min `settlement-recovery` cron calls it for every `pending` row and
  for claims older than 10 min without `done_at` it ALERTS (Correos labels cannot be cancelled — never retried blind).
  A crash anywhere after acceptance therefore leaves a `pending` row that recovery books [R1-4].
- `bookShipment` locks the submission (`FOR UPDATE`) and refuses when `holder = 'cancellation'`; cancellation refuses
  a shipment in `booking` — booking and cancel are serialized on the submission row [R1-4].
- Lanes take the shipment: `createShippingLabel`, `createInternationalReturn`, `createSelfBookedReturn`,
  `preregisterDomesticReturn` — each its own effect. Items and customs come from the submission's lines, joined
  through `productsorder_id` for the ORIGINAL variant (`submission_lines.new_variant_id` is the replacement) and
  `submission_lines.quantity` [R1-9].
- Amphora: `external_id = submission_id`; `findBooked` by that; `created.id` stored as `amphora_return_id`.
- `persistReturnMethod` deleted; method is the agreement's.
- `applyReturnStatus`, `claimTracking`, `selfTrackingReview`, `selfReturnSweep`, `tracking-sync`,
  `amphoraWebhook` (incl. its `tracking_submission_id` writer, `amphoraWebhook.ts:145`), `pinSelfTracking`
  (approves the stored `amphora_return_id`) → the shipment row.

## 4. Readers and customer paths carry the submission [R1-5]

- Explicit submission id everywhere a customer acts, ownership-checked against the session's order with
  `submissionOf(orderId, id)`: checkout success (`success?submission=`; Stripe `success_url` carries it),
  `submitTracking` input, cancel input, status panels, email links. `activeSelfSubmission` is removed — the caller
  names the submission. Nothing picks "latest".
- The customer page lists the order's submissions, each with its state: awaiting payment / accepted-unbooked
  (`pending|booking`) / booked (label, tracking) / cancelled.
- Matcher: an Amphora record is OURS when its `external_id` is a shipment's `amphora_external_id` (unique); result
  keyed by shipment; duplicates are a refused conflict. `order_id` (`SHP …`) is only the order link. Records with a
  null `external_id` (Amphora-recreated, `amphoraReturnMatch.ts:17`) match only via a stored `amphora_return_id`,
  else stay a conflict for a human. Receipt matching compares with THAT submission's lines.
- Sync authority follows the shipment [R1-7]: `amphora-sync` covers every shipment with an `amphora_return_id`
  regardless of country (closes the SELF-domestic gap, `amphora-sync/route.ts:168`); `tracking-sync` covers shipments
  whose carrier is our Correos label.
- Dashboard, `dashboardGrouping` (per shipment/submission), `types/index.ts` `DashboardOrder`, `clientOrder.tsx`,
  `returnOutcome.ts`, `selfReturnNudges.ts`, `trackingUpdate.ts`, `cancelEligibility`, `claimForCancellation`
  in-transit, `legacyTerms`, `db/queries.ts` sweeps, scripts `resend-return-label`, `watch-amphora-carriers`,
  `amphora-request-pickup` (by stored id, not name) [R1 inventory].

## 5. Cancellation per submission [R1-6]

Input names the submission. `claimOrderForCancellation` becomes `claimSubmissionForCancellation`: that submission
(and only the submissions sharing its ONE Shopify return, as today's membership rule requires — stated, not
inferred, from `submission_lines.return_line_item_id`). Its own reversals: Stripe by its intent, Shopify by its
return, Amphora by its `amphora_return_id`. `finishCancellation` in one statement: `cancelled_at` on its shipment,
reset of ONLY its `productsorder` rows (the product half of `resetOrderReturnStatements`, scoped by
`submission_lines`), submission → `cancelled`. The order columns are no longer touched.

## 6. Existing data — history is archived, live returns are mapped by evidence [R1-1, R1-2]

- **Archive, don't re-own.** For every order with any shipment state: ONE `origin='archived'` row with
  `submission_id NULL`, a verbatim copy of the order columns + its `return_labels`. It creates no submission and no
  obligation (settled history never becomes a payable — `legacy.ts:94,105` are not used). Readers show it as the
  order's past shipment.
- **Live returns** (a submission accepted, not cancelled, with unsettled lines or an open SELF tracking state) need an
  owner. The backfill script builds, per live submission, an evidence row: submission id, its Shopify return id(s),
  the order's locator/label registration, the Amphora record (id, external_id, items) vs the submission's lines.
  It proposes `archived row → submission` ONLY when every piece names the same return; anything else is listed as
  unresolved. Santi reviews the list; the script writes `shipment_ownership_decisions (shipment_id, submission_id,
  decided_by, evidence, decided_at)` and links. **Unresolved live returns block cutover** — no cardinality rule.
- Legacy submissions recorded AFTER cutover (D1, pre-ledger returns) link to their order's archived row by the same
  decision record, written by `legacy.ts` in its statement when exactly that archived row's Shopify return is the one
  being recorded; else refused for a human.

## 7. Cutover and rollback [R1-3]

Write barrier = **Vercel project paused** (stops portal, webhooks, all 6 crons; Stripe retries webhooks for days;
Amphora is pulled, not pushed). Sequence: 0017 by Santi via `!` (additive, harmless to old code) → backfill dry-run +
ownership list → Santi decisions → **pause** → final backfill `--write` (nothing writes now) → deploy RS → unpause →
watch: one 15-min cycle (amphora-sync, recovery, shortfalls), the 07:00 auto-approve, the 08:00 tracking-sync
[R1-7]. Rollback: `scripts/rs-rollback.ts` copies booked/archived shipment state back onto the order columns
(explicit, dry-run first; possible because old columns still exist and were not written since), then revert deploy.
A later PR drops the `orders` columns (contract step).

## 8. Verification before deploy [R1-8]

Domestic approve already uses `created.id` (`amphoraReturn.ts:373`). Still to prove, separately, on ONE real return
with Santi's approval: Amphora **cancel** and **approve (SELF pin)** by `RET` id. If either fails, RS does not deploy
— the submission-addressable operation is a precondition, not a fallback branch.

## 9. Tests and proof

PGlite (+0017, `reset()`): every accept path creates a shipment (enumeration test); two returns on one order → two
bookings, two labels (#310828, revert-proved); concurrent `bookShipment` → one external call per effect; booking vs
cancel serialization; cancel one return leaves the other's shipment and lines; matcher keyed by shipment, duplicate
refused, null external id only via stored id; items = submission lines with original variant; recovery books a
`pending` left by a simulated crash; archive + ownership decisions; rollback script round-trip. Existing pinned
tests updated. Then Neon-branch E2E (prod snapshot first; the Amphora sync writes prod): Correos, Amphora intl, SELF
(domestic), cancel, second return on the same order.

## 10. Size, said plainly

This touches ~40 source files and ~45 test files. Built in three gated parts on `feat/return-shipments`, each with
its own green suite and its own Codex code review: **RS-1** model + accept paths + booking obligation + lanes +
matcher + sync; **RS-2** customer paths + cancellation + dashboard; **RS-3** archive/ownership backfill + rollback
script. They are BUILD stages, not deploys: nothing dual-writes and nothing reads two places. RS ships in ONE deploy,
behind the barrier (§7).

## Santi's decisions on Codex round 2 (2026-11-27) — supersede §6, §7 where they differ

1. Runtime: **Vercel Workflow** (already F4 Decision 1, 2026-11-24).
2. History: **immutable snapshot + evidence records** — today's order data frozen untouched; one record per parcel /
   registration, linked to submissions and to its Shopify return only by evidence; cancellation acts on every member
   of that Shopify return atomically.
3. Barrier: **pause + drain checklist** — pause the project, then stop and verify each writer (6 crons, Stripe and
   Amphora webhooks, scripts, previews on the prod DB), reconcile in-flight effects, final copy, deploy.
4. Rollback: **roll forward only** once shipment writes begin; `rs-rollback.ts` is dropped.
5. Tracking authority: **each source owns its fields** — Correos owns its label's locator/carrier; Amphora supplies
   warehouse lifecycle only; conflicting-carrier test pinned.

---

# REV 3 — the F4 spec (supersedes §2–§10 above where they differ; rev 1–2 kept as the record)

Status: rev 3, 2026-11-27. Codex plan rounds used: 2 of 2 — rev 3 goes to Santi for approval (and, if he asks, one
extra Codex pass). Inputs read: foundation plan §F4 + Decision 1; Codex reviews 1–2; Workflow 5.8.0 bundled docs
(`foundations/idempotency`, `workflows-and-steps`, `errors-and-retries`, `worlds/vercel`, `getting-started/next`);
`@workflow/next` peer `next >13` (we run 14.2.4). Foundations rules 1–2 apply verbatim (top of file).

## A. Lifecycle — one durable run per submission (Workflow)

- **Intent, then return.** The submit action (free) and the Stripe webhook (paid) only move the submission to
  `processing` — one statement that also inserts its `return_shipments` row (`pending`) and its effect rows — then
  `start(returnLifecycle, [submissionId], { experimental_hook: { token: "submission:<id>" } })` and return. A
  `HookConflictError` means the run already exists: fine. The customer page reads Postgres, so a dropped connection
  changes nothing (closes #313180 / 13597426581830).
- **Crash between the statement and `start()`**: the 15-min recovery cron starts a run for every `processing`
  submission (same hook token → never two runs).
- **Submit command id**: client-generated uuid, `return_submissions.command_id UNIQUE`; a retry with the same id
  resolves to the same submission and state. `/success` reads that command, not "any line confirmed".
- **States**: `awaiting_payment → processing → accepted → (settlement) | failed | cancelled`. `accepted` is written
  ONLY by the confirm step, in the same statement as `recordConfirmation` — a submission is never accepted without its
  Shopify return (#313026). A failed confirm → `failed` + outbox alert; a paid `failed` submission's money is decided
  by a human, as today (no automatic refund in F4).
- **Steps** (`"use step"`, each one external effect, each idempotent on a stable id; the workflow function only
  orchestrates):
  1. `confirm` — read the lines' existing Shopify returns first. A customer `REQUESTED` return holding the quantity →
     **refuse with reason** (`failed: shopify-request-open`) + alert; never retry (Claude's call: adopting a request
     whose lines may differ from the agreement is a different contract).
  2. `bookCorreos` (CORREOS lane) — claim the effect row, read back (stored registration for this shipment) before
     calling; Correos labels cannot be cancelled → a lost response is `FatalError` + alert, never re-booked.
  3. `bookAmphora` — create with `external_id = submission_id`; before creating, find by that external id (read back).
     Then `approveAmphora` / `pin` as its own step and effect row.
  4. `notify` — Postmark with `Metadata.submission_id`; read back by metadata search before sending.
  Each step writes its outcome to its `shipment_effects` row in Postgres (the record the portal and dashboard read);
  Workflow's event log is the orchestration record only. `RetryableError` for transient 5xx/429, `FatalError` for
  refusals; every `FatalError` ends in an outbox alert naming the submission and effect.
- Settlement is unchanged (F4 Decision 1): admission still requires `accepted`.

## B. Model (migration 0017) — rev 2 §2 stands, plus

`return_submissions.command_id`, `workflow_run_id`, state CHECK gains `processing|failed`; `shipment_effects.kind`
`shopify_return|correos_label|amphora_create|amphora_approve|notify` (one per external call — Codex R2-1);
the atomic lookup snapshot: `productsorder UNIQUE (order_id, line_item)`, one insert statement (F4 bullet).

## C. History (Santi decision 2)

`order_return_snapshots`: verbatim, immutable copy of every order's shipment columns + `return_labels` at cutover.
`parcel_registrations`: one row per known parcel (each label / Amphora record), with its evidence; linked to
submissions and to a Shopify return only through `registration_links (registration_id, submission_id,
shopify_return_id, decided_by, evidence)`. Proposed only when evidence agrees; Santi decides the rest; unresolved
LIVE returns block cutover. Cancellation of a submission acts on every member of its Shopify return
(`submission_lines.return_line_item_id` → return id stored on the submission at confirm, Codex R2-2).

## D. Field authority (Santi decision 5)

Correos registration owns `locator/carrier` of a CORREOS shipment; Amphora supplies `status` (warehouse lifecycle)
for every shipment with an `amphora_return_id` (all countries — closes the SELF-domestic gap) and owns carrier data
only for AMPHORA/SELF shipments. Test: Amphora reports a different carrier for a Correos parcel → ignored, logged.

## E. Cutover (Santi decisions 3, 4)

Prereqs: `VERCEL_DEPLOYMENT_ID` system env exposed (Workflow needs it); RET approve + cancel proven on one real return
(rev 2 §8). Then: 0017 via `!` → snapshot + registrations dry-run → Santi's link decisions → **pause** → drain
checklist (6 crons idle, Stripe webhook queue held by Stripe, Amphora webhook unregistered (verify), no scripts
running, no preview pointed at prod in use) → final copy → deploy → unpause → watch one 15-min cycle, 07:00, 08:00.
**Roll forward only.** Note: previews still share the prod DB (F2 not done) — a preview run would act on prod; no
preview of this branch is used against prod, E2E runs on a Neon branch with its own env.

## F. Build (single deploy, gated build stages, Codex code review per stage)

F4-1 model + lifecycle run + steps + recovery start; F4-2 customer paths (command id, success, tracking, cancel,
panels) + dashboard; F4-3 matcher/sync/webhook by stored ids + field authority; F4-4 history snapshot/registrations
+ cutover scripts. Tests: rev 2 §9 + Workflow integration tests (`@workflow/vitest`): kill after `returnCreate` →
run resumes and books once; duplicate start → one run; REQUESTED → failed + alert.

## G. Claude's calls in rev 3 (for Santi to check)

1. REQUESTED customer return → refuse with reason + alert (not adopt).
2. Paid submission that fails confirm → `failed` + alert, refund decided by hand (as today).
3. Shipment row + effects created at `processing` (intent), not at `accepted`.
4. Correos lost response → fatal + alert, never re-booked.
