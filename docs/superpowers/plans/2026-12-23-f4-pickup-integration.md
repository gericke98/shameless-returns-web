# F4 × pickup notices: one reader, one budget, one inventory (plan, 23 Dec 2026)

Tier: HEAVY (it changes how customer emails are dispatched). Branch rev6-build @ e490059.

## Foundations (repeated verbatim, rules 1–2)
1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, "until phase N"
   stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix
   (or stop and ask) — never ship the patch silently.
2. Before designing anything, read the official skills and docs for what already exists, and reuse it instead of
   rebuilding. State in the design which official primitive you use, or why none fits.
Reviewer: judge FOUNDATION vs PATCH per mechanism (M1–M4).

Primitives reused: F4's own `readAmphoraListing` (lib/server/amphoraListing.ts), `ROUTE_BUDGETS`/`Budget`
(lib/routeBudgets.ts, lib/budget.ts), the one-module-per-state-machine rule (tests/submissionStatesGuard.test.ts),
the activation inventory (lib/cutover/activation.ts). No new framework; no Vercel/LangChain primitive applies.


## Rev 2 (23 Dec, after Codex Phase A + Phase B round 1)
Rev 1 (M1–M4) was judged incomplete: M2 and M4 PATCH as specified, M1/M3 incomplete, and the merged-schema
baseline missed. Codex Phase B converged with the coordinator in round 1; the coordinator re-checked the two
load-bearing facts in the code (reread overwrites `amphora_created_at` at pickupStore.ts:144; runbook.ts:353 still
says "8 crons"). The converged spec below is THE spec. Decisions:
- D1 (Postmark timeout ≤10 s via the budget): agreed.
- D2 (no withdraw verb; an unwanted approved version blocks resume until legitimately disposed): agreed, option A.
- Initial budget: work 240 s, shares discovery 60 / reread 60 / proposals 60, dispatch = rest, reserve 60 s.
- Extra-field nullability for pickup's order fields: tighten only what live reads and existing fixtures prove; no
  company-api.yaml is tracked in the worktree.
Inputs: Codex Phase A `codex-f4p-A.final.md`, Phase B `codex-f4p-B.final.md` (scratchpad), claims-f4-pickup.md.

### B. Minimal complete pickup populations

**The ten Phase A obligations can be represented by seven native populations.** Seven is my recommended minimal decomposition by execution authority and stable identity. The number itself is not an invariant. Combining heterogeneous IDs in arbitrary unions would lower the count without simplifying the proof.

F4 requires complete selections or proven supersets, by stable ID. It also requires that every executable item be named and that time alone cannot hide it. See `lib/cutover/activation.ts:4–23,87–96,336–394`.

#### Recommended mapping

| # | Population | Stable identity | Native selection and Phase A obligations covered |
|---|---|---|---|
| P1 | `pickup-authorities` | Tagged policy ID and standing-grant UUID | Configured discovery policy and every unrevoked standing approval. Merges discovery and standing approvals while preserving their separate identities. |
| P2 | `pickup-live-orders` | Amphora order ID | Every `unshipped` or `open` order. Covers reread, run assignment, aged reviews, manual carriers, incidences and the pre-proposal candidate superset. |
| P3 | `pickup-reader-runs` | Run UUID | Runs that can still be started, assigned, covered, reported or receive outstanding assigned submissions. Include a current run with zero items. |
| P4 | `pickup-reader-items` | Lossless `(run_id, amphora_order_id)` | Actionable assignments and outcomes belonging to runs still relevant to coverage or reporting. |
| P5 | `pickup-notice-proposals` | Proposal UUID | `proposed`, `approved`, `claimed`, `dispatched`. Covers manual approval, dispatch, abandoned-dispatch recovery and both digests' unsent selections. |
| P6 | `pickup-dispatched-attempts` | Attempt UUID | Unsettled dispatched attempts regardless of age, plus dispatched attempts still eligible for the evening digest irrespective of outcome. Merges the two Phase A attempt populations. |
| P7 | `pickup-open-reviews` | Review UUID | Every unresolved review, irrespective of order stage or age. |

Keep `queued-communications` as the existing independent outbox population.

#### What can actually be merged

**Discovery and standing approvals → P1.** They can share a population because both are durable pickup authorities. Preserve a separate tagged item for each. A policy cannot substitute for a grant, and a revoked grant followed by a new grant must produce a new item.

Evidence: `pickupStore.ts:32–76,378–384`, `0016c_outbound_pickup.sql:115–130,186–191`.

**Candidate orders and live orders → P2.** This corrects my Phase A preference for a separate candidate population.

Every result of `proposalCandidates` passes `eligible`, whose first requirement is an open order. Both first notices and reminders therefore belong to the live-order superset.

Evidence: `pickupStore.ts:207–211,292–305,312–339`.

The superset must cover **both purposes explicitly in its documented authority**. Do not imply that signing an order authorizes an arbitrary existing proposal version. P5 independently enumerates those versions.

The persisted entitlement identity `(amphora_order_id, purpose)` remains authoritative at `0016c_outbound_pickup.sql:98–109`. If candidates are inventoried separately, use that pair. A separate population is unnecessary when the signed unit is the live order and the population explicitly covers both future notice purposes.

**Pending dispatch outcomes and evening reporting → P6.** Both select attempts by their own UUID. Use a union of native selections, deduplicate before applying the inventory limit, and retain all unresolved dispatched attempts after the Madrid day changes.

Evidence: `pickupStore.ts:530–582,654–662`.

**Morning and evening proposal selections → P5.** `proposed` must be included even though it cannot dispatch until approved. It already generates autonomous operational communication.

Evidence: `pickupStore.ts:395–400,663–679,702`.

#### What must remain independently identifiable

- **Run UUIDs cannot disappear into item rows.** A run may contain zero items and still produce coverage or a digest. `pickupStore.ts:224–258`, `pickup/route.ts:125–160`.
- **Reader items cannot disappear into open orders.** Assignments are frozen per run, and an old item's order may subsequently close or enter review. `pickupReaderStore.ts:25–45,60–70`, `0016c_outbound_pickup.sql:50–58`.
- **Reviews cannot disappear into open orders.** Review-stage parcels and unresolved reviews remain operational work. `pickupStore.ts:613–635,681–684`.
- **Approved versions cannot disappear into standing grants.** Revocation is prospective. `pickupStore.test.ts:360–391`.
- **Attempts cannot disappear into active proposals.** Today's accepted, rejected or uncertain attempts still contribute to the evening digest after their proposal leaves the active selection. `pickupStore.ts:654–662`.
- **Queued communications cannot disappear into their source populations.** The outbox has its own autonomous executor. `activation.ts:117–122`.

A population containing only P1 would be PATCH. A population containing only proposals and at-point candidates, as proposed in Plan:53–62, is also PATCH.

### C. Bounding historical rows correctly

`INVENTORY_LIMIT = 5000` at `activation.ts:53`. A population reaching the limit is incomplete at lines 319–324. Signing those IDs cannot override incompleteness at lines 383–394.

The bound must come from executable semantics.

| Historical data | Correct boundary | Evidence |
|---|---|---|
| Standing approvals | `revoked_at IS NULL` | `pickupStore.ts:32–36,62–68` |
| Outbound orders | `stage IN ('unshipped','open')` for the live-order population | `pickupStore.ts:207–211` |
| Reader runs | Current Madrid reporting/assignment run, the latest eligible catch-up run, and runs owning actionable pending assignments | `app/api/pickup/work/route.ts:16–23`, `pickupReaderStore.ts:31–45,60–70` |
| Reader items | Pending items still assignable or already assigned and submittable, plus relevant current coverage/digest outcomes | `pickupReaderStore.ts:60–70,167–185`, `pickupStore.ts:249–258,685–690` |
| Proposals | Four operational states in P5. Exclude settled historical proposal versions from this population | `pickupStore.ts:443–445,565–568,667,679` |
| Dispatched attempts | Unresolved dispatches at any age, plus Madrid-date digest-eligible attempts without the corresponding durable queued marker | `pickupStore.ts:565–571,654–662`, `pickup/route.ts:167–178` |
| Reviews | `resolved_at IS NULL` | `pickupStore.ts:621–624,681–684` |
| Outbox | `accepted_at IS NULL` under existing ownership | `activation.ts:118–121` |

Two subtleties matter.

**Reader history cannot be bounded to today alone.** Before 09:00 Madrid, the work endpoint deliberately selects the latest eligible earlier run. It uses calendar dates, including across daylight-saving changes. The reader also accepts submissions for a previously assigned pending item without checking that its run is the latest or today's.

Evidence: `app/api/pickup/work/route.ts:16–23`, `app/api/pickup/observations/route.ts:43–51`, `pickupReaderStore.ts:31–45,61–70`.

Therefore:

- Include today's run and the latest earlier eligible catch-up run as a safe superset across the hour boundary.
- Include older runs with pending items already bound to a reader, and those items.
- Exclude superseded, unassigned historical pending work that can no longer be selected.
- Exclude historical completed or failed outcomes once they have no remaining reporting role.
- Do not silently expire assigned pending items. If those accumulate to 5,000, the gate has found a genuine unresolved-work problem. A durable retirement transition would need to change the reader's submission authority too.

**Digest history needs an actual business-date boundary.** The evening digest selects attempts dispatched on the current Madrid date. It does not backfill every previous date that lacks a digest. The durable dedupe key is `pickup-sent:${today}`. A queued marker satisfies producer ownership whether delivery is pending or accepted. Pending delivery remains independently covered by the outbox.

Evidence: `pickupStore.ts:654–669`, `pickup/route.ts:123–124,164–178`, `db/opsAlertInsert.ts:18–23`.

Apply the same reasoning to `pickup:${runId}` and `pickup-coverage:${runId}`. A queued morning digest alone cannot remove work still needed by coverage, assignment or submission.

Use one shared Madrid business date per inventory read. Do not use arbitrary retention windows, row-number cutoffs or `LIMIT 4999`. Have native SQL return distinct stable IDs before applying the limit. `takeInventory()` currently deduplicates the returned array, so applying a limit to a duplicating join first could falsely report completeness.

## 5. Converged implementation specification

### 1. Shared Amphora reader and discovery-write ownership — FOUNDATION

**Files:** `lib/server/amphoraListing.ts`, `lib/server/amphoraOrdersListing.ts`, `lib/server/pickupStore.ts`, `app/api/cron/pickup/route.ts`, and the relevant typed reporting integration in `lib/evidenceHealth.ts`.

- Add `since: "created_after"` and `ids: "ids"` to the existing orders resource. Retain `names`.
- Delete the second traversal and use `readAmphoraListing` for every page.
- Extend the common order contract for pickup-specific fields. Retain raw-record duplicate comparison before projection.
- Keep the adapter's 50-ID chunking, with whole-request uniqueness and per-batch returned-ID membership.
- Expose typed failure or complete success, never partial results. Calculate missing IDs only after all batches finish.
- Report discovery and reread failures durably, distinguishing incomplete evidence, caller exhaustion and successful absence.
- Restrict cursor-affecting writes to complete discovery. Give refresh an update-only contract for mutable facts.

**Tests:** `amphoraListing.test.ts`, `amphoraOrdersListing.test.ts`, `amphoraSingleReaderGuard.test.ts`, `pickupStore.test.ts`, new `pickupRoute.test.ts`.

Cover positive filters, explicit terminal null, missing cursor, null name, blank status, malformed decision timestamps, privacy projection, cross-batch duplicates, foreign IDs, failed later batches, typed timeouts and cursor ownership.

**PATCH rejected:** a second pager behind the same helper, failure strings as control flow, or relying on upstream timestamp immutability without enforcing writer ownership.

### 2. End-to-end budget and fenced dispatch, including D1 — FOUNDATION

**Files:** `lib/routeBudgets.ts`, `lib/budget.ts` through reuse, `app/api/cron/pickup/route.ts`, `lib/server/pickupNotices.ts`, `lib/settlement/shopify.ts`, `lib/server/pickupStore.ts`.

Recommended initial allocation:

| Component | Allocation |
|---|---:|
| Platform ceiling | 300 s |
| Work deadline | 240 s |
| Discovery cap | 60 s |
| Reread cap | 60 s |
| Proposal cap | 60 s |
| Dispatch | Remaining work deadline |
| Reserve | 60 s |

These are initial allocation choices. The invariant is one absolute deadline, with child shares that can only shorten it.

- Create `routeBudget("cron/pickup")` at handler entry.
- Pass the appropriate budget to every listing, proposal recipient read, dispatch recipient read and Postmark call.
- Stop before claiming when two full per-call allocations cannot be admitted. Retain the plan's 15-second test.
- Recheck time after the claim, after Shopify and immediately before dispatch authorization.
- Prepare the payload before durable dispatch.
- Distinguish an exhausted budget from evidence invalidation. Exhaustion must leave an undispatched claim recoverable without superseding an otherwise valid version.
- Recompute the timeout at the actual Postmark boundary. Once dispatched, persist a definitive outcome or uncertainty under the existing fence. Preserve abandoned-dispatch recovery.
- Check the boolean returned by `recordOutcome` before counting a successful durable result. The current caller at `pickupNotices.ts:145–148` ignores it.
- Preserve the business email limit independently of elapsed time. Keep housekeeping, coverage and reporting reachable.

**Tests:** `routeBudgets.test.ts`, `pickupNotices.test.ts`, `pickupStore.test.ts`, `pickupRoute.test.ts`.

Inject a clock and controlled transports. Exercise exhaustion during proposal construction, before claim, after claim, during lock acquisition, after authorization and during Postmark. Prove no duplicate send, no false supersession, bounded calls and durable reporting.

**PATCH rejected:** treating `remaining() >= 2 × CALL_TIMEOUT_MS` as a complete guarantee. The database claim and authorization also consume time.

### 3. Complete pickup proposal-state authority — FOUNDATION

**Files:** new `lib/pickup/proposalStates.ts`, `lib/server/pickupStore.ts`, `lib/server/pickupSql.ts`, `lib/server/pickupReaderStore.ts`, `scripts/pickup-admin.ts`, `lib/cutover/activation.ts`, `tests/submissionStatesGuard.test.ts`.

Define the eight states from `0016c:145–146` and named predicates for:

- Live entitlement slot.
- Accepted first notice.
- Admin visibility.
- Supersedable undispatched version.
- Approval eligibility.
- Claim and dispatch state eligibility.
- Pending outcome.
- Morning digest.
- Due unsent digest.
- Activation membership.

Keep lease ownership, generation, eligibility, evidence, dates and dispatch fencing in their native transactions.

The conflict predicate needs an unqualified, constant-only SQL form matching `pickup_proposals_one_live`. Rejected versions release the live slot and remain admin-visible. Accepted and uncertain versions retain the slot.

**Tests:** new `pickupProposalStates.test.ts`, `submissionStatesGuard.test.ts`, existing `pickupStore.test.ts`.

Compare all eight states to the migration, exhaustively exercise predicate semantics, verify SQL/TypeScript agreement where both are used, and execute actual partial-index conflict inference.

**PATCH rejected:** exempting either the store or admin script, or reducing all proposal-state questions to `liveProposal`.

### 4. Verified merged-schema baseline — FOUNDATION

**Files:** `lib/cutover/preflight.ts`, `lib/cutover/runbook.ts`, `scripts/f4-verify-preflight.ts`, `tests/support/settlementDb.ts`, `tests/support/pickupDb.ts`, `tests/support/mainDatabase.ts` documentation where applicable.

- Load and reset the pickup schema in the merged test harness.
- Prove `0016c` through the existing catalog-check approach before `0017`.
- Keep the F4 migration sequence unchanged.
- Require the proof at both activation steps.
- Verify scheduled paths against the build and inventory without a hardcoded cron count.
- Explicitly include the Mac reader and pickup-admin scripts in the write-barrier drain verification. The current pause already requires no active writers at `runbook.ts:94–99`.

**Tests:** `cutoverPreflight.test.ts`, `cutoverFromMain.test.ts`, `cutoverRunbook.test.ts`, `activationInventory.test.ts`.

Fail on a missing pickup table, altered state constraint, missing live-proposal partial index, missing grant uniqueness, missing proof or scheduled route mismatch. Prove the complete main-to-F4 migration sequence preserves seeded pickup data.

**PATCH rejected:** returning empty populations for missing tables, moving `0016c` into the F4 migration sequence, or counting a filename as database proof.

### 5. Seven complete pickup populations and writer ownership — FOUNDATION

**Files:** `lib/cutover/activation.ts`, shared native selection predicates in the pickup modules, and the existing Madrid calendar authority.

Implement P1–P7 from section 3B with the historical boundaries from section 3C.

Extend `WRITERS` to cover the real durable sources:

| Writer source | Population ownership |
|---|---|
| `pickup_policy`, `pickup_standing_approvals` | P1 |
| `outbound_orders`, `outbound_carrier_refs` | P2, P5, P7 as affected |
| `reader_runs`, `reader_run_items` | P3, P4 |
| `parcel_observations`, `parcel_state` | P2, P4, P5, P7 as affected |
| `pickup_entitlements` | P2, P5 |
| `pickup_proposals` | P5 |
| `pickup_attempts` | P5, P6 |
| `parcel_reviews` | P7 and P2 for reopen/closure |
| `ops_alerts` | Existing `queued-communications` |

Document actual functions and operator verbs. `reader_nonces` remains replay-protection data without an executable communication population.

Encode composite and tagged identities losslessly. Never derive them from names, carrier URLs, recipient addresses, evidence hashes or row position.

**Tests:** `activationInventory.test.ts`.

Seed real SQL fixtures proving:

1. Empty database passes.
2. Policy alone blocks unsigned resume.
3. Revocation and regrant replace the grant identity.
4. An unshipped order and an open non-Shopify manual order are covered.
5. A potential first and future reminder are covered without a proposal.
6. Proposed, approved, unexpired claimed and dispatched versions are covered independently of the email switch.
7. A zero-item run and an earlier catch-up run are covered.
8. An older bound pending assignment remains covered.
9. A historical completed run falls out once its authority ends.
10. A completed attempt awaiting this evening's digest is covered.
11. An older unresolved dispatch remains covered.
12. More than 5,000 irrelevant historical rows do not obstruct a complete inventory.
13. Exactly 5,000 genuinely executable distinct items block.
14. New work after signing blocks, and completed work becomes `gone`.
15. Duplicate human-readable names and null names preserve distinct identities.

**PATCH rejected:** a candidate-only selection, an approved-only selection, all historical rows forever, or a time-based expiry absent from the executor.

### 6. Autonomous alerts and durable outbox ownership — FOUNDATION

**Files:** `lib/cutover/activation.ts`, `app/api/cron/pickup/route.ts`, `lib/evidenceHealth.ts`, existing `db/opsAlertInsert.ts` and `lib/server/opsAlertOutbox.ts` through reuse.

Register the pickup route against the full union of its actual source populations.

| Communication | Source |
|---|---|
| Step failure | Underlying step populations |
| Discovery unreadable | P1 |
| Reread unreadable or missing IDs | P2 |
| Missing daily run | P1 |
| Incomplete coverage | P3, P4 |
| Morning digest | P2, P3, P4, P5, P7 |
| Evening digest | P5, P6, with policy ownership for an otherwise empty daily report |
| Pending delivery | Existing `queued-communications` |

Keep one durable marker per native run/date communication. Reuse `ON CONFLICT (dedupe_key) DO NOTHING` at `db/opsAlertInsert.ts:18–23`.

**Tests:** `activationInventory.test.ts`, `pickupRoute.test.ts`.

Prove each source blocks unsigned resume with zero outbox rows. Then queue it and verify pending delivery remains independently covered. Exercise accepted delivery, deduplication, Madrid rollover and failure classification.

The guard at `activationInventory.test.ts:199–210` checks registration and population validity. It cannot establish semantic completeness independently. Add source-level tests.

**PATCH rejected:** `"request"`, an empty producer mapping, or mapping only the outbox.

### 7. Signed disposition and D2 — FOUNDATION

**Files:** `lib/cutover/runbook.ts`, `lib/cutover/activation.ts`, existing `scripts/pickup-admin.ts` and `lib/server/pickupStore.ts`.

Keep prospective revocation and existing approval identities. No withdrawal verb is required for the stated cutover contract.

The runbook must make the consequence explicit:

- A person signs an approved version only when it is meant to remain eligible.
- Standing revocation stops automatic approval of future versions.
- Previously approved versions remain individually inventoried.
- If an unwanted version has no legitimate native disposition, resume stays blocked.

**Tests:** preserve `pickupStore.test.ts:360–391` and add a signed-inventory case showing revocation removes the grant while the approved proposal remains an unsigned blocker.

**PATCH rejected:** assuming revocation withdraws existing approvals, using the email switch as disposition, or fabricating evidence to supersede a proposal.

## 6. Decisions and release gate

**No unresolved A/B decision is necessary for the current cutover scope.** D2 is sufficient given the explicit willingness to block resume.

If Santi additionally requires the ability to cancel an otherwise valid approved version during the pause, that is a separate product decision.

- **A — recommended for this integration.** Preserve current approval semantics and block resume until each outstanding version is legitimately accepted or disposed.
- **B.** Add an audited native withdrawal transition with explicit actor, evidence, stable proposal identity, dispatch-fence checks and defined entitlement consequences. That is a larger ledger change.

The remaining provider question is evidentiary. Claims row 4 supports the cursor, status and nullable-name contracts. It does not prove every additional pickup field's presence or nullability. Verify those against the provider contract before tightening the extra-field schema. I found no tracked `company-api.yaml` in this worktree.

Release requires the amended integration tests, all five original failures resolved without weakening the guards, a green single-fork suite and the fresh-branch rehearsal. Claims row 8 does not establish a green suite.

**The coordinator's current plan is not ready for implementation unchanged. The seven mechanisms above are the converged FOUNDATION specification.**


## Appendix (from Codex Phase B, part of the spec)
### A. Can a by-ID reread advance `discoveryCursor()`?

**Yes, under the current implementation. My Phase A conclusion about the risk stands. My recommendation for a separate checkpoint was larger than necessary.**

The coordinator's premise is correct for the **requested IDs**. It does not establish immutability of the stored creation timestamp.

The complete path is:

| Operation | Evidence |
|---|---|
| Cursor reads the maximum timestamp across every stored order | `lib/server/pickupStore.ts:90–95` |
| Reread selects existing unshipped and open orders | `lib/server/pickupStore.ts:207–211` |
| Discovery and reread use the same writer | `app/api/cron/pickup/route.ts:78–96` |
| That writer replaces an existing timestamp whenever the incoming value is non-null | `lib/server/pickupStore.ts:140–146` |
| Creation timestamp is nullable in both the DTO and database | `lib/server/pickupStore.ts:100–111`, `drizzle/0016c_outbound_pickup.sql:16–18` |
| The adapter accepts returned IDs outside the requested set | `lib/server/amphoraOrdersListing.ts:69–78` |

A concrete counterexample requires no new order ID:

1. The maximum stored creation time is December 20 at 12:00.
2. The next discovery fails.
3. A by-ID response supplies December 23 at 12:00 for an existing live row whose timestamp was null or earlier.
4. Line 145 stores that timestamp.
5. The next cursor moves from December 19 to December 22.

Even if creation times are normally immutable upstream, neither the schema nor the writer enforces that property. The supplied observations do not establish it.

There is an independent counterexample. The current adapter will accept an unrequested order returned in an ID batch. The shared writer can insert it.

**Converged fix — FOUNDATION**

Give the two writes explicit, different authority.

- A complete `since` read may insert orders and establish discovery creation timestamps.
- A by-ID refresh may update mutable facts of existing requested orders only. It cannot insert an order or modify `amphora_created_at`.
- Reject any returned ID outside its batch. Validate uniqueness across the entire requested set.
- Keep the shared mutable-fact, carrier-reference, review and supersession logic transactional.
- Preserve the existing `max(amphora_created_at)` cursor once discovery is its sole writer.

A new checkpoint table is unnecessary for this invariant. Introduce one only if the intended cursor becomes a separately recorded provider scan boundary independent of observed order creation times.

**Tests:** failed discovery followed by reread with a changed timestamp, a previously null timestamp, an unexpected ID, and an unchanged timestamp. Assert the cursor remains unchanged in each applicable case and mutable facts still refresh successfully.

### D. Does `0016c` belong in the baseline?

**Yes, in the test harness, preflight and runbook. It is a main-schema prerequisite, outside the F4 migration sequence beginning at `0017`.**

The evidence is unusually direct:

- `drizzle/0016c_outbound_pickup.sql:1–8` declares additive pickup tables.
- `tests/support/settlementDb.ts:44–47` jumps directly from `0016b` to `0017`.
- `tests/activationInventory.test.ts:7–21` claims to run real SQL over the final schema using that harness.
- `tests/support/mainDatabase.ts:31–35` deliberately loads only numeric migrations through `0016`. Its callers must apply the lettered migrations.
- `tests/cutoverFromMain.test.ts:110–120` currently expects preflight to pass immediately after `0016b`.
- `lib/cutover/runbook.ts:81,393–416` separates applied F4 migrations from earlier migrations explicitly proven by steps.

Required changes:

| File | Required change |
|---|---|
| `tests/support/settlementDb.ts` | Add `0016c` in order and a migration-aware reset using the established `through` mechanism at lines 159–177. |
| `tests/support/pickupDb.ts` | Share the reset definition currently at lines 25–29. |
| `tests/cutoverFromMain.test.ts` | Verify that `0016b` alone is insufficient, apply `0016c`, then require a passing preflight before `0017`. |
| `tests/cutoverPreflight.test.ts` | Move the normal baseline from `through: "0016b"` at line 9 to `0016c`. Update the expected check list at lines 38–39. Add missing and malformed pickup-schema cases. |
| `lib/cutover/preflight.ts` | Reuse the catalog-fact comparison at lines 106–138 for the pickup migration, including validated constraints, FKs, keys and valid partial indexes. |
| `lib/cutover/runbook.ts` | Define `M.m0016c`, establish its proof before `0017` and declare it in both activation steps' `needs` at lines 345 and 372. |
| `scripts/f4-verify-preflight.ts` | Align the documented preflight scope with the merged baseline. |
| `tests/cutoverRunbook.test.ts` | Extend the existing proof-removal test at lines 95–101 to `0016c`, checking both activation dependencies. |

The existing `verify-0016b` step can prove both migrations if its executable preflight checks both. Renaming it to describe the merged baseline is reasonable. A second invocation of the same preflight is unnecessary.

Retain deliberately historical migration fixtures where their scope is explicitly a narrower migration test. The main-to-final rehearsal must exercise the complete merged baseline.

**The eight-cron assumption is stale.** `vercel.json:2–39` contains nine scheduled routes, including pickup at lines 35–38. `runbook.ts:353` still says eight.

Replace that number with a comparison of the actual scheduled route set, the build's route set and the registered inventory cron set. Preserve the existing schedule equality test at `activationInventory.test.ts:58–61`. Updating the literal to nine alone leaves the same drift mechanism.

