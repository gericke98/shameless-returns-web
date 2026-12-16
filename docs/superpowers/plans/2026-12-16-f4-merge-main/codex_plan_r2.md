# VERDICT NOT READY

Rev 2 resolves several important design problems, including the protected roster, the admission retry, and the distinction between observation and persistence. **It still has three fundamental cutover blockers** involving migration dependencies, admission identity and execution authority.

I also found additional issues in provider reconciliation and email ownership that the revised plan does not account for.

I would approve the direction of the merge. I would **not approve this plan as the implementation and activation contract**.

## 1. Evidence and scope

| Reference | Verified |
|---|---|
| `H` | `feat/f4-cutover` at `ae4de80` |
| F4 application code | `391379f`. Subsequent changes are documentation only. |
| `M` | `origin/main` at `0e671df` |
| `P` | `docs/superpowers/plans/2026-12-16-f4-merge-main.md` |
| `R1` | `docs/superpowers/plans/2026-12-16-f4-merge-main/codex_plan_r1.md` |

I read the complete plan, including Rev 2, the complete round-1 review and the official Workflow skill. I inspected both code versions using local Git and filesystem reads.

`.claude/skills/`, `node_modules/workflow/docs/` and `node_modules/next/dist/docs/` are absent. I could inspect the official installed skill, but could not independently consult the missing bundled manuals under the offline restriction.

**CLOSED means closed at the design level.** Rev 2 has no corresponding implementation yet. No runtime results, production configuration or database population are assumed.

## 2. The 13 required changes

| # | Required change | Rev 2 | Status | Judgment |
|---|---|---|---|---|
| 1 | Migration dependency cycle | R2-1 | **PARTIAL** | FOUNDATION split, additional incompatible dependencies remain |
| 2 | Count committed admissions | R2-2 | **PARTIAL** | FOUNDATION accounting, PATCH uncertain-commit identity |
| 3 | Observation, admission and dry parity | R2-3, M2 | **PARTIAL** | FOUNDATION projection, incompatible transaction design and incomplete capability separation |
| 4 | Full protected roster | R2-4 | **CLOSED** | FOUNDATION |
| 5 | Activation barrier for every writer | R2-5 | **PARTIAL** | FOUNDATION pause, PATCH incomplete inventory and unsupported hold coverage |
| 6 | Unambiguous provider identity | R2-6 | **PARTIAL** | FOUNDATION cardinality, incomplete ownership enforcement |
| 7 | Shared paginated transport | R2-7 | **PARTIAL** | FOUNDATION structure, missing caller and boundary contracts |
| 8 | Typed failures throughout | R2-3, R2-8 | **PARTIAL** | FOUNDATION direction, remaining textual decisions need explicit removal |
| 9 | Failure visibility and runtime budgets | R2-7, R2-8 | **PARTIAL** | FOUNDATION reporting, runtime budget contradiction remains |
| 10 | Historical cleanup and collection | R2-5, R2-11 | **PARTIAL** | FOUNDATION gates, incomplete historical population and dispatch boundary |
| 11 | Replay and language ownership | R2-10 | **PARTIAL** | FOUNDATION policy, missing persistence and shared-parcel ownership |
| 12 | Merge sequencing and expanded M13 | R2-12 | **CLOSED** | FOUNDATION at plan level |
| 13 | Crons, dependencies and deployment checks | R2-13 | **CLOSED** | FOUNDATION as a verification requirement |

**3 CLOSED, 10 PARTIAL, 0 wholly unaddressed.**

## 3. Every round-1 P0/P1 finding

| Finding | Status | Rev 2 | Remaining issue |
|---|---|---|---|
| P0-1 Migration cycle | **PARTIAL** | R2-1 | `0018` registration writes depend on `0029` |
| P0-2 Admission cap | **PARTIAL** | R2-2 | Submission ID cannot identify a particular commit |
| P0-3 Dry observation parity | **PARTIAL** | R2-3 | Transaction feasibility, projected authorization and capabilities |
| P0-4 Protected roster | **CLOSED** | R2-4 | FOUNDATION |
| P0-5 Recovery activation | **PARTIAL** | R2-5 | Additional admission and dispatch authorities |
| P0-6 Provider identity | **PARTIAL** | R2-6 | Adoption, contradictory IDs, release and effect outcomes |
| P1-1 Registration failure visibility | **PARTIAL** | R2-8 | Sweep and sync covered, auto-approve aggregation unspecified |
| P1-2 Deadline adapter | **PARTIAL** | R2-7 | Listing deadline corrected, route budgets unresolved |
| P1-3 Retry and reason parsing | **PARTIAL** | R2-3 | Retry closed, upstream and downstream string contracts remain |
| P1-4 Lost reporting capabilities | **PARTIAL** | R2-8, R2-9 | Evidence completeness, execution eligibility and correlation |
| P1-5 Collection cutover | **PARTIAL** | R2-5 | Approved apply starts an executor inside the pause |
| P1-6 Compilation sequencing | **CLOSED** | R2-12 | FOUNDATION |
| P1-7 Missing tests | **CLOSED** | R2-12 | FOUNDATION for the original table. New findings require additional cases. |

---

# 4. Remaining decisions for Santi

## D1 — P0. The migration split still cannot execute as specified

**R2-1 — PARTIAL.**

`P:166–172` correctly moves the payment postconditions. The dependency analysis stops too early.

### Verified

| Boundary | Actual dependency |
|---|---|
| `0018` | Creates registrations, links, residual census and the restricted evidence table. `H drizzle/0018_parcel_registrations.sql:80–145,386–424` |
| `0019` | Explicitly requires successful registration postconditions a–i. `H drizzle/0019_parcel_registrations_validate.sql:1–6` |
| `0020` | Adds payment ownership, notification binding, registration-owned effects and Stripe evidence support. `H drizzle/0020_customer_paths_and_observation.sql:18–34,119–120,204–226` |
| `0021` | Requires collision-free canonical tracking identities. `H drizzle/0021_track17_auto_check.sql:12–34` |
| `0022` | Adds SELF wake ownership. `H drizzle/0022_self_woken_attempt.sql:18–19` |
| `0023` | Establishes original-payment relations and backfills them. `H drizzle/0023_submission_payments.sql:24–62` |
| `0024` | Creates refund obligations. `H drizzle/0024_payment_refunds.sql:28–62` |
| `0029` | Creates stock holds and adds the effect's stock-hold reference. `H drizzle/0029_amphora_stock_holds.sql:43,106` |

The proposed payment step is valid after `0023`. Waiting through `0024` is also valid.

**The registration step has three additional dependencies.**

1. `cutover.ts:136–144,150–158,775` reads and stores `stripe_payment`. The `0018` constraint rejects that subject kind until `0020:214–216`.
2. `parcels/ops.ts:321–334` combines registration, payment and notification binding. Notification binding writes columns and registration-owned effects introduced by `0020`. See `cutover.ts:446–465`.
3. `cutover.ts:256` invokes `recordLegacyParcel`. `legacyParcel.ts:233–249,314–323` constructs and executes `holdStartStatement`, which references `amphora_stock_holds` and `stock_hold_id` at `stockHolds/start.ts:45–72`. Neither exists before `0029`.

The residual census has the same problem when an approval is required. Postcondition i requires an approval or disposition. The approval writer calls `holdStartStatement` at `settlement/legacy.ts:222`, and the CLI calls admission at `scripts/reconcile-legacy.ts:526`.

**Inferred consequence:** a representative cutover containing a new admissible legacy basket can fail before `0019`, even after payment checks are extracted.

### Decision

- **A — FOUNDATION, recommended.** Define a complete dependency graph for historical registration, residual decisions, payment evidence, notification binding and stock initialization. Separate historical import from live acceptance. Give historical stock initialization one explicit owner after its schema exists, with a completeness postcondition before activation.
- **B — FOUNDATION, larger migration change.** Reorder the unapplied schema and validation migrations so the complete final schema exists before historical domain writers execute. Re-establish every migration prerequisite and validate the final population under the barrier.

B reduces historical writer variants but requires substantially more migration review.

Catching missing relations, skipping stock statements conditionally or suppressing postconditions remains **PATCH**.

---

## D2 — P0. `submissionId` cannot resolve an uncertain admission commit

**R2-2 — PARTIAL.**

Counting before dispatch is correct. The remaining problem is `P:177`.

### Verified

- F4 permits multiple admissions of one submission. Candidate selection excludes covered lines individually. `H lib/settlement/ledger.ts:1477–1485`.
- The admission CAS increments `admission_seq`, including when the current holder is already settlement. `H ledger.ts:425–443`.
- Operation insertion uses `ON CONFLICT (scope_key) DO NOTHING`. `H ledger.ts:463–471`.
- A stock hold also increments `admission_seq`. `H ledger.ts:536–550`.
- Admission currently starts reservation-release executors before returning to its caller. `H lib/settlement/admission.ts:103–115`.

### Inferred consequence

Reading operations by submission ID after a lost commit acknowledgement cannot distinguish an earlier admission, this run's admission or a competing admission. Even a sequence increment alone cannot establish which action committed.

The proposed typed result is useful but insufficient for recovering the identity of a transaction whose result never arrived.

### Decision

- **A — FOUNDATION, recommended.** Persist a stable admission ID and run ID with the admitted membership and actual operation IDs in the guarded transaction. Count committed admissions from that authority. Start all dispatches afterward, including reservation releases.
- **B — FOUNDATION, lower availability.** Stop the run on an uncertain commit and require authoritative reconciliation before further admission. Preserve the known operation and admission evidence for that decision.

B sacrifices remaining throughput when the commit outcome is uncertain.

Continuing after finding arbitrary operations for the submission is **PATCH**.

Also make the cap a non-negative integer. Main's shared configuration accepts fractional numbers at `M lib/server/autoApproveConfig.ts:15–19,29–33`. A cap of `5.5` permits six admissions under the current comparison at `H autoApprove.ts:114`.

---

## D3 — P0. Armed preparation cannot run inside the proposed transaction

**R2-3 — PARTIAL.**

The shared observation and projection design is **FOUNDATION**. The literal transaction described at `P:183` is incompatible with the database adapter.

### Verified

`H db/drizzle.ts:59–81` explicitly exposes non-interactive Neon transactions. It cannot hold an interactive transaction across application round trips.

Preparation requires external calls, including:

- Shopify return evidence — `admission.ts:195–200`.
- Payment-root and paying-order reads — `admission.ts:233–251`.
- Stock coverage — `admission.ts:272–281`.

The existing ledger already implements a suitable guarded commit using lock statements, observation authority, receipt coverage, ownership and disposition checks. `H ledger.ts:357–372,410–442`.

Observation also creates investigations, supersedes effects and updates method changes. Projecting only the resulting physical fields is insufficient if those associated decisions affect eligibility. `H lib/parcels/refresh.ts:252–270,459–479`.

Manual execution currently receives write credentials. `H app/api/cron/auto-approve/route.ts:92–98`.

### Decision

- **A — FOUNDATION, recommended.** Fetch external evidence and prepare outside the transaction. Pass a typed decision with explicit versions and ownership predicates into the existing non-interactive guarded commit. Project the same eligibility-relevant changes for dry execution. Give manual dry only read capabilities, and unarmed execution read and operational-alert capabilities.
- **B — FOUNDATION, substantially larger.** Introduce a database-native persisted evidence model and perform deterministic preparation and commit together in SQL over that evidence.

B adds evidence persistence and database logic. A reuses F4's existing transaction model.

Both must retain M2's three modes and prove that manual dry cannot enqueue alerts, create investigations, start workflows or write stock holds, including exception paths.

---

## D4 — P0. The activation inventory misses actual writers

**R2-5 — PARTIAL. This is the largest operational blocker.**

### Verified cron audit

| Cron | Actual authority | Covered by R2-5? |
|---|---|---|
| `amphora-sync` | Accept/release stale proposals, reconcile method-change payments, refresh facts and start effects | **No** |
| `ops-alerts` | Dispatch queued communications | **No** |
| `receipt-shortfalls` | Refresh facts, start effects, open/resolve investigations and queue alerts | **No** |
| `settlement-recovery` | Admit approved lines, execute operations, cancel, refund and finalize | **Partial** |
| `lifecycle-recovery` | Start/wake runs, dispatch effects, observe/release holds and alert | **Partial** |
| `auto-approve` | Observe, admit, execute and report according to mode | **Partial** |
| `tracking-sync` | Record milestones, start effects and send operational alerts | **No** |
| `tracking-verify` | Register/check tracking, confirm attempts, dispatch approval and wake lifecycle | **No** |

Evidence:

- `H vercel.json:2–34`.
- `H app/api/cron/amphora-sync/route.ts:48–92`.
- `H app/api/cron/ops-alerts/route.ts:23`.
- `H lib/server/receiptShortfallSweep.ts:108–122,162–221`.
- `H lib/settlement/recovery.ts:66–118,160–187`.
- `H lib/lifecycle/recovery.ts:213–310`.
- `H lib/settlement/autoApprove.ts:79–93,213–245`.
- `H app/api/cron/tracking-sync/route.ts:76–126`.
- `H lib/track17Check.ts:280–339`.

### Three concrete omissions

**1. Recovery can create new admissions.**

`settlement/recovery.ts:71–76` calls `admit` for `approvalsAwaitingAdmission`. The query explicitly selects approvals that have no operation yet. `ledger.ts:1418–1430`.

An inventory of non-final operations cannot discover these.

**2. Operator holds are not universal execution fences.**

`P:206` proposes an existing operator hold for unexpected work.

Settlement holds cannot be opened over certain in-flight operations. `H lib/settlement/holdResolution.ts:191–215`.

The payment-refund claim is independently owned by payment ID and state. `H lib/payments/refundLedger.ts:297–303`.

Lifecycle execution likewise has its own claim and resolution authority. A settlement hold does not establish that these writers are stopped.

**3. The inventory precedes creation of new work.**

R2-5 inventories first, then applies collection decisions and backfills stock, then resumes. Both steps can create work absent from that inventory.

There is an additional conflict with R2-4. Creating an open operator hold during cutover adds an unresolved entry to the required operator roster, which `judgeRoster` explicitly fails. `M lib/server/protectedSubmissions.ts:74–78`.

### Decision

- **A — FOUNDATION, recommended.** Define an activation inventory for every actual executable population and its native authority. Include approvals awaiting admission, stale proposals, pending checkout links, workflow wakes, tracking attempts, queued communications, unresolved releases and work created by cutover itself. Repeat the complete inventory after the last authorized writer, before resume. Unexpected work without a valid native disposition blocks resume.
- **B — FOUNDATION, operationally more expensive.** Require every unexpected executable population to be fully resolved or drained before resume, without creating additional durable hold mechanisms.

B can extend the maintenance window considerably.

Treating `AUTO_APPROVE_ENABLED`, a deployment pause or a settlement hold as proof that every other executor is controlled is **PATCH**.

---

## D5 — P0. Collection apply starts execution inside the barrier

**R2-5 / P1-5 — PARTIAL.**

The census, human approval and application are now included. Their ordering still conflicts with the promised activation barrier.

### Verified

- `H scripts/collection.ts:122–125` passes `startEffectDispatch` directly into the apply operation.
- `H lib/collection/cutover.ts:236–242` starts the newly planned ask immediately.
- `H lib/lifecycle/run.ts:174–176` invokes the Workflow SDK's `start`.
- The official Workflow skill at `SKILL.md:199–227` establishes that `start()` creates a run independently of its completion.

The collection implementation also has explicit dispositions for existing sent, queued, in-flight and rejected notices. `H lib/collection/cutover.ts:97–111`.

**Inferred risk:** the apply operation can authorize execution before the final inventory. The Neon rehearsal's promise of no customer contact is also unsupported by database isolation alone.

### Decision

- **A — FOUNDATION, recommended.** Separate durable collection planning from executor activation. Apply approved decisions, verify the request, notice and ask identities, inventory them, and grant execution authority at activation through F4's existing recovery machinery.
- **B — FOUNDATION, earlier activation.** Explicitly make approved collection application the first live activation step. Complete every prerequisite inventory and obtain authorization before it. Isolate rehearsal provider and Workflow execution independently of the database.

B moves the point of external exposure earlier.

A failed `start()` followed by eventual recovery is not a barrier mechanism.

---

## D6 — P0. Four-way reconciliation does not cover the entire provider ownership lifecycle

**R2-6 — PARTIAL.**

The proposed `none | one | ambiguous | incomplete` result is **FOUNDATION** for correlation reads.

### Verified provider audit

| Path | Existing behavior | Assessment |
|---|---|---|
| Return create reconciliation | First matching `external_id` | Explicitly fixed by R2-6 |
| Return adoption | Reads the supplied provider ID and checks external ID | Requires explicit adoption authority |
| Return approval | Reads by frozen ID and separately verifies approval state | Preserve both checks |
| Reservation reconciliation | First matching reservation reference | Explicitly fixed by R2-6 |
| Reservation adoption | Selects supplied ID among matching names | Ambiguity policy unspecified |
| Reservation observation | Rejects multiple records, but can combine a different ID's status with an existing ID | **Unresolved** |
| Reservation release | Cancels stored ID, verifies `CANCELLED` afterward | Ownership precondition needs definition |
| Pickup | Rejects multiple open tickets and verifies created ticket identity | FOUNDATION |
| Operator stock-hold attachment | Persists supplied provider ID with operator evidence | Requires explicit relationship to automatic identity rules |

Evidence:

- `H lib/lifecycle/providers/amphoraCreate.ts:134–147`.
- `H amphoraApprove.ts:52–59,321–325`.
- `H amphoraReserve.ts:85–116`.
- `H amphoraReserveRelease.ts:41–46,55–76,102–116`.
- `H amphoraPickup.ts:146–163,189–200`.
- `H lib/stockHolds/observe.ts:205–217,257–288`.
- `H lib/stockHolds/resolve.ts:43–57,69–105`.

### New critical counterexample

Suppose a hold already stores provider ID `A`. A later complete listing returns exactly one matching reference, with provider ID `B` and status `EXCEPTION`.

`observe.ts:257–258` preserves `A` using `COALESCE` but applies the newly observed status. Lines `283–288` can consequently request a release from that status.

The result can associate B's evidence with A's cancellation.

This satisfies a naive `one(providerId)` check. It violates stable ownership.

Additionally, `drizzle/0029_amphora_stock_holds.sql:55–57,84–96` makes the generated reservation reference unique but does not establish unique ownership of the provider order ID.

The shared effect protocol currently only exposes `confirmed | absent`. `H lib/lifecycle/effects.ts:226,1126–1137,1229–1249`. R2-6 must specify how the new results survive that boundary.

A reservation's successful `201 {}` also legitimately leaves its ID unknown. `amphoraReserve.ts:91–92`. Creation acknowledgement and proved provider ownership are different facts.

### Decision

- **A — FOUNDATION, recommended.** Enforce a single provider identity invariant through reconciliation, adoption, observation and release. Once bound, every observation must agree with that ID. Persist contradictory evidence as a conflict. Enforce exclusive ownership where the provider contract requires it. Preserve effect-specific evidence such as approval state and `CANCELLED`.
- **B — FOUNDATION, more manual work.** Require an audited operator ownership decision whenever automatic reconciliation cannot establish a unique, consistent binding. No automatic release proceeds while that decision is outstanding.

Neither option may choose the first matching reference or silently preserve a conflicting ID.

---

## D7 — P1. The shared reader needs a complete caller contract

**R2-7 — PARTIAL.**

The transport extraction and per-resource schema are correct.

### Verified

- Main already has explicit `ListingCaller` and caller-bearing failure metadata. `M lib/server/amphoraListing.ts:36–43,188,214`.
- Its cursor validation is specific to `/returns`. `M amphoraListing.ts:275–295`.
- Its listing item permits nullable `product_id`. `M amphoraListing.ts:146–151`.
- F4's existing return type permits an omitted string, not an explicit null. `H lib/server/amphora.ts:125–133`.
- Method-change currently supplies a fixed callback timeout. `H lib/methodChange/request.ts:288`.
- Receipt and parcel-provider callers perform their own batching. `H lib/parcels/receipt.ts:435–442`, `providers.ts:74–77`.

R2-7 does not explicitly extend the caller union to F4's new consumers or specify the relationship between read schemas and write responses.

**Additional retained PATCH:** the main pickup script remains read-only, but still selects a return by order name and a ticket by first position. `M scripts/amphora-request-pickup.ts:218–226,256–271`. Its generated operator instructions can therefore target the wrong record, even though the script itself cannot send.

### Decision

- **A — FOUNDATION, recommended.** Require a typed caller, resource, filter, deadline and validated read model at every adapter. Keep write-response types separate. Require stable return and ticket IDs for the retained pickup report.
- **B — FOUNDATION, narrower operator tooling.** Remove the obsolete pickup report and use the F4 collection census and provider-identity machinery exclusively. Keep the same typed reader requirements for remaining consumers.

A preserves the operator tool. B removes another duplicate identity path.

---

## D8 — P1. Runtime budgets and failure visibility are still inconsistent

**R2-7 / R2-8 — PARTIAL.**

### Verified

| Component | Current budget |
|---|---|
| Receipt-shortfalls route | 60 seconds — `H app/api/cron/receipt-shortfalls/route.ts:15` |
| Receipt refresh alone | 120 seconds — `H lib/server/receiptShortfallSweep.ts:78,96` |
| Subsequent Shopify status read | No shared budget passed — `H receiptShortfallSweep.ts:113–115` |
| Per-request timeout | Maximum 10 seconds — `H lib/budget.ts:14,35–40` |
| Amphora sync | Separate phase budgets — `H app/api/cron/amphora-sync/route.ts:48–75` |

R2-7 fixes the distinction between a request timeout and listing deadline. It does not correct the impossible receipt-sweep allocation.

R2-8 explicitly covers sync and receipt sweeps. Auto-approve still needs an aggregate health contract. Its present total-failure condition uses `every`, and candidate exceptions currently send operational alerts individually. `H lib/settlement/autoApprove.ts:79–83,124–146`.

### Decision

- **A — FOUNDATION, recommended.** Give each route one end-to-end budget, propagated through all external reads, with bounded remaining work for durable writes and reporting. Report partial, total, budget-exhausted and unattempted evidence separately across all three consumers.
- **B — FOUNDATION, larger change.** Move work that cannot fit a route's execution envelope into separately owned durable Workflow runs, with persisted progress and completion reporting.

B increases runtime and operational complexity. Simply raising the route duration without controlling its work remains **PATCH**.

---

## D9 — P1. Typed failures and the pre-arm report need a stronger shared contract

**R2-3 / R2-8 / R2-9 — PARTIAL.**

### Verified

The proposed removal of the admission retry is **CLOSED — FOUNDATION**. `P:191` explicitly replaces `admission.ts:147–148,287–288,302–310` with contention.

The reason-string problem extends beyond the function named in R2-3.

| Producer or consumer | Evidence |
|---|---|
| Admission plan produces textual held values | `H lib/settlement/plan.ts:63–65,145–161` |
| Admission encodes receipt and stock decisions | `H admission.ts:218–222,279–287` |
| Settlement serializes held values | `H settle.ts:88–93` |
| Auto-approve parses returned line statuses | `H autoApprove.ts:225–234` |
| Gate parses domain reasons | `H lib/autoApproveGate.ts:241–260` |
| Stock reporting consumes old reasons | `H settlement/run.ts:167–171`, `stockGate.ts:90` |

R2-8 correctly retains `M lib/server/replacementOrder.ts:107–118` and the structured stock contract at `M lib/stockCoverage.ts:25–44`.

R2-9 does not explicitly restore three reporting requirements:

1. Source-specific completeness, with stable evidence-call identities.
2. Actual execution eligibility under F4's claim predicates, separate from dependency readiness.
3. Correlation between preparation, committed admission and operations.

Main's requirements appear at `M docs/superpowers/plans/2026-12-14-amphora-complete-listing.md:133–171`. F4's claim adds stock-release predicates at `H ledger.ts:881–898`.

### Decision

- **A — FOUNDATION, recommended.** Use typed evidence, hold, admission and execution results from their producers through the CLI and cron reports. Reuse the ledger's authorization predicates and record stable evidence and admission IDs. Render strings only at presentation boundaries.
- **B — FOUNDATION, less forecasting.** Restrict the report to proved evidence and authoritative ledger state. Explicitly mark unsupported forecasts and incomplete evidence, and block activation whenever required proof is missing.

B reduces the report's usefulness but avoids inventing execution conclusions.

Deleting the old report and replacing it with candidate counts and descriptive strings is **PATCH**.

---

## D10 — P1. Historical cleanup covers a narrower population than main

**R2-11 — PARTIAL.**

The pinned main command, audit migration and replacement compatibility test are **FOUNDATION**.

However, `P:248` requires no accepted **SELF** submission without a Shopify return.

Main's actual census covers **every accepted submission lacking complete return identity**, including cases the command refuses to cancel. `M lib/operator/strayCancellation.ts:165–173`.

The command's own cutover requirement is zero unresolved rows or a named disposition for every remaining row. `M scripts/cancel-stray-submission.ts:49–51`.

Its production runbook also requires drain evidence, barrier evidence, audit verification and relisting. `M scripts/cancel-stray-submission.ts:23–45`.

### Decision

- **A — FOUNDATION, recommended.** Require the complete main census, record every disposition, verify audit rows and rerun both duplicate checks required by `0017:24–33,93–95,209–211`.
- **B — FOUNDATION, stricter.** Require zero unresolved census rows across every lane before cutover. Any case that cannot safely be cancelled blocks migration.

B may require additional historical investigation. Restricting the postcondition to SELF is **PATCH**.

---

## D11 — P0 for ownership, P1 for presentation. Submission locale does not identify every email owner

**R2-10 — PARTIAL.**

The policy is correct for submission-owned communications. It does not model every existing communication.

### Verified persistence

`H db/schema.ts:59,313–350` has an order locale and no submission locale. Neither the portal submission insert nor the legacy insert writes one.

- `H lib/server/submissionScope.ts:157–170`.
- `H lib/settlement/legacyTerms.ts:179–188`.

There is no proposed DDL, migration number, historical assignment policy or required nullability in Rev 2.

A nullable column can be additive. That alone cannot satisfy the promise that every email has an authoritative language.

### Verified delivery paths

| Path | Current language source | Required ownership |
|---|---|---|
| Nine shipment notification templates | `notify.ts:128–148,185–187` | Submission |
| Tracking and incident notifications | `parcelNotify.ts:62–75,168` | Registration |
| Collection-booked notification | `parcelNotify.ts:71–75,188–207` | Registration/request |
| Operator label resend | `shipping.ts:291–310` | Registration |
| Original Stripe checkout | `payments.ts:110–124` | Submission |
| Method-change Stripe checkout | `methodChange/payment.ts:71,89–97` | Submission/change |

The registration-owned notification is intentionally unique per registration and command key. `H lib/lifecycle/providers/parcelNotify.ts:4–5`.

A registration can have multiple submissions. `H drizzle/0018_parcel_registrations.sql:121–142`. The legacy importer can also create parcels containing lines without a submission owner. `H lib/parcels/legacyParcel.ts:287–306`.

**Inferred consequence:** a registration with Spanish and English submissions has no unique submission language. Choosing the first, latest or most common language violates the identity rule.

`orders.locale` is also insufficient as an alleged lookup default. Main's request negotiation reads cookies and headers, without reading the order. `M lib/i18n/server.ts:20–43`.

### Decision

- **A — FOUNDATION, recommended.** Persist `EmailLocale` atomically with each new agreement. Give registration-owned communications an explicit immutable language decision, established by the registration owner or historical census. Preserve frozen notification requests and Stripe parameters. Define historical and unresolved-language handling.
- **B — FOUNDATION, product change.** Make every customer notification submission-owned, including shared parcel updates and resends. Redesign effect identity and explicitly accept potentially multiple messages concerning the same physical parcel.

A preserves current notification cardinality. B simplifies language ownership but changes customer communication behavior.

The migration and its tests must extend beyond the current `0029` endpoint if a new migration is added.

---

## D12 — P1. Replay policy is settled, but original request persistence is missing

**R2-10 — PARTIAL.**

`P:242–243` correctly decides immutable replay and discarded-proposal access.

### Verified

The command currently stores the resolved method and tender. It does not store the original customer claim independently.

- `H lib/server/handlers/customer/submitReturn.ts:150–160` recomputes routing.
- `H lib/server/submissionScope.ts:157–170,276–292` persists and returns resolved agreement fields.
- `H lib/server/checkoutSettlement.ts:274–288` passes the resolved method into the proposal.
- `M db/repository.ts:30–35` admits any submission for continuing portal access.
- `H lib/submissionStates.ts:69` explicitly defines discarded proposals.

### Decision

- **A — FOUNDATION, recommended.** Store the canonical original command payload alongside the command ID in the same guarded proposal insert. Compare directly on ordinary replay and concurrent-insert replay. Resolve language and commercial terms once. Apply the state matrix to lookup.
- **B — FOUNDATION, changed API semantics.** Define command ID as retrieval-only after acceptance, with no payload equivalence check. A different customer choice must use a new command ID.

B removes the existing `command-reused` protection for differing payloads. Recomputing the lane using current facts remains **PATCH**.

---

# 5. Mechanisms genuinely closed

### R2-4 — Protected roster

**CLOSED — FOUNDATION.**

`P:194–200` now independently obtains the roster, checks complete identities, requires manual resolution and refunded lines, and invokes actual preparation.

This matches:

- `M lib/server/protectedSubmissionsRead.ts:18–48`.
- `M lib/server/protectedSubmissions.ts:68–88,138–159`.
- `H lib/settlement/admission.ts:149–165`.

The explicit failure on an earlier refusal is particularly important. Keep it.

The interaction with newly opened cutover holds belongs to D4.

### R2-12 — Compilation and round-1 tests

**CLOSED — FOUNDATION at plan level.**

`P:252–255` incorporates the entire round-1 test table, including the migration test, real integration fixtures, redaction, partial failure reporting and post-commit capacity.

I checked the relevant breakpoints, including:

- `H tests/support/fakeProviders.ts:81–142,198–207,276–283`.
- `M db/queries.ts:304–312`.
- `H tests/amphoraPagination.test.ts:18–21`.
- `H tests/amphoraStockBudget.test.ts:44,51`.
- `H tests/frozenColumnsGuard.test.ts:199–202`.
- `M tests/stockFailureRedaction.test.ts:157–165`.
- `M tests/strayCancelMigration.test.ts:39–43,119–133`.

The coherent merge requirement must take precedence over the subsequent one-commit-per-item ordering. For example, tests importing deleted reconciliation modules must move with their deletion. `H tsconfig.json:31–40` includes test TypeScript files.

### R2-13 — Deployment verification

**CLOSED — FOUNDATION as a requirement.**

The intended eight-cron combination is consistent with both trees.

| Cron | Required schedule |
|---|---|
| amphora-sync | `*/15 * * * *` |
| ops-alerts | `*/15 * * * *` |
| receipt-shortfalls | `*/15 * * * *` |
| settlement-recovery | `*/15 * * * *` |
| lifecycle-recovery | `*/15 * * * *` |
| auto-approve | `0 1,7,13,19 * * *` |
| tracking-sync | `0 8 * * *` |
| tracking-verify | `0 */2 * * *` |

`M vercel.json:2–27`, `H vercel.json:2–34`.

The lockfile comparison also confirms main added the five packages identified in M12. F4's lock is version 2 and contains Workflow `5.8.1` and `@workflow/vitest` `5.0.16`. `H package-lock.json:4,41,53`.

Actual merged dependency resolution, production configuration, deployed schedules, quota and the reported cap of 25 remain unverified. These are execution gates.

### M6, M9, M12, S-A and S-C

Their previously accepted direction stands.

- **M6 — FOUNDATION.** Include missing items, finished empty items and explicitly counted zero as distinct tests. `H lib/parcels/receipt.ts:148–160`.
- **M9 — FOUNDATION.** Preserve six-language dates and shared SELF copy. `H app/success/page.tsx:82–125`.
- **M12 — FOUNDATION.** Preserve F4 dependency versions and verify both lockfile sections.
- **S-A — FOUNDATION**, subject to D3.
- **S-C — FOUNDATION.** Existing agreements retain change-method eligibility after expiry.

**S-B remains an explicit product approval.** A is to approve reviewed DE/IT/NL/FR rendered copy before release. B is to defer release pending approved translations. English placeholders are PATCH.

---

## 6. Additional acceptance tests introduced by this round

These are additional to the complete R1 P1-7 table already accepted in R2-12.

| Decision | Required proof |
|---|---|
| D1 | Actual migration sequence with legacy paid submissions, new legacy exchange baskets, residual approvals, historical notifications and tracking collisions |
| D2 | Lost commit acknowledgement with existing operations, concurrent admission and competing hold creation |
| D3 | Non-interactive guarded commit, changed membership, changed receipt capacity and dry execution without write capabilities |
| D4 | Every cron's executable population, including an approval with no operation and a refund unaffected by a settlement hold |
| D5 | Approved collection apply creates durable work without unauthorized dispatch or rehearsal contact |
| D6 | Duplicate correlation, stored ID A versus observed ID B, adoption, conflicting attachment, accepted creation without ID and release confirmation |
| D7 | Caller identity, nullable listing fields, mismatched resource cursor, ambiguous pickup target |
| D8 | Route-wide deadline exhaustion before Shopify, mid-pagination and before final reporting |
| D9 | Complete versus missing evidence, execution blocked by unreleased stock, stable correlation after serialization |
| D10 | Non-SELF incomplete historical identity and audit preservation through the actual final migration |
| D11 | Two languages on one order, one shared parcel, historical parcel without a submission, delayed notification, label resend and both Stripe texts |
| D12 | Replay after changed routing, fee, language and window, including concurrent command insertion |

## 7. Official primitives

The recommended A decisions reuse the existing foundations.

- **Vercel Workflow** `start`, `getRun`, `resumeHook`, durable steps and `@workflow/vitest`. `H lib/lifecycle/run.ts:13–18,36–50,79,112,154,176`. Official skill `SKILL.md:65,199–227,283–332`.
- **PostgreSQL and Neon** non-interactive transactions, unique constraints, foreign keys and guarded writes. `H db/drizzle.ts:59–92`, `H lib/settlement/ledger.ts:410–500`.
- **Next.js** request language through `cookies()` and `headers()`, and main's explicit email-language mapping. `M lib/i18n/server.ts:40–43`, `index.ts:61–68`.
- **Axios, AbortSignal and Zod** for validated, bounded provider reads. `M lib/server/amphoraListing.ts:146–183,347–425`.

Deep Agents, LangGraph, LangChain and LangSmith provide no necessary additional primitive for these ownership, migration and settlement problems. F4 already has a durable execution runtime and a transactional business ledger.

---

# 8. Final recommendation

**Select A for D1–D12.** Those choices retain F4's principal architecture and resolve the remaining weaknesses at their source. D1 and D4 are larger than the original merge scope. They are necessary for this cutover.

The statement at `P:264` that only S-B remains open is incorrect.

The most important corrections are:

1. Establish the complete migration dependency graph, including `0029`.
2. Give each admission an independently recoverable identity.
3. Define execution authority for every writer before activation.
4. Make provider binding immutable and consistent throughout its lifecycle.
5. Establish explicit language ownership for shared physical parcels.

**Final verdict: NOT READY.**

---

## Files opened:

The inventory below groups direct reads, Git reads, diffs and targeted source searches. `M` identifies main-only material. Brace notation groups files under the same directory.

**Skills and plans**

- `/Users/santiagogerickeparga/.agents/skills/workflow/SKILL.md`
- `docs/superpowers/plans/2026-12-16-f4-merge-main.md`
- `docs/superpowers/plans/2026-12-16-f4-merge-main/{codex_plan_r1.md,g58-60.md}`
- `M docs/superpowers/plans/2026-12-14-amphora-complete-listing.md`

**Configuration, application and database**

- `package.json`, `package-lock.json`, `vercel.json`, `tsconfig.json`, `tsconfig.scripts.json`
- `app/success/page.tsx`
- `app/api/cron/{amphora-sync,auto-approve,lifecycle-recovery,ops-alerts,receipt-shortfalls,settlement-recovery,tracking-sync,tracking-verify}/route.ts`
- `db/{drizzle,queries,schema,submissions}.ts`
- `M db/repository.ts`

**Migrations**

- `drizzle/0006_return_submissions.sql`
- `M drizzle/0016a_submission_cancel_audit.sql`
- `drizzle/0017_return_lifecycle.sql`
- `drizzle/0018_parcel_registrations.sql`
- `drizzle/0019_parcel_registrations_validate.sql`
- `drizzle/0020_customer_paths_and_observation.sql`
- `drizzle/0021_track17_auto_check.sql`
- `drizzle/0022_self_woken_attempt.sql`
- `drizzle/0023_submission_payments.sql`
- `drizzle/0024_payment_refunds.sql`
- `drizzle/0025_method_changes.sql`
- `drizzle/0026_cancel_commands_and_collection.sql`
- `drizzle/0027_collection_requests.sql`
- `drizzle/0028_gateway_key_fences.sql`
- `drizzle/0029_amphora_stock_holds.sql`

**Domain and provider code**

- `lib/{autoApproveGate,budget,submissionProposal,submissionStates,track17Check}.ts`
- `lib/i18n/{index,es}.ts`, `M lib/i18n/server.ts`
- `lib/collection/cutover.ts`
- `lib/lifecycle/{effects,recovery,run}.ts`
- `lib/lifecycle/providers/{amphoraApprove,amphoraCreate,amphoraPickup,amphoraReserve,amphoraReserveRelease,common,correosLabel,notify,parcelNotify,shopifyReturn}.ts`
- `lib/methodChange/{payment,request}.ts`
- `M lib/operator/strayCancellation.ts`
- `lib/parcels/{cutover,legacyParcel,locks,ops,providers,receipt,refresh}.ts`
- `lib/payments/refundLedger.ts`
- `lib/server/{amphora,backfillAmphoraReturnIds,checkoutSettlement,payments,receiptShortfallSweep,returnSubmission,selfReturnEmails,serviceEnv,shipping,submissionScope}.ts`
- `M lib/server/{amphoraListing,autoApproveConfig,protectedSubmissions,protectedSubmissionsRead,replacementOrder}.ts`
- `lib/server/handlers/{customer/submitReturn,setLocale}.ts`
- `M lib/server/handlers/lookup.ts`
- `lib/settlement/{admission,autoApprove,holdResolution,ledger,legacy,legacyTerms,plan,recovery,run,settle,stockGate}.ts`
- `M lib/stockCoverage.ts`
- `lib/stockHolds/{backfill,observe,release,resolve,start}.ts`

**Scripts and tests**

- `scripts/{amphora-request-pickup,collection,cutover-registrations,reconcile-legacy,registration-ops}.ts`
- `M scripts/cancel-stray-submission.ts`
- `tests/{amphoraPagination,amphoraStockBudget,frozenColumnsGuard,lifecycleIntent.integration}.test.ts`
- `M tests/{amphoraScripts,receiptShortfallsRoute,stockFailureRedaction,strayCancelMigration}.test.ts`
- `tests/support/{fakeProviders,settlementDb}.ts`

Read-only review completed. No edits, commits, installations, network requests, database commands or test execution.
tokens used
181,269
# VERDICT NOT READY

Rev 2 resolves several important design problems, including the protected roster, the admission retry, and the distinction between observation and persistence. **It still has three fundamental cutover blockers** involving migration dependencies, admission identity and execution authority.

I also found additional issues in provider reconciliation and email ownership that the revised plan does not account for.

I would approve the direction of the merge. I would **not approve this plan as the implementation and activation contract**.

## 1. Evidence and scope

| Reference | Verified |
|---|---|
| `H` | `feat/f4-cutover` at `ae4de80` |
| F4 application code | `391379f`. Subsequent changes are documentation only. |
| `M` | `origin/main` at `0e671df` |
| `P` | `docs/superpowers/plans/2026-12-16-f4-merge-main.md` |
| `R1` | `docs/superpowers/plans/2026-12-16-f4-merge-main/codex_plan_r1.md` |

I read the complete plan, including Rev 2, the complete round-1 review and the official Workflow skill. I inspected both code versions using local Git and filesystem reads.

`.claude/skills/`, `node_modules/workflow/docs/` and `node_modules/next/dist/docs/` are absent. I could inspect the official installed skill, but could not independently consult the missing bundled manuals under the offline restriction.

**CLOSED means closed at the design level.** Rev 2 has no corresponding implementation yet. No runtime results, production configuration or database population are assumed.

## 2. The 13 required changes

| # | Required change | Rev 2 | Status | Judgment |
|---|---|---|---|---|
| 1 | Migration dependency cycle | R2-1 | **PARTIAL** | FOUNDATION split, additional incompatible dependencies remain |
| 2 | Count committed admissions | R2-2 | **PARTIAL** | FOUNDATION accounting, PATCH uncertain-commit identity |
| 3 | Observation, admission and dry parity | R2-3, M2 | **PARTIAL** | FOUNDATION projection, incompatible transaction design and incomplete capability separation |
| 4 | Full protected roster | R2-4 | **CLOSED** | FOUNDATION |
| 5 | Activation barrier for every writer | R2-5 | **PARTIAL** | FOUNDATION pause, PATCH incomplete inventory and unsupported hold coverage |
| 6 | Unambiguous provider identity | R2-6 | **PARTIAL** | FOUNDATION cardinality, incomplete ownership enforcement |
| 7 | Shared paginated transport | R2-7 | **PARTIAL** | FOUNDATION structure, missing caller and boundary contracts |
| 8 | Typed failures throughout | R2-3, R2-8 | **PARTIAL** | FOUNDATION direction, remaining textual decisions need explicit removal |
| 9 | Failure visibility and runtime budgets | R2-7, R2-8 | **PARTIAL** | FOUNDATION reporting, runtime budget contradiction remains |
| 10 | Historical cleanup and collection | R2-5, R2-11 | **PARTIAL** | FOUNDATION gates, incomplete historical population and dispatch boundary |
| 11 | Replay and language ownership | R2-10 | **PARTIAL** | FOUNDATION policy, missing persistence and shared-parcel ownership |
| 12 | Merge sequencing and expanded M13 | R2-12 | **CLOSED** | FOUNDATION at plan level |
| 13 | Crons, dependencies and deployment checks | R2-13 | **CLOSED** | FOUNDATION as a verification requirement |

**3 CLOSED, 10 PARTIAL, 0 wholly unaddressed.**

## 3. Every round-1 P0/P1 finding

| Finding | Status | Rev 2 | Remaining issue |
|---|---|---|---|
| P0-1 Migration cycle | **PARTIAL** | R2-1 | `0018` registration writes depend on `0029` |
| P0-2 Admission cap | **PARTIAL** | R2-2 | Submission ID cannot identify a particular commit |
| P0-3 Dry observation parity | **PARTIAL** | R2-3 | Transaction feasibility, projected authorization and capabilities |
| P0-4 Protected roster | **CLOSED** | R2-4 | FOUNDATION |
| P0-5 Recovery activation | **PARTIAL** | R2-5 | Additional admission and dispatch authorities |
| P0-6 Provider identity | **PARTIAL** | R2-6 | Adoption, contradictory IDs, release and effect outcomes |
| P1-1 Registration failure visibility | **PARTIAL** | R2-8 | Sweep and sync covered, auto-approve aggregation unspecified |
| P1-2 Deadline adapter | **PARTIAL** | R2-7 | Listing deadline corrected, route budgets unresolved |
| P1-3 Retry and reason parsing | **PARTIAL** | R2-3 | Retry closed, upstream and downstream string contracts remain |
| P1-4 Lost reporting capabilities | **PARTIAL** | R2-8, R2-9 | Evidence completeness, execution eligibility and correlation |
| P1-5 Collection cutover | **PARTIAL** | R2-5 | Approved apply starts an executor inside the pause |
| P1-6 Compilation sequencing | **CLOSED** | R2-12 | FOUNDATION |
| P1-7 Missing tests | **CLOSED** | R2-12 | FOUNDATION for the original table. New findings require additional cases. |

---

# 4. Remaining decisions for Santi

## D1 — P0. The migration split still cannot execute as specified

**R2-1 — PARTIAL.**

`P:166–172` correctly moves the payment postconditions. The dependency analysis stops too early.

### Verified

| Boundary | Actual dependency |
|---|---|
| `0018` | Creates registrations, links, residual census and the restricted evidence table. `H drizzle/0018_parcel_registrations.sql:80–145,386–424` |
| `0019` | Explicitly requires successful registration postconditions a–i. `H drizzle/0019_parcel_registrations_validate.sql:1–6` |
| `0020` | Adds payment ownership, notification binding, registration-owned effects and Stripe evidence support. `H drizzle/0020_customer_paths_and_observation.sql:18–34,119–120,204–226` |
| `0021` | Requires collision-free canonical tracking identities. `H drizzle/0021_track17_auto_check.sql:12–34` |
| `0022` | Adds SELF wake ownership. `H drizzle/0022_self_woken_attempt.sql:18–19` |
| `0023` | Establishes original-payment relations and backfills them. `H drizzle/0023_submission_payments.sql:24–62` |
| `0024` | Creates refund obligations. `H drizzle/0024_payment_refunds.sql:28–62` |
| `0029` | Creates stock holds and adds the effect's stock-hold reference. `H drizzle/0029_amphora_stock_holds.sql:43,106` |

The proposed payment step is valid after `0023`. Waiting through `0024` is also valid.

**The registration step has three additional dependencies.**

1. `cutover.ts:136–144,150–158,775` reads and stores `stripe_payment`. The `0018` constraint rejects that subject kind until `0020:214–216`.
2. `parcels/ops.ts:321–334` combines registration, payment and notification binding. Notification binding writes columns and registration-owned effects introduced by `0020`. See `cutover.ts:446–465`.
3. `cutover.ts:256` invokes `recordLegacyParcel`. `legacyParcel.ts:233–249,314–323` constructs and executes `holdStartStatement`, which references `amphora_stock_holds` and `stock_hold_id` at `stockHolds/start.ts:45–72`. Neither exists before `0029`.

The residual census has the same problem when an approval is required. Postcondition i requires an approval or disposition. The approval writer calls `holdStartStatement` at `settlement/legacy.ts:222`, and the CLI calls admission at `scripts/reconcile-legacy.ts:526`.

**Inferred consequence:** a representative cutover containing a new admissible legacy basket can fail before `0019`, even after payment checks are extracted.

### Decision

- **A — FOUNDATION, recommended.** Define a complete dependency graph for historical registration, residual decisions, payment evidence, notification binding and stock initialization. Separate historical import from live acceptance. Give historical stock initialization one explicit owner after its schema exists, with a completeness postcondition before activation.
- **B — FOUNDATION, larger migration change.** Reorder the unapplied schema and validation migrations so the complete final schema exists before historical domain writers execute. Re-establish every migration prerequisite and validate the final population under the barrier.

B reduces historical writer variants but requires substantially more migration review.

Catching missing relations, skipping stock statements conditionally or suppressing postconditions remains **PATCH**.

---

## D2 — P0. `submissionId` cannot resolve an uncertain admission commit

**R2-2 — PARTIAL.**

Counting before dispatch is correct. The remaining problem is `P:177`.

### Verified

- F4 permits multiple admissions of one submission. Candidate selection excludes covered lines individually. `H lib/settlement/ledger.ts:1477–1485`.
- The admission CAS increments `admission_seq`, including when the current holder is already settlement. `H ledger.ts:425–443`.
- Operation insertion uses `ON CONFLICT (scope_key) DO NOTHING`. `H ledger.ts:463–471`.
- A stock hold also increments `admission_seq`. `H ledger.ts:536–550`.
- Admission currently starts reservation-release executors before returning to its caller. `H lib/settlement/admission.ts:103–115`.

### Inferred consequence

Reading operations by submission ID after a lost commit acknowledgement cannot distinguish an earlier admission, this run's admission or a competing admission. Even a sequence increment alone cannot establish which action committed.

The proposed typed result is useful but insufficient for recovering the identity of a transaction whose result never arrived.

### Decision

- **A — FOUNDATION, recommended.** Persist a stable admission ID and run ID with the admitted membership and actual operation IDs in the guarded transaction. Count committed admissions from that authority. Start all dispatches afterward, including reservation releases.
- **B — FOUNDATION, lower availability.** Stop the run on an uncertain commit and require authoritative reconciliation before further admission. Preserve the known operation and admission evidence for that decision.

B sacrifices remaining throughput when the commit outcome is uncertain.

Continuing after finding arbitrary operations for the submission is **PATCH**.

Also make the cap a non-negative integer. Main's shared configuration accepts fractional numbers at `M lib/server/autoApproveConfig.ts:15–19,29–33`. A cap of `5.5` permits six admissions under the current comparison at `H autoApprove.ts:114`.

---

## D3 — P0. Armed preparation cannot run inside the proposed transaction

**R2-3 — PARTIAL.**

The shared observation and projection design is **FOUNDATION**. The literal transaction described at `P:183` is incompatible with the database adapter.

### Verified

`H db/drizzle.ts:59–81` explicitly exposes non-interactive Neon transactions. It cannot hold an interactive transaction across application round trips.

Preparation requires external calls, including:

- Shopify return evidence — `admission.ts:195–200`.
- Payment-root and paying-order reads — `admission.ts:233–251`.
- Stock coverage — `admission.ts:272–281`.

The existing ledger already implements a suitable guarded commit using lock statements, observation authority, receipt coverage, ownership and disposition checks. `H ledger.ts:357–372,410–442`.

Observation also creates investigations, supersedes effects and updates method changes. Projecting only the resulting physical fields is insufficient if those associated decisions affect eligibility. `H lib/parcels/refresh.ts:252–270,459–479`.

Manual execution currently receives write credentials. `H app/api/cron/auto-approve/route.ts:92–98`.

### Decision

- **A — FOUNDATION, recommended.** Fetch external evidence and prepare outside the transaction. Pass a typed decision with explicit versions and ownership predicates into the existing non-interactive guarded commit. Project the same eligibility-relevant changes for dry execution. Give manual dry only read capabilities, and unarmed execution read and operational-alert capabilities.
- **B — FOUNDATION, substantially larger.** Introduce a database-native persisted evidence model and perform deterministic preparation and commit together in SQL over that evidence.

B adds evidence persistence and database logic. A reuses F4's existing transaction model.

Both must retain M2's three modes and prove that manual dry cannot enqueue alerts, create investigations, start workflows or write stock holds, including exception paths.

---

## D4 — P0. The activation inventory misses actual writers

**R2-5 — PARTIAL. This is the largest operational blocker.**

### Verified cron audit

| Cron | Actual authority | Covered by R2-5? |
|---|---|---|
| `amphora-sync` | Accept/release stale proposals, reconcile method-change payments, refresh facts and start effects | **No** |
| `ops-alerts` | Dispatch queued communications | **No** |
| `receipt-shortfalls` | Refresh facts, start effects, open/resolve investigations and queue alerts | **No** |
| `settlement-recovery` | Admit approved lines, execute operations, cancel, refund and finalize | **Partial** |
| `lifecycle-recovery` | Start/wake runs, dispatch effects, observe/release holds and alert | **Partial** |
| `auto-approve` | Observe, admit, execute and report according to mode | **Partial** |
| `tracking-sync` | Record milestones, start effects and send operational alerts | **No** |
| `tracking-verify` | Register/check tracking, confirm attempts, dispatch approval and wake lifecycle | **No** |

Evidence:

- `H vercel.json:2–34`.
- `H app/api/cron/amphora-sync/route.ts:48–92`.
- `H app/api/cron/ops-alerts/route.ts:23`.
- `H lib/server/receiptShortfallSweep.ts:108–122,162–221`.
- `H lib/settlement/recovery.ts:66–118,160–187`.
- `H lib/lifecycle/recovery.ts:213–310`.
- `H lib/settlement/autoApprove.ts:79–93,213–245`.
- `H app/api/cron/tracking-sync/route.ts:76–126`.
- `H lib/track17Check.ts:280–339`.

### Three concrete omissions

**1. Recovery can create new admissions.**

`settlement/recovery.ts:71–76` calls `admit` for `approvalsAwaitingAdmission`. The query explicitly selects approvals that have no operation yet. `ledger.ts:1418–1430`.

An inventory of non-final operations cannot discover these.

**2. Operator holds are not universal execution fences.**

`P:206` proposes an existing operator hold for unexpected work.

Settlement holds cannot be opened over certain in-flight operations. `H lib/settlement/holdResolution.ts:191–215`.

The payment-refund claim is independently owned by payment ID and state. `H lib/payments/refundLedger.ts:297–303`.

Lifecycle execution likewise has its own claim and resolution authority. A settlement hold does not establish that these writers are stopped.

**3. The inventory precedes creation of new work.**

R2-5 inventories first, then applies collection decisions and backfills stock, then resumes. Both steps can create work absent from that inventory.

There is an additional conflict with R2-4. Creating an open operator hold during cutover adds an unresolved entry to the required operator roster, which `judgeRoster` explicitly fails. `M lib/server/protectedSubmissions.ts:74–78`.

### Decision

- **A — FOUNDATION, recommended.** Define an activation inventory for every actual executable population and its native authority. Include approvals awaiting admission, stale proposals, pending checkout links, workflow wakes, tracking attempts, queued communications, unresolved releases and work created by cutover itself. Repeat the complete inventory after the last authorized writer, before resume. Unexpected work without a valid native disposition blocks resume.
- **B — FOUNDATION, operationally more expensive.** Require every unexpected executable population to be fully resolved or drained before resume, without creating additional durable hold mechanisms.

B can extend the maintenance window considerably.

Treating `AUTO_APPROVE_ENABLED`, a deployment pause or a settlement hold as proof that every other executor is controlled is **PATCH**.

---

## D5 — P0. Collection apply starts execution inside the barrier

**R2-5 / P1-5 — PARTIAL.**

The census, human approval and application are now included. Their ordering still conflicts with the promised activation barrier.

### Verified

- `H scripts/collection.ts:122–125` passes `startEffectDispatch` directly into the apply operation.
- `H lib/collection/cutover.ts:236–242` starts the newly planned ask immediately.
- `H lib/lifecycle/run.ts:174–176` invokes the Workflow SDK's `start`.
- The official Workflow skill at `SKILL.md:199–227` establishes that `start()` creates a run independently of its completion.

The collection implementation also has explicit dispositions for existing sent, queued, in-flight and rejected notices. `H lib/collection/cutover.ts:97–111`.

**Inferred risk:** the apply operation can authorize execution before the final inventory. The Neon rehearsal's promise of no customer contact is also unsupported by database isolation alone.

### Decision

- **A — FOUNDATION, recommended.** Separate durable collection planning from executor activation. Apply approved decisions, verify the request, notice and ask identities, inventory them, and grant execution authority at activation through F4's existing recovery machinery.
- **B — FOUNDATION, earlier activation.** Explicitly make approved collection application the first live activation step. Complete every prerequisite inventory and obtain authorization before it. Isolate rehearsal provider and Workflow execution independently of the database.

B moves the point of external exposure earlier.

A failed `start()` followed by eventual recovery is not a barrier mechanism.

---

## D6 — P0. Four-way reconciliation does not cover the entire provider ownership lifecycle

**R2-6 — PARTIAL.**

The proposed `none | one | ambiguous | incomplete` result is **FOUNDATION** for correlation reads.

### Verified provider audit

| Path | Existing behavior | Assessment |
|---|---|---|
| Return create reconciliation | First matching `external_id` | Explicitly fixed by R2-6 |
| Return adoption | Reads the supplied provider ID and checks external ID | Requires explicit adoption authority |
| Return approval | Reads by frozen ID and separately verifies approval state | Preserve both checks |
| Reservation reconciliation | First matching reservation reference | Explicitly fixed by R2-6 |
| Reservation adoption | Selects supplied ID among matching names | Ambiguity policy unspecified |
| Reservation observation | Rejects multiple records, but can combine a different ID's status with an existing ID | **Unresolved** |
| Reservation release | Cancels stored ID, verifies `CANCELLED` afterward | Ownership precondition needs definition |
| Pickup | Rejects multiple open tickets and verifies created ticket identity | FOUNDATION |
| Operator stock-hold attachment | Persists supplied provider ID with operator evidence | Requires explicit relationship to automatic identity rules |

Evidence:

- `H lib/lifecycle/providers/amphoraCreate.ts:134–147`.
- `H amphoraApprove.ts:52–59,321–325`.
- `H amphoraReserve.ts:85–116`.
- `H amphoraReserveRelease.ts:41–46,55–76,102–116`.
- `H amphoraPickup.ts:146–163,189–200`.
- `H lib/stockHolds/observe.ts:205–217,257–288`.
- `H lib/stockHolds/resolve.ts:43–57,69–105`.

### New critical counterexample

Suppose a hold already stores provider ID `A`. A later complete listing returns exactly one matching reference, with provider ID `B` and status `EXCEPTION`.

`observe.ts:257–258` preserves `A` using `COALESCE` but applies the newly observed status. Lines `283–288` can consequently request a release from that status.

The result can associate B's evidence with A's cancellation.

This satisfies a naive `one(providerId)` check. It violates stable ownership.

Additionally, `drizzle/0029_amphora_stock_holds.sql:55–57,84–96` makes the generated reservation reference unique but does not establish unique ownership of the provider order ID.

The shared effect protocol currently only exposes `confirmed | absent`. `H lib/lifecycle/effects.ts:226,1126–1137,1229–1249`. R2-6 must specify how the new results survive that boundary.

A reservation's successful `201 {}` also legitimately leaves its ID unknown. `amphoraReserve.ts:91–92`. Creation acknowledgement and proved provider ownership are different facts.

### Decision

- **A — FOUNDATION, recommended.** Enforce a single provider identity invariant through reconciliation, adoption, observation and release. Once bound, every observation must agree with that ID. Persist contradictory evidence as a conflict. Enforce exclusive ownership where the provider contract requires it. Preserve effect-specific evidence such as approval state and `CANCELLED`.
- **B — FOUNDATION, more manual work.** Require an audited operator ownership decision whenever automatic reconciliation cannot establish a unique, consistent binding. No automatic release proceeds while that decision is outstanding.

Neither option may choose the first matching reference or silently preserve a conflicting ID.

---

## D7 — P1. The shared reader needs a complete caller contract

**R2-7 — PARTIAL.**

The transport extraction and per-resource schema are correct.

### Verified

- Main already has explicit `ListingCaller` and caller-bearing failure metadata. `M lib/server/amphoraListing.ts:36–43,188,214`.
- Its cursor validation is specific to `/returns`. `M amphoraListing.ts:275–295`.
- Its listing item permits nullable `product_id`. `M amphoraListing.ts:146–151`.
- F4's existing return type permits an omitted string, not an explicit null. `H lib/server/amphora.ts:125–133`.
- Method-change currently supplies a fixed callback timeout. `H lib/methodChange/request.ts:288`.
- Receipt and parcel-provider callers perform their own batching. `H lib/parcels/receipt.ts:435–442`, `providers.ts:74–77`.

R2-7 does not explicitly extend the caller union to F4's new consumers or specify the relationship between read schemas and write responses.

**Additional retained PATCH:** the main pickup script remains read-only, but still selects a return by order name and a ticket by first position. `M scripts/amphora-request-pickup.ts:218–226,256–271`. Its generated operator instructions can therefore target the wrong record, even though the script itself cannot send.

### Decision

- **A — FOUNDATION, recommended.** Require a typed caller, resource, filter, deadline and validated read model at every adapter. Keep write-response types separate. Require stable return and ticket IDs for the retained pickup report.
- **B — FOUNDATION, narrower operator tooling.** Remove the obsolete pickup report and use the F4 collection census and provider-identity machinery exclusively. Keep the same typed reader requirements for remaining consumers.

A preserves the operator tool. B removes another duplicate identity path.

---

## D8 — P1. Runtime budgets and failure visibility are still inconsistent

**R2-7 / R2-8 — PARTIAL.**

### Verified

| Component | Current budget |
|---|---|
| Receipt-shortfalls route | 60 seconds — `H app/api/cron/receipt-shortfalls/route.ts:15` |
| Receipt refresh alone | 120 seconds — `H lib/server/receiptShortfallSweep.ts:78,96` |
| Subsequent Shopify status read | No shared budget passed — `H receiptShortfallSweep.ts:113–115` |
| Per-request timeout | Maximum 10 seconds — `H lib/budget.ts:14,35–40` |
| Amphora sync | Separate phase budgets — `H app/api/cron/amphora-sync/route.ts:48–75` |

R2-7 fixes the distinction between a request timeout and listing deadline. It does not correct the impossible receipt-sweep allocation.

R2-8 explicitly covers sync and receipt sweeps. Auto-approve still needs an aggregate health contract. Its present total-failure condition uses `every`, and candidate exceptions currently send operational alerts individually. `H lib/settlement/autoApprove.ts:79–83,124–146`.

### Decision

- **A — FOUNDATION, recommended.** Give each route one end-to-end budget, propagated through all external reads, with bounded remaining work for durable writes and reporting. Report partial, total, budget-exhausted and unattempted evidence separately across all three consumers.
- **B — FOUNDATION, larger change.** Move work that cannot fit a route's execution envelope into separately owned durable Workflow runs, with persisted progress and completion reporting.

B increases runtime and operational complexity. Simply raising the route duration without controlling its work remains **PATCH**.

---

## D9 — P1. Typed failures and the pre-arm report need a stronger shared contract

**R2-3 / R2-8 / R2-9 — PARTIAL.**

### Verified

The proposed removal of the admission retry is **CLOSED — FOUNDATION**. `P:191` explicitly replaces `admission.ts:147–148,287–288,302–310` with contention.

The reason-string problem extends beyond the function named in R2-3.

| Producer or consumer | Evidence |
|---|---|
| Admission plan produces textual held values | `H lib/settlement/plan.ts:63–65,145–161` |
| Admission encodes receipt and stock decisions | `H admission.ts:218–222,279–287` |
| Settlement serializes held values | `H settle.ts:88–93` |
| Auto-approve parses returned line statuses | `H autoApprove.ts:225–234` |
| Gate parses domain reasons | `H lib/autoApproveGate.ts:241–260` |
| Stock reporting consumes old reasons | `H settlement/run.ts:167–171`, `stockGate.ts:90` |

R2-8 correctly retains `M lib/server/replacementOrder.ts:107–118` and the structured stock contract at `M lib/stockCoverage.ts:25–44`.

R2-9 does not explicitly restore three reporting requirements:

1. Source-specific completeness, with stable evidence-call identities.
2. Actual execution eligibility under F4's claim predicates, separate from dependency readiness.
3. Correlation between preparation, committed admission and operations.

Main's requirements appear at `M docs/superpowers/plans/2026-12-14-amphora-complete-listing.md:133–171`. F4's claim adds stock-release predicates at `H ledger.ts:881–898`.

### Decision

- **A — FOUNDATION, recommended.** Use typed evidence, hold, admission and execution results from their producers through the CLI and cron reports. Reuse the ledger's authorization predicates and record stable evidence and admission IDs. Render strings only at presentation boundaries.
- **B — FOUNDATION, less forecasting.** Restrict the report to proved evidence and authoritative ledger state. Explicitly mark unsupported forecasts and incomplete evidence, and block activation whenever required proof is missing.

B reduces the report's usefulness but avoids inventing execution conclusions.

Deleting the old report and replacing it with candidate counts and descriptive strings is **PATCH**.

---

## D10 — P1. Historical cleanup covers a narrower population than main

**R2-11 — PARTIAL.**

The pinned main command, audit migration and replacement compatibility test are **FOUNDATION**.

However, `P:248` requires no accepted **SELF** submission without a Shopify return.

Main's actual census covers **every accepted submission lacking complete return identity**, including cases the command refuses to cancel. `M lib/operator/strayCancellation.ts:165–173`.

The command's own cutover requirement is zero unresolved rows or a named disposition for every remaining row. `M scripts/cancel-stray-submission.ts:49–51`.

Its production runbook also requires drain evidence, barrier evidence, audit verification and relisting. `M scripts/cancel-stray-submission.ts:23–45`.

### Decision

- **A — FOUNDATION, recommended.** Require the complete main census, record every disposition, verify audit rows and rerun both duplicate checks required by `0017:24–33,93–95,209–211`.
- **B — FOUNDATION, stricter.** Require zero unresolved census rows across every lane before cutover. Any case that cannot safely be cancelled blocks migration.

B may require additional historical investigation. Restricting the postcondition to SELF is **PATCH**.

---

## D11 — P0 for ownership, P1 for presentation. Submission locale does not identify every email owner

**R2-10 — PARTIAL.**

The policy is correct for submission-owned communications. It does not model every existing communication.

### Verified persistence

`H db/schema.ts:59,313–350` has an order locale and no submission locale. Neither the portal submission insert nor the legacy insert writes one.

- `H lib/server/submissionScope.ts:157–170`.
- `H lib/settlement/legacyTerms.ts:179–188`.

There is no proposed DDL, migration number, historical assignment policy or required nullability in Rev 2.

A nullable column can be additive. That alone cannot satisfy the promise that every email has an authoritative language.

### Verified delivery paths

| Path | Current language source | Required ownership |
|---|---|---|
| Nine shipment notification templates | `notify.ts:128–148,185–187` | Submission |
| Tracking and incident notifications | `parcelNotify.ts:62–75,168` | Registration |
| Collection-booked notification | `parcelNotify.ts:71–75,188–207` | Registration/request |
| Operator label resend | `shipping.ts:291–310` | Registration |
| Original Stripe checkout | `payments.ts:110–124` | Submission |
| Method-change Stripe checkout | `methodChange/payment.ts:71,89–97` | Submission/change |

The registration-owned notification is intentionally unique per registration and command key. `H lib/lifecycle/providers/parcelNotify.ts:4–5`.

A registration can have multiple submissions. `H drizzle/0018_parcel_registrations.sql:121–142`. The legacy importer can also create parcels containing lines without a submission owner. `H lib/parcels/legacyParcel.ts:287–306`.

**Inferred consequence:** a registration with Spanish and English submissions has no unique submission language. Choosing the first, latest or most common language violates the identity rule.

`orders.locale` is also insufficient as an alleged lookup default. Main's request negotiation reads cookies and headers, without reading the order. `M lib/i18n/server.ts:20–43`.

### Decision

- **A — FOUNDATION, recommended.** Persist `EmailLocale` atomically with each new agreement. Give registration-owned communications an explicit immutable language decision, established by the registration owner or historical census. Preserve frozen notification requests and Stripe parameters. Define historical and unresolved-language handling.
- **B — FOUNDATION, product change.** Make every customer notification submission-owned, including shared parcel updates and resends. Redesign effect identity and explicitly accept potentially multiple messages concerning the same physical parcel.

A preserves current notification cardinality. B simplifies language ownership but changes customer communication behavior.

The migration and its tests must extend beyond the current `0029` endpoint if a new migration is added.

---

## D12 — P1. Replay policy is settled, but original request persistence is missing

**R2-10 — PARTIAL.**

`P:242–243` correctly decides immutable replay and discarded-proposal access.

### Verified

The command currently stores the resolved method and tender. It does not store the original customer claim independently.

- `H lib/server/handlers/customer/submitReturn.ts:150–160` recomputes routing.
- `H lib/server/submissionScope.ts:157–170,276–292` persists and returns resolved agreement fields.
- `H lib/server/checkoutSettlement.ts:274–288` passes the resolved method into the proposal.
- `M db/repository.ts:30–35` admits any submission for continuing portal access.
- `H lib/submissionStates.ts:69` explicitly defines discarded proposals.

### Decision

- **A — FOUNDATION, recommended.** Store the canonical original command payload alongside the command ID in the same guarded proposal insert. Compare directly on ordinary replay and concurrent-insert replay. Resolve language and commercial terms once. Apply the state matrix to lookup.
- **B — FOUNDATION, changed API semantics.** Define command ID as retrieval-only after acceptance, with no payload equivalence check. A different customer choice must use a new command ID.

B removes the existing `command-reused` protection for differing payloads. Recomputing the lane using current facts remains **PATCH**.

---

# 5. Mechanisms genuinely closed

### R2-4 — Protected roster

**CLOSED — FOUNDATION.**

`P:194–200` now independently obtains the roster, checks complete identities, requires manual resolution and refunded lines, and invokes actual preparation.

This matches:

- `M lib/server/protectedSubmissionsRead.ts:18–48`.
- `M lib/server/protectedSubmissions.ts:68–88,138–159`.
- `H lib/settlement/admission.ts:149–165`.

The explicit failure on an earlier refusal is particularly important. Keep it.

The interaction with newly opened cutover holds belongs to D4.

### R2-12 — Compilation and round-1 tests

**CLOSED — FOUNDATION at plan level.**

`P:252–255` incorporates the entire round-1 test table, including the migration test, real integration fixtures, redaction, partial failure reporting and post-commit capacity.

I checked the relevant breakpoints, including:

- `H tests/support/fakeProviders.ts:81–142,198–207,276–283`.
- `M db/queries.ts:304–312`.
- `H tests/amphoraPagination.test.ts:18–21`.
- `H tests/amphoraStockBudget.test.ts:44,51`.
- `H tests/frozenColumnsGuard.test.ts:199–202`.
- `M tests/stockFailureRedaction.test.ts:157–165`.
- `M tests/strayCancelMigration.test.ts:39–43,119–133`.

The coherent merge requirement must take precedence over the subsequent one-commit-per-item ordering. For example, tests importing deleted reconciliation modules must move with their deletion. `H tsconfig.json:31–40` includes test TypeScript files.

### R2-13 — Deployment verification

**CLOSED — FOUNDATION as a requirement.**

The intended eight-cron combination is consistent with both trees.

| Cron | Required schedule |
|---|---|
| amphora-sync | `*/15 * * * *` |
| ops-alerts | `*/15 * * * *` |
| receipt-shortfalls | `*/15 * * * *` |
| settlement-recovery | `*/15 * * * *` |
| lifecycle-recovery | `*/15 * * * *` |
| auto-approve | `0 1,7,13,19 * * *` |
| tracking-sync | `0 8 * * *` |
| tracking-verify | `0 */2 * * *` |

`M vercel.json:2–27`, `H vercel.json:2–34`.

The lockfile comparison also confirms main added the five packages identified in M12. F4's lock is version 2 and contains Workflow `5.8.1` and `@workflow/vitest` `5.0.16`. `H package-lock.json:4,41,53`.

Actual merged dependency resolution, production configuration, deployed schedules, quota and the reported cap of 25 remain unverified. These are execution gates.

### M6, M9, M12, S-A and S-C

Their previously accepted direction stands.

- **M6 — FOUNDATION.** Include missing items, finished empty items and explicitly counted zero as distinct tests. `H lib/parcels/receipt.ts:148–160`.
- **M9 — FOUNDATION.** Preserve six-language dates and shared SELF copy. `H app/success/page.tsx:82–125`.
- **M12 — FOUNDATION.** Preserve F4 dependency versions and verify both lockfile sections.
- **S-A — FOUNDATION**, subject to D3.
- **S-C — FOUNDATION.** Existing agreements retain change-method eligibility after expiry.

**S-B remains an explicit product approval.** A is to approve reviewed DE/IT/NL/FR rendered copy before release. B is to defer release pending approved translations. English placeholders are PATCH.

---

## 6. Additional acceptance tests introduced by this round

These are additional to the complete R1 P1-7 table already accepted in R2-12.

| Decision | Required proof |
|---|---|
| D1 | Actual migration sequence with legacy paid submissions, new legacy exchange baskets, residual approvals, historical notifications and tracking collisions |
| D2 | Lost commit acknowledgement with existing operations, concurrent admission and competing hold creation |
| D3 | Non-interactive guarded commit, changed membership, changed receipt capacity and dry execution without write capabilities |
| D4 | Every cron's executable population, including an approval with no operation and a refund unaffected by a settlement hold |
| D5 | Approved collection apply creates durable work without unauthorized dispatch or rehearsal contact |
| D6 | Duplicate correlation, stored ID A versus observed ID B, adoption, conflicting attachment, accepted creation without ID and release confirmation |
| D7 | Caller identity, nullable listing fields, mismatched resource cursor, ambiguous pickup target |
| D8 | Route-wide deadline exhaustion before Shopify, mid-pagination and before final reporting |
| D9 | Complete versus missing evidence, execution blocked by unreleased stock, stable correlation after serialization |
| D10 | Non-SELF incomplete historical identity and audit preservation through the actual final migration |
| D11 | Two languages on one order, one shared parcel, historical parcel without a submission, delayed notification, label resend and both Stripe texts |
| D12 | Replay after changed routing, fee, language and window, including concurrent command insertion |

## 7. Official primitives

The recommended A decisions reuse the existing foundations.

- **Vercel Workflow** `start`, `getRun`, `resumeHook`, durable steps and `@workflow/vitest`. `H lib/lifecycle/run.ts:13–18,36–50,79,112,154,176`. Official skill `SKILL.md:65,199–227,283–332`.
- **PostgreSQL and Neon** non-interactive transactions, unique constraints, foreign keys and guarded writes. `H db/drizzle.ts:59–92`, `H lib/settlement/ledger.ts:410–500`.
- **Next.js** request language through `cookies()` and `headers()`, and main's explicit email-language mapping. `M lib/i18n/server.ts:40–43`, `index.ts:61–68`.
- **Axios, AbortSignal and Zod** for validated, bounded provider reads. `M lib/server/amphoraListing.ts:146–183,347–425`.

Deep Agents, LangGraph, LangChain and LangSmith provide no necessary additional primitive for these ownership, migration and settlement problems. F4 already has a durable execution runtime and a transactional business ledger.

---

# 8. Final recommendation

**Select A for D1–D12.** Those choices retain F4's principal architecture and resolve the remaining weaknesses at their source. D1 and D4 are larger than the original merge scope. They are necessary for this cutover.

The statement at `P:264` that only S-B remains open is incorrect.

The most important corrections are:

1. Establish the complete migration dependency graph, including `0029`.
2. Give each admission an independently recoverable identity.
3. Define execution authority for every writer before activation.
4. Make provider binding immutable and consistent throughout its lifecycle.
5. Establish explicit language ownership for shared physical parcels.

**Final verdict: NOT READY.**

---

## Files opened:

The inventory below groups direct reads, Git reads, diffs and targeted source searches. `M` identifies main-only material. Brace notation groups files under the same directory.

**Skills and plans**

- `/Users/santiagogerickeparga/.agents/skills/workflow/SKILL.md`
- `docs/superpowers/plans/2026-12-16-f4-merge-main.md`
- `docs/superpowers/plans/2026-12-16-f4-merge-main/{codex_plan_r1.md,g58-60.md}`
- `M docs/superpowers/plans/2026-12-14-amphora-complete-listing.md`

**Configuration, application and database**

- `package.json`, `package-lock.json`, `vercel.json`, `tsconfig.json`, `tsconfig.scripts.json`
- `app/success/page.tsx`
- `app/api/cron/{amphora-sync,auto-approve,lifecycle-recovery,ops-alerts,receipt-shortfalls,settlement-recovery,tracking-sync,tracking-verify}/route.ts`
- `db/{drizzle,queries,schema,submissions}.ts`
- `M db/repository.ts`

**Migrations**

- `drizzle/0006_return_submissions.sql`
- `M drizzle/0016a_submission_cancel_audit.sql`
- `drizzle/0017_return_lifecycle.sql`
- `drizzle/0018_parcel_registrations.sql`
- `drizzle/0019_parcel_registrations_validate.sql`
- `drizzle/0020_customer_paths_and_observation.sql`
- `drizzle/0021_track17_auto_check.sql`
- `drizzle/0022_self_woken_attempt.sql`
- `drizzle/0023_submission_payments.sql`
- `drizzle/0024_payment_refunds.sql`
- `drizzle/0025_method_changes.sql`
- `drizzle/0026_cancel_commands_and_collection.sql`
- `drizzle/0027_collection_requests.sql`
- `drizzle/0028_gateway_key_fences.sql`
- `drizzle/0029_amphora_stock_holds.sql`

**Domain and provider code**

- `lib/{autoApproveGate,budget,submissionProposal,submissionStates,track17Check}.ts`
- `lib/i18n/{index,es}.ts`, `M lib/i18n/server.ts`
- `lib/collection/cutover.ts`
- `lib/lifecycle/{effects,recovery,run}.ts`
- `lib/lifecycle/providers/{amphoraApprove,amphoraCreate,amphoraPickup,amphoraReserve,amphoraReserveRelease,common,correosLabel,notify,parcelNotify,shopifyReturn}.ts`
- `lib/methodChange/{payment,request}.ts`
- `M lib/operator/strayCancellation.ts`
- `lib/parcels/{cutover,legacyParcel,locks,ops,providers,receipt,refresh}.ts`
- `lib/payments/refundLedger.ts`
- `lib/server/{amphora,backfillAmphoraReturnIds,checkoutSettlement,payments,receiptShortfallSweep,returnSubmission,selfReturnEmails,serviceEnv,shipping,submissionScope}.ts`
- `M lib/server/{amphoraListing,autoApproveConfig,protectedSubmissions,protectedSubmissionsRead,replacementOrder}.ts`
- `lib/server/handlers/{customer/submitReturn,setLocale}.ts`
- `M lib/server/handlers/lookup.ts`
- `lib/settlement/{admission,autoApprove,holdResolution,ledger,legacy,legacyTerms,plan,recovery,run,settle,stockGate}.ts`
- `M lib/stockCoverage.ts`
- `lib/stockHolds/{backfill,observe,release,resolve,start}.ts`

**Scripts and tests**

- `scripts/{amphora-request-pickup,collection,cutover-registrations,reconcile-legacy,registration-ops}.ts`
- `M scripts/cancel-stray-submission.ts`
- `tests/{amphoraPagination,amphoraStockBudget,frozenColumnsGuard,lifecycleIntent.integration}.test.ts`
- `M tests/{amphoraScripts,receiptShortfallsRoute,stockFailureRedaction,strayCancelMigration}.test.ts`
- `tests/support/{fakeProviders,settlementDb}.ts`

Read-only review completed. No edits, commits, installations, network requests, database commands or test execution.
