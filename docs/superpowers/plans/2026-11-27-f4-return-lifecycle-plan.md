# RS — Return shipments owned by the submission

Status: superseded by REV 3 at the end of this file; was PLAN **rev 2**, 2026-11-27, against `main` @ `76ee0a2`. Tier **HEAVY**. Codex round 1:
`2026-11-27-return-shipments-codex-review1.md` (0 P0, 8 P1, 1 P2 — every finding answered below, marked [R1-n]).
Round 2 is the last; whatever stays open goes to Santi as A/B. (The defect-replacement feature that prompted it was dropped by Santi 2026-11-27: defects are handled by hand, ~1–3 a month.)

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
- `origin` `booked|archived`; `method` `CORREOS|AMPHORA|SELF`; `destination` `amphora`.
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

---

# REV 4 — answers to the extra pass (`2026-11-27-f4-codex-review3.md`, all "A"), Santi's decisions 2026-11-27

Santi: **(i) preview isolation first** — F2a "Neon branch per preview" ships before F4 (order now F2a → F4);
**(ii) SELF lane included, full design.** Claude adopted Codex's "A" on findings 1, 2, 3, 6, 7 (foundation options).

## R1. Run identity and recovery generations [X-1]

`return_submissions.lifecycle_generation int`, `workflow_run_id`. Start uses token `submission:<id>:g<n>`; the
returned or conflicting run id is stored with a CAS on the generation. Recovery selects **unfinished effects**
(`shipment_effects.state NOT IN ('confirmed','rejected','resolved')`), whatever the submission's state; for each, it
reads the stored run (`getRun(id).status`): `running` → nothing; ended with unfinished effects → generation n+1
(CAS) and a new run. Every effect dispatch is guarded in Postgres by `(effect, generation, claim_token)`, so two
generations can never dispatch one effect. Exhausted retries / runtime failure → effect `unknown` + outbox alert.

## R2. One state/permission matrix [X-2]

`lib/submissionStates.ts` exports the SQL predicates, and every reader uses them (a test fails on a raw
`state = 'accepted'` outside that module):

| Question | States |
|---|---|
| owns its lines (no edit, no legacy, no other submission) | `processing`, `accepted`, `failed` (until resolved) |
| may be confirmed (Shopify return) | `processing`, by the lifecycle only |
| payment taken (Stripe redelivery = no-op) | `processing`, `accepted`, `failed`, `cancelled` with intent |
| settlement-eligible | `accepted` only (unchanged) |
| customer may cancel | `processing` with no effect past `undispatched`; `accepted` as today, per submission |
| dashboard member (no legacy fallback) | every state except `superseded`, `abandoned` |

## R3. Effects: frozen request, explicit outcome, no blind redispatch [X-3]

`shipment_effects`: `id uuid PK`, `shipment_id`, `kind`, `command_key` (attempt id / template), UNIQUE
`(shipment_id, kind, command_key)`; `state undispatched → dispatched → confirmed | rejected | unknown → resolved`;
`request jsonb` frozen at dispatch; `external_id`, `evidence`, `resolved_by`. A step that finds its effect
`dispatched` without outcome (re-entry after a crash) reconciles by provider evidence ONLY:
- Amphora: GET by `order_names`, **all pages** (fix `amphora.ts:200` to follow pagination), record whose
  `external_id = submission_id` → `confirmed`; none → `unknown` (provider consistency unproven).
- Shopify `returnCreate`, Correos, Postmark: no correlation key → `unknown`.
`unknown` = outbox alert + dashboard list + CLI `scripts/resolve-effect.ts --effect <id> --confirmed <external id> |
--rejected | --redispatch --by --evidence --write` (audited). Nothing ambiguous is ever re-sent automatically.

## R4. SELF lane, full lifecycle [X-4]

`amphora_create` (PENDING) → `notify:instructions` → wait on hook `self-tracking:<submission>:g<n>`; each customer
tracking submit is a `tracking_attempts` row (`id`, shipment, locator, carrier, `submitted|verified|rejected`) and
resumes the hook with its id; live verification (Correos/NACEX/bpost) or the ops panel decides; `verified` →
`amphora_approve` effect keyed by the attempt id → `notify:tracking-confirmed`. Nudges are `sleep()` in the run
(replaces `selfReturnSweep`). Cancellation takes the submission lock and is refused while an `amphora_approve` is
`dispatched|unknown`; the run re-reads cancellation before every step.

## R5. Environments and drain [X-5]

F2a first: preview deployments get their own Neon branch (Neon–Vercel integration); check: a preview's
`DATABASE_URL` host ≠ prod's. Workflow runs are pinned to their deployment: migrations stay additive while any run of
an older deployment is unfinished; the cutover drain adds "no Workflow run in flight" (`workflow inspect runs
--backend vercel`) — trivially true at the first cutover (old code has none), a gate for every later schema change.

## R6. Submit command [X-6]

Command id generated by the client, kept in `sessionStorage` across reloads; stored at proposal with UNIQUE
`(order_id, command_id)` and the agreement's hash; reuse with a different agreement → refused; lookup is scoped by the
session's order. Stripe Checkout creation uses `idempotencyKey = command_id` (Stripe supports it) and stores the
session id, so an interrupted creation resumes the same session.

## R7. History → operations [X-7]

`return_shipments.registration_id` (FK, nullable, only for pre-cutover parcels); `registration_links UNIQUE
(registration_id, submission_id)`. `legacy.ts` recording a pre-ledger submission inserts its shipment in the same
statement, linked to a registration ONLY if a `registration_links` row for that Shopify return exists; else refused
for a human.

---

# REV 5 — refresh against `main` @ `f9e606e` (2026-12-01)

Foundations (verbatim, Santi 17 Oct 2026): *1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag,
retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger
than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently. 2. Before designing
anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.*

Status: rev 4 + this refresh. Codex plan rounds: 2 of 2 used, plus the extra pass (review3), all answered in rev 4.
Rev 5 adds no new mechanism; it re-bases rev 4 on the code that will ship and records what changed underneath it.

## What changed since `76ee0a2`

- **F2a shipped** (#55 code, env 2026-11-30/12-01). Every service key is read only through `lib/server/serviceEnv.ts`
  (`shopifyEnv/amphoraEnv/correosEnv/postmarkEnv/stripeEnv` → config or `ServiceNotConfigured`). Ten files this plan
  names changed only in how they read keys (tracking-sync, both webhooks, `db/queries.ts`, `amphora.ts`,
  `amphoraReturn.ts`, `submitTracking.ts`, `settlement/{recovery,run,shopify}.ts`); no behaviour the plan relies on moved.
  Preview deployments now get their own Neon branch (`preview/<git-branch>`, Neon–Vercel integration) and carry no
  Shopify/Amphora/Correos key, a Postmark **sandbox** token and a Stripe **test** key. Check passed 2026-12-01 on
  `dpl_3eyFBBKJpuXHGHKKELgiVFdeETw4`. This satisfies R5's prerequisite.
- **Re-anchored citations** (same text, new line): `amphora.ts:200` → `:178` (`getAmphoraReturnsByOrderName`, R3
  pagination fix); `amphoraReturn.ts:373` → `:378` (`approveAmphoraReturn(created.id…)`). The other 7 cited lines are unchanged.
- **New evidence for R6 / §A** — 3rd "crash screen after a booked return": #313706 (13602691612998), 2026-11-30
  21:11:41Z, iPhone Safari, submit POST ~20 s, submission accepted 21:11:24Z, DHL booked, email Delivered 21:11:43Z.
  Cause is explicit in `app/[id]/components/buttons/asyncButton.tsx:71` (`if (outcome.kind === "unknown") throw`),
  deferred to F4 on purpose. Same shape as #313180 and 13597426581830.

## What the official docs say that rev 4 did not (workflow 5.8.1 / @workflow/next 5.1.7, read from the packages)

1. **Next 14.** `@workflow/next` declares `next >13`; the guides are written for Next 16 (`next.config.ts`, `proxy.ts`),
   and lifecycle hooks register reliably only on **Next ≥ 16.3** (`observability/lifecycle-hooks.mdx`). Nothing in
   the docs proves the transform + `/.well-known/workflow/v1/*` routes on Next 14.2.4 with `next.config.mjs`.
   The foundation plan's "F3 before F4" line was written before Santi's 2026-11-25 order (F4 first) and is now marked as superseded.
2. **Tests.** `@workflow/vitest` (in-process integration tests, the §F "kill after returnCreate" proof) needs
   **vitest ≥ 3.1 and vite ≥ 6**; the repo is on vitest 2.1.9.
3. **Preview behaviour of steps.** On a preview a step calling Shopify/Amphora/Correos gets `ServiceNotConfigured`
   before any request leaves. Rev 4 does not say what the effect row records for that.

## Decisions for Santi (rev 5)

- **D1 — runtime proof before building.** Build stage **F4-0**: on a branch, `workflow` + `withWorkflow` in
  `next.config.mjs`, `middleware.ts` matcher already excludes Workflow paths (`middleware.ts:29`), one throwaway
  workflow with a step, a `sleep`, a hook and a `FatalError`; deploy to a preview (now isolated); prove start →
  resume after redeploy → hook resume → `getRun` status, and `workflow inspect runs --backend vercel`.
  **A:** F4-0 first; if Next 14 fails, F3 (Next 16) goes before F4 and this plan waits. **B:** do F3 first regardless.
- **D2 — test tooling.** F4-0 also moves the suite to vitest ≥ 3.1 (test-only change; the single-fork suite must stay
  green, revert-proved on one test). **A:** yes, in F4-0. **B:** skip `@workflow/vitest`, test steps as plain
  functions and prove orchestration only on the preview.
- **D3 — a step whose service is not configured** throws `FatalError` BEFORE dispatch, and its effect stays
  `undispatched` with `last_error = 'not-configured:<service>'` + outbox alert; it is never `unknown` (nothing left
  the process). **A:** as written. **B:** treat as `rejected`.
- **D4 — approve rev 4 as the spec** (R1–R7 with Codex's "A" options, §G calls 1–4) plus D1–D3. After approval the
  build runs F4-0 → F4-1 … F4-4 as in §F, each stage with its own suite and one Codex code review; nothing deploys
  until the single cutover (§E).

## Santi's decisions on rev 5 (2026-12-01)

D1 **A** (F4-0 runtime spike first; F3 goes first only if Next 14 fails). D2 **A** (vitest ≥ 3.1 in F4-0).
D3 **A** (not-configured → `FatalError` before dispatch, effect stays `undispatched` + `last_error` + alert).
D4 **approved**: rev 4 + rev 5 is the F4 spec. Build starts with F4-0.

## F4-0 result (2026-12-01) — Workflow 5.8.1 runs on Next 14.2.4: D1 settled, F3 is NOT a prerequisite

Branch `feat/f4-0-runtime` (`ce6aaee` vitest, `89db17b` spike, throwaway — never merged). Previews isolated (F2a).
- **Tooling (D2):** vitest 2.1.9 → 3.2.7 + vite 6.4.6. Suite 160 files / 1752 tests green single-fork before and
  after; revert proof: breaking `returnOutcome`'s MISSING branch fails 2/9.
- **Build:** `withWorkflow(nextConfig)` in `next.config.mjs` + `using` declarations compile on Next 14.2.4; routes
  `/.well-known/workflow/v1/flow` and `/webhook/[token]` emitted; `middleware.ts` matcher needs no change.
- **Run A** (`wrun_…6GAM`, preview `dpl_37qv…`): step → `sleep("15s")` (16 s observed) → hook → step → `completed`.
  A second `start` with the same `experimental_hook` token returned the same run (`HookConflictError`, duplicate).
- **Run B** (`…K1G9`): `FatalError` in a step → run `failed`, exactly one attempt (no retry).
  Restarting with the same token after B ended created a NEW run (`…5G1Z`): **tokens are released when a run ends**
  — confirms Codex X-1; R1's Postgres-held generation + CAS is required, not optional.
- **Run C** (`…5P3C`): started on `dpl_37qv…`, waited on its hook across a redeploy (`dpl_8KRQ…`), resumed through the
  NEW deployment's route, `completed`; its steps ran on the original deployment — runs are pinned (R5 drain rule).
- **Drain gate:** `npx workflow inspect runs --backend vercel [-e preview]` lists runs with status; production: none.
- Observation (not F4): the project's functions run in `iad1` (project default) while Neon is `eu-central-1`; every
  query crosses the Atlantic. Workflow inherits this; it is a separate decision for Santi.

Next: F4-1 on a build branch off `main` with `ce6aaee` + the `workflow` install and config (no spike files).

## F4-1 build breakdown (2026-12-01) — from rev 4+5 and a mechanical inventory of `main` @ `f9e606e`

Foundations rules 1–2 apply verbatim (top of file); every task prompt repeats them and asks FOUNDATION vs PATCH.
Branch `feat/f4-1-lifecycle` (`41d6065` vitest, `a4caeb9` workflow + `withWorkflow`). Build stage only — no deploy.

**Inventory facts that shape the build** (file:line on `f9e606e`):
- Shopify `returnCreate` happens in `confirmSubmission` (`submissionConfirmation.ts:208`) before any lane; its DB
  write is a separate statement (`submissionScope.ts:265`), so a crash between them leaves a live return nobody
  recorded. No provider idempotency key exists for returnCreate or Correos `PreRegistro` (`shipping.ts:230`).
- AMPHORA intl books with `auto_approve: true` in the create (`amphoraReturn.ts:160-168`) — one call.
  CORREOS domestic pre-registers on Amphora as create + `PATCH approve` (`amphoraReturn.ts:368,378`), errors swallowed.
  SELF creates a PENDING Amphora ticket and discards its id (`selfBookedReturn.ts:95-103`).
- Postmark is called by three copies of an axios sender (`shipping.ts:267`, `amphoraReturn.ts:34`,
  `selfReturnEmails.ts:25`); none stores the MessageID or sends Metadata.
- Amphora read-back is unpaginated (`amphora.ts:178-185`).
- Stripe redelivery after a mid-run crash is a no-op (`webhooks/stripe/route.ts:269-271`): nothing recovers the return.
- 0 duplicate `(order_id, line_item)` in prod `productsorder` (checked 2026-12-01) → the UNIQUE is safe.

**Decisions made in this breakdown** (follow from the spec; none adds a mechanism):
- B1 Effects per lane. CORREOS: `shopify_return` → `correos_label` → `notify:label` → `amphora_create` →
  `amphora_approve` (domestic pre-registration, now recorded and alerted, not swallowed).
  AMPHORA: `shopify_return` → `amphora_create` (with `auto_approve`, Amphora's own primitive — one effect) →
  `notify:collection`. SELF: `shopify_return` → `amphora_create` (PENDING, id stored) → `notify:instructions` →
  hook → `amphora_approve` (keyed by tracking attempt) → `notify:tracking-confirmed` (R4).
- B2 `processing` replaces today's `accepted` at the two accept writers; `accepted` (+ `accepted_at`) is written only by
  the `shopify_return` effect's outcome statement, together with `recordConfirmation`. `processing_at` added.
- B3 OWN for `processing`/`failed` is by `submission_lines.productsorder_id` (no return line item exists yet);
  for `accepted` it stays by `return_line_item_id` (`rowNotHeldBySettlement`). Both live in `lib/submissionStates.ts`.
- B4 One Postmark sender `lib/server/postmark.ts` (returns MessageID, sends `Metadata.submission_id`/`effect_id`);
  per R3 a lost response is still `unknown` — the metadata is for the human resolving it.
- B5 Lifecycle recovery runs as the first phase of `settlement-recovery` (keeps the cutover drain list at 6 crons).
- B6 Proofs split by layer (Santi, 2026-12-01): the once-only invariant on the effect functions (PGlite + pg16 race);
  the workflow body for order/branching; `@workflow/vitest` with in-memory steps for runtime semantics (token
  dedupe, new run after end, hook resume, FatalError no retry); the real kill-and-resume E2E on the isolated preview.
- Out of F4-1 (later stages, single deploy): `/success`, command id, Stripe idempotency key, tracking submit,
  cancellation, dashboard (F4-2); matcher/sync/webhook on stored ids (F4-3); history + cutover (F4-4).
  Between stages the branch is not deployable — by design.

**Tasks** (sequential, each green on the single-fork suite, committed):
T1 migration 0017 + `db/schema.ts` + harness list + migration test. T2 `lib/submissionStates.ts`, every reader
moved, guard test over SQL and TS comparisons. T3 effect engine `lib/lifecycle/effects.ts` (claim, dispatch, outcome,
reconcile→unknown, not-configured, alerts) + `scripts/resolve-effect.ts`. T4 provider effects split out of the lanes
(+ pagination fix, + `postmark.ts`). T5 `workflows/returnLifecycle.ts` + run identity/generations (`ensureRun`, CAS).
T6 intent at the free submit and the webhook; inline confirm/book/revert and `persistReturnMethod` removed.
T7 recovery phase. T8 integration tests, full suite, whole-branch Codex code review.

### F4-1 progress and decisions made while building (2026-12-01, branch `feat/f4-1-lifecycle`, not pushed)

Done: T1 `4fb86bd`, T2 `17a4f5d`, T3 `036fbcf`+`16a2d90`, T4 `f4da544`, T5 `0445710`. Suite 166 files / 1819 green
(single fork), tsc clean, `next build` clean.

- B7 Lifecycle recovery restarts a submission only when its run has ENDED (failed/cancelled, or none recorded) and it
  still has `undispatched`/`dispatched` effects. A submission with an `unknown` effect is excluded: it waits for a
  human (`resolve-effect`), and restarting it would only stop again. A run that completed `{stopped}` is not
  restarted either. This narrows R1's list on purpose.
- B8 The plan is data: intent writes the lane's effects with `shipment_effects.seq` (1..n, unique per shipment); the
  run reads them in `seq` order (`lib/lifecycle/lanes.ts` is the one place a lane's order is written). Effects that
  may not happen (SELF reminder, approve per verified attempt) have `seq` NULL and are created by the run when it
  decides to. `AMPHORA_DOMESTIC_PREREGISTER` is read once, at intent, and frozen into the plan.
- B9 Deviation from B1: no `notify:tracking-confirmed` — no such email exists today and writing customer copy is not
  F4-1's call. SELF ends at `amphora_approve`. To Santi: keep it out, or add the email (copy needed).
- B10 Correos may register a parcel and return no PDF: `correos_label` is `confirmed` (the parcel exists), and the run
  stops before `notify:label` with an alert instead of emailing nothing.
- B11 A refused `notify` alerts and the run continues (the parcel is real); any other refusal stops the run with an
  alert; a refused `shopify_return` moves the submission to `failed` + alert (money is decided by a human).
- Open for Santi (from T4): (a) `getAmphoraReturns()` is still unpaginated — amphora-sync, auto-approve and the
  receipt sweep likely miss records past page one; the paginated helper exists, but switching auto-approve is money
  tier, so it is a decision, not a drive-by. (b) An unresolved SKU is dropped from the Amphora items as today;
  recommend refusing (FatalError + alert) instead. (c) iad1 vs fra1 function region (F4-0).

### F4-1 T6 finding (2026-12-01) — corrects the F4-0 conclusion

T6 committed on `feat/f4-1-lifecycle`. `next build` FAILS once a **server action** (`actions/return.ts` → submit
handler) imports `workflow/api`: `@workflow/core/dist/runtime/world.js` — "Cannot get final name for export 'z' of
@workflow/world-local/node_modules/zod/v4". A **route handler** importing it builds (the webhook alone builds; the F4-0
spike was a route). Externalising `@workflow/world-local` only moves the error to `world-vercel`; Next 14 ignores
`serverExternalPackages` that `withWorkflow` sets. So "Workflow runs on Next 14" (F4-0) holds for routes only.
Decision for Santi: (A) F3 (Next 16) before F4 ships — the plan's own D1 fallback; or (B) externalise both world
packages under Next 14's key — works against Workflow's bundling, judged PATCH.
Also from T6: nothing writes `orders.return_method`/`return_submitted_at` on submit any more; their readers (cancel
eligibility, amphora-sync, amphora webhook, SELF nudges/sweep, self-tracking review + panel, legacy terms,
claimForCancellation, activeSelfSubmission, db/queries SELF lists) are CUTOVER GATES for F4-2/F4-3.
Santi (2026-12-01): **(A) F3 first.** Spike the same day: F4-1 (`be87a72`) with next 16.4.6 + react 19 → Turbopack
"✓ Compiled successfully", "26 steps, 1 workflow"; the only failures were the expected Next 15/16 API type changes
(async cookies/headers, revalidateTag arity, redirect/not-found helpers). F3 plan: `feat/f3-next16`
`docs/superpowers/plans/2026-12-01-f3-next16-plan.md`.
F3 shipped 2026-12-01 (PR #56, `58e8ae6`, prod on Next 16.4.6). `feat/f4-1-lifecycle` rebased onto it (local, not
pushed): `next build` passes with the submit server action importing `workflow/api` — "26 steps, 1 workflow"; tsc,
eslint 0, single-fork 155 files / 1797 tests. The Next 14 blocker is closed. Next in F4-1: T7 (recovery: refuseEffect
for label-missing as data, SELF resume + deadline sleeps, wiring, tests), T8.

### F4-1 T7 plan (2026-12-01) — `2026-12-01-f4-1-t7-recovery-plan.md`
Two Codex plan rounds (`…-t7-codex-r1.md`, `-r2.md`) found defects in committed T3–T5 code too (domestic approve key
mismatch, operator-confirmed effects never applied, a refused email blocking recovery, SELF verified-attempt loss).
**Supersedes B5:** lifecycle recovery is its own cron (`/api/cron/lifecycle-recovery`), not a phase of
settlement-recovery — a hang there cannot starve settlements; drain list 6 → 7. **Santi 2026-12-01 (send fence):**
re-entry marks `unknown` at once; the claimant's late truth may clear `unknown`; `--redispatch` refused until
`dispatched_at + 30 min`. New in 0017 (unapplied, edited in place): state `refused`, `applied_at`,
`return_submissions.lifecycle_checked_at`.

### F4-1 T7 built (2026-12-01, `feat/f4-1-lifecycle` @ `2e43c6d`, local)
Commits `3515b4e`…`164d59f` (spec §1–§6), `4d85c70` (coordinator: permanent shopifyReturn conditions → FatalError;
boundary scan via git), `8b14265`…`2e43c6d` (Codex code review, 4 findings, all reproduced + fixed: refusal/unknown/
not-configured commit with their alert in ONE statement; `applyResolutions` by effect identity before the plan walk;
notify config declared once per template incl. app URL; Shopify reads: failed/incomplete → retryable, only an
authoritative answer refuses). `getOrderTotal` now reads `orders/{id}.json` (404 → null) instead of
`orders.json?query=id:` (an undocumented REST parameter). ~~UNVERIFIED~~ **Resolved 2026-12-01, no live bug:** main
passes the fetched order's id to `returnCreate` and resolves fulfillment lines from it, so a wrong order would fail
every return; returns succeed daily, so Shopify honours it. The by-id read removes the reliance at cutover.
Suite 161 files / 1859 green, tsc 0, build "28 steps, 1 workflow". Open for Santi: `insertAlert` on the ops_alerts-only
writer (takes an alert object, never SQL; type-tested) — revisit as a builder insert-select after P2 (drizzle 0.45).
Next: T8 (@workflow/vitest body runs, pg16 claim-vs-tracking race, whole-branch Codex review). **Superseded: see T8 below.**

### F4-1 T8 built + rebased onto P2 (2026-12-01, `feat/f4-1-lifecycle` @ `9bdfd5b`, local)
T8 commits (pre-rebase `12c4b74`, `3d992f9`, `7f84edb`): 30 tests in three layers, each wiring test revert-proved
(R1–R13): (1) the real `returnLifecycle` on `@workflow/vitest` 5.0.16 (devDependency) over PGlite: duplicate start,
FatalError not retried, old generation cannot claim, SELF start-hook buffering + absolute deadlines incl. a restart past a
deadline, every stop branch; (2) real PostgreSQL 16, two connections: reminder claim vs tracking writer in both lock
orders, two generations, two same-generation senders → one dispatch; (3) T6 intent for CORREOS (pre-registration on/off),
AMPHORA, SELF through the real submit handler and Stripe route, incl. redelivery and a crash between intent and start.
No production defect found.
**Rebased onto main @ `688bda8` (P2):** P2's PGlite 0.3.16 kept. Two files T6 deleted but P2 had edited were revived by
the rebase and removed again (`0827b84`: lib/submissionConfirmation.ts, lib/server/amphoraReturn.ts; nothing imports
them). The test driver now speaks neon 1.x (`sql.query`; a bare call throws) and F4's error logs go through
describeError (`9bdfd5b`). Gates: tsc 0, eslint 0/0, single-fork 166 files / 1900 (one run had 2 transient
`reconcileLedgerDb` failures that passed alone twice and in a full rerun), build "28 steps, 1 workflow".
Whole-branch Codex review running on `9bdfd5b`.
Open for Santi (from T8): our own refused `shopify_return` (agreed lines gone) stops the run with an alert but leaves the
submission `processing`; only Shopify's rejection marks it `failed` (B11 vs T7 §1b; a test pins current behaviour).
Left for the isolated-preview kill-and-resume E2E: the Vercel world (atomic start hook, queue delivery, token release),
a real function kill + replay, multi-day sleep, Neon HTTP transactions under concurrency, real provider answers, the
recovery cron (schedule, 80 s budget), real Stripe signatures. Untested: `WorkflowStartError` (unknown start outcome);
the local world never produces it, and recovery's same-generation start would resolve it via HookConflictError.

### F4-1 whole-branch Codex review (2026-12-01, on `9bdfd5b`) → NOT SHIP; fix round T9
Full output: `2026-12-01-f4-1-branch-codex-review.md`. 7 findings, all PATCH. Coordinator re-read the code and
confirmed 1, 2, 4, 5; 3 and 6 reproduced by Codex, not yet re-checked; 7 is a test gap.
1 (blocker) a `processing` submission does not exclude another proposal/checkout for the same lines (only index:
one AWAITING per order) — F4 widens main's seconds-long window to the lifecycle's duration. 2 a claimant's lost write
returns a resolved-confirmed effect as `confirmed` without `adoptResolved` (effects.ts:497). 3 a terminal provider
outcome and the submission's `failed`/alert are not one durable boundary. 4 shopify_return drops a non-refundable
agreed line and confirms. 5 amphora_create drops an unresolved SKU and confirms. 6 Correos customs + email contents read
the whole order, not this submission's lines. 7 the two-label test never runs the body.
**Decisions (Santi, 2026-12-01):** (D-T9a) an agreed return that cannot be done IN FULL (a line not refundable in
Shopify, or a SKU that does not resolve) is refused WHOLE with an ops alert naming the lines — nothing partial is ever
booked; supersedes the "SKUs as today" carry-over and the open "dropped-SKU policy". (D-T9b) whenever the Shopify return
cannot be created — Shopify's rejection OR our own refusal — the submission becomes `failed`, with its alert in the same
statement; supersedes the T8 open point (own refusal left it `processing`).
**T9 plan APPROVED 2026-12-01:** `2026-12-01-f4-1-t9-fix-plan.md` (rev 2 + round-2 closure; Codex r1 2 blockers/6 majors
→ all CLOSED in r2). Santi confirmed (D-T9c): a customs return (Canarias/Ceuta/Melilla) with >5 lines is refused whole.
Superseded by T9: B11 and the T8 open point (by D-T9b); "SKUs as today" and the dropped-SKU open item (by D-T9a);
§E cutover sequence (replaced by the plan's 8-step sequence: 0017 is NOT old-code-safe — it runs single-transaction
inside the pause after writer drain); T7 §1b (our refused shopify_return ⇒ submission `failed`). New: abandonment
settles on Stripe's session status and shares the webhook's acceptance path; `resolve-effect` refuses any decision on a
`failed` submission; F4-2 gains an audited `failed → cancelled` release; the ops outbox is at-least-once by contract
(Postmark has no idempotency key) — a duplicate ops email is possible and accepted.

### Prod finding 2026-12-02 (#313313): Amphora return ids are not derivable — open for Santi
A customer cancelled a SELF return; `cancelReturn.ts` cancelled `SHP <order id>`, but Amphora had issued `RET 179614317731942304`
for it. The 404 was tolerated (SELF), the RET stayed PENDING, and the customer's re-submit (CORREOS) was refused at
pre-registration ("Already exists one return with this id"). Repaired by hand (RET approved with the Correos label).
On `feat/f4-1-lifecycle`, create/approve already use `return_shipments.amphora_return_id`, but **cancellation
(`lib/server/handlers/customer/cancelReturn.ts:99`) and the SELF tracking pin (`lib/pinSelfTracking.ts:28`) still derive
`SHP <order id>`**. Proposed (FOUNDATION, rule 4): both read the stored id; a missing id is a fact to alert on, not a
404 to tolerate. **Decided 2026-12-02 (Santi): in F4-1**, built as T9 fix F7 (cancel + SELF pin read `return_shipments.amphora_return_id`; SELF-404 tolerance removed; missing id on a non-SELF submission refuses + alerts).

### Cutover sequence — G1 step: backfill stored Amphora ids (2026-12-02, decided by Santi; built on `feat/f4-1-lifecycle` @ `682d761`)
The cutover sequence is the 8-step one in `2026-12-01-f4-1-t9-fix-plan.md` § Cutover (§E, revised). It gains two
lines for `scripts/backfill-amphora-return-ids.ts` (dry run by default; `--write` writes):
- **Step 1 (dry run, outside the barrier):** run it without `--write` against the Neon branch of prod with 0017
  applied. It only READS Amphora (`GET /returns` by order name, then by id). Take its "FOR OPS" list to Santi/ops
  before the pause.
- **Step 6a (inside the barrier, after 0017 is verified, before step 7's deploy):** run it with `--write` against
  `ShamelessReturns`, then once more (it must report 0 in scope for every written submission: idempotent).
What it does: for every `accepted` submission with no settlement operation and no `return_shipments` row (= accepted
before the lifecycle), it reads Amphora by the order's name, keeps records with `external_id` = order id or `order_id`
= `SHP <order id>` that are not FINISHED/FINISHED_REJECTED, confirms each by id (the name view lags; a cancelled
return is absent), and on exactly ONE live record inserts the shipment row (submission id, order id,
`return_method`, `amphora_return_id`) — from the submission's own data, never overwriting. Zero, several, a record
two submissions would both claim, or a `return_method` outside CORREOS/AMPHORA/SELF: nothing written, listed for ops.
`amphora_external_id` stays NULL. A backfilled row has no `processing_at` and no effects, so recovery never runs it.
Expect for ops (after H1 `6a6ecae`, a `RET` of ours plus Amphora's null-external_id `SHP` shadow is WRITTEN, not listed): CORREOS returns
booked without pre-registration and SELF returns with no ticket (zero records) — those have nothing at Amphora to
cancel, but cancellation still refuses them ("no shipment recorded") until ops records them by hand.
