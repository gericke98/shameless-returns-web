codex
# Verdict — NOT READY

Rev 5 identifies the cache defect correctly and chooses the right direction for batching and dependency injection. **Three correctness blockers remain** — incomplete evidence can pass the proposed gate, Amphora ownership is insufficiently validated, and typed failures do not yet have complete handling across callers and command exits.

I reviewed `feat/f4-cutover` at `c410037` and confirmed that only the plan changed since `7671214`. I completed Phase A before opening Rev 5. No files were modified, tests executed, or production services contacted.

## 1. Files and skills opened

Paths below are relative to `/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover/` unless absolute. Some supporting files were inspected through targeted searches and excerpts.

**Plan and official references**

- `docs/superpowers/plans/2026-12-16-f4-merge-main.md`
- `/Users/santiagogerickeparga/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/workflow/SKILL.md`
- `/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/docs/amphora/company-api.yaml`
- `node_modules/workflow/docs/foundations/workflows-and-steps.mdx`
- `node_modules/next/dist/server/web/spec-extension/unstable-cache.js`

The worktree has no `.claude/skills/` directory.

**Rehearsal artifacts**, under `/private/tmp/claude-501/s/682004537387/scratchpad/b8/`

- `run.sh`, `guard.mjs`, `amph-h.txt`
- `out/08-import-write.txt`
- `out/13-import-record.txt`
- `out/13-import-record-429.txt`
- `out/13-import-record-429b.txt`

I did not read `netlog.txt`.

**Application and database**

- `db/{fees,queries,schema}.ts`
- `lib/{agreement,basket,feeLegs,fees,stripe,submissionStates}.ts`
- `lib/parcels/{cutover,legacyParcel,providers,cutoverRegistrationsCli,registrationOpsCli,ops,frozenReturnMethod,refresh}.ts`
- `lib/settlement/{legacy,legacyTerms,facts,shopify,reconcile,reconcileReads}.ts`
- `lib/server/{amphoraListing,amphora,amphoraReturnOf,amphoraStock,protectedSubmissions,serviceEnv}.ts`
- `lib/stockHolds/{replacements,backfill}.ts`
- `lib/lifecycle/variantSkus.ts`, `lib/lifecycle/providers/amphoraCreate.ts`
- `lib/cutover/{runbook,activationConfig,prearm,activation}.ts`
- `lib/collection/cutover.ts`
- `drizzle/0018_parcel_registrations.sql`
- `drizzle/0019_parcel_registrations_validate.sql`
- `drizzle/0020_customer_paths_and_observation.sql`
- `drizzle/0021_track17_auto_check.sql`
- `drizzle/0026_cancel_commands_and_collection.sql`

**Scripts and tests**

- `scripts/{cutover-registrations,registration-ops,reconcile-legacy,backfill-stock-holds,collection,f4-prearm-report,f4-activation-inventory}.ts`
- `tests/{cutoverRegistrations,cutoverRunbook}.test.ts`
- `tests/support/settlementDb.ts`
- `vitest.config.mts`

## 2. Phase A — independent design

### F-B8-1 — Pricing and decision isolation

| Mechanism | Verdict | Design and evidence |
|---|---|---|
| Inject `LegacyDeps` at both CLI entry points | **FOUNDATION** | Reuse `readFeeTable` and the existing `LegacyDeps` contract. Remove runtime-specific dependencies from the parcel writer. `db/fees.ts:17–33,53–57`, `lib/settlement/legacyTerms.ts:45–48,96–99`, `lib/parcels/legacyParcel.ts:126,258`. |
| Load shared pricing inputs once per recording invocation | **FOUNDATION** | Fail before recording when shared inputs cannot be established. Capture the valuation inputs consistently for that invocation. |
| Catch `unstable_cache` and fall back to uncached reads | **PATCH** | Next explicitly requires `workStore.incrementalCache` or `globalThis.__incrementalCache` at `unstable-cache.js:59–61`. A standalone CLI owns neither. |
| Typed decision outcomes | **FOUNDATION** | Preserve stable decision ID, order ID, registration ID on success, and structured refusal or unreadable-provider reason on failure. Keep one transaction per decision. `cutover.ts:281–299`, `legacyParcel.ts:340–425`. |
| Catch every thrown decision and continue | **PATCH** | Would conceal schema defects, programming errors, infrastructure failures and uncertain commits. |

The stack trace confirms the exact failure at `legacyTerms.ts:98`, called from `legacyParcel.ts:258`.

**Decision-local outcomes should include** missing or inconsistent manifests, wrong ownership, missing fulfillment mapping, authoritative provider-read failures, known transactional contention and domain refusals. An authoritative answer with no replacement SKU remains distinct from a failed SKU read.

**Fatal failures must propagate** — missing configuration, shared pricing-input failure, unexpected database errors, programming invariants, ambiguous commit outcomes and post-commit failures. In particular, `legacyParcel.ts:420–425` executes after the transaction. A failure there cannot honestly be reported as an unrecorded decision.

The current blanket classification of every `23505` and `23503` as contention at `legacyParcel.ts:413–415` is already too broad. Recognize the specific domain constraints.

The rehearsal diagnosis of residual approval pricing is wrong. `legacy.ts:128` calls `approvedTerms`, whose amounts are explicit at `legacyTerms.ts:292–305`. The reconciliation script's separate reference pricing already injects `readFeeTable` at `scripts/reconcile-legacy.ts:142–152,315–328`.

### F-B8-2 — Census and postcondition g

**FOUNDATION.** Define two shared SQL predicates.

- `NOTIFIED(o)` covers `last_tracking_key IS NOT NULL OR tracking_nudge_stage > 0`.
- `RETURN_STATE(o)` covers the existing confirmed-row, shipment, label and locator conditions, plus `NOTIFIED(o)`.

Use them in census selection, snapshot coverage and history coverage. Preserve the independent SELF-attempt check.

Evidence — `cutover.ts:98–108,193–219,767–786`. The rehearsal output independently confirms order `13592280072518` at `out/08-import-write.txt:110–111`.

**PATCH.** Adding that order manually, weakening g, or expanding only the census while leaving duplicate SQL predicates.

### F-B8-3 — Amphora, stored evidence and throttling

| Mechanism | Verdict | Design |
|---|---|---|
| Batch names and return IDs | **FOUNDATION** | Deduplicate filters, chunk each at 50, preserve complete pagination and existing budgets. |
| Assign records by names, array position or ambiguous ID matches | **PATCH** | Names discover candidates. Explicit provider identities establish ownership. |
| Separate acquisition from recording | **FOUNDATION** | Require durable proof of a complete acquisition before recording any decision. |
| Treat an `order_returns` row alone as completeness | **PATCH** | The marker can exist before the manifest, Amphora evidence, labels and snapshots have committed. |
| Surface existing typed HTTP 429 and stop acquisition | **FOUNDATION** | Preserve provider status, page and resource. Do not publish incomplete evidence. |
| Automatic backoff using guessed timing | **PATCH** | The supplied Amphora contract documents neither 429 nor Retry-After. |

The official Company API spec at `:59–75,747–794` supplies the batching and pagination contract. Reuse `amphoraListing.ts:233–246,440–587` and `amphora.ts:142–151`. The existing reader already retains HTTP status at `amphoraListing.ts:507–524`.

Both request types actually failed — `13-import-record-429.txt:1–6` is by ID, and `13-import-record-429b.txt:1–5` is by name.

**Recording from stored evidence is conditionally safe.** The capture must establish:

1. Explicit census membership and ownership.
2. Complete Shopify manifests, Amphora read-backs and local label evidence, including authoritative empty results.
3. Snapshots and required notification history.
4. A durable completion boundary, validated before recording.
5. A defined policy for provider drift during the pause.

Use the existing database transaction primitive and stable evidence IDs. A complete capture can be published atomically, or an explicitly identified acquisition can become complete after its contents are validated.

The current evidence inserts are individually committed and ignore conflicts (`cutover.ts:176–190`). Snapshots follow separately (`:193–219`). That is insufficient proof of completeness.

Recording still needs live Shopify facts for fulfillment IDs (`legacyTerms.ts:89–98`). The captured manifest lacks those IDs (`providers.ts:28–43,57–68`). Removing that read requires extending the stored evidence contract.

**Official runtime decision:** leave Workflow unchanged. The skill at `:452–458,485–487,742–754` describes durable step execution and retries. The installed Workflow documentation at `workflows-and-steps.mdx:93,118` explicitly says an ordinary invocation outside a workflow has no step retry semantics. These are standalone migration commands with database-owned progress. No new Workflow, LangGraph or Deep Agents primitive is warranted.

## 3. Phase B — Rev 5 review

### Factual claims

| Rev 5 claim | Finding |
|---|---|
| `legacy.ts`'s `appDeps` is dead | **Correct.** Only declared at `:53`. Approval uses `approvedTerms` at `:128`. |
| Residual approval does not invoke the cached fee reader | **Correct.** Its reference-fee calculation separately uses the uncached reader. |
| Parcel recording has no Next caller | **Correct for the current production call graph.** `cutover.ts:272–283`, `ops.ts:470–471`, `registrationOpsCli.ts:80–83`. The import in `legacy.ts:30` is unused. |
| It always failed | **Incorrect.** Only decisions reaching basket pricing fail. `legacyParcel.ts:246–258` can produce zero baskets. Six registrations already committed. |
| Census 904 and one missing history | **Confirmed** by `08-import-write.txt:1,110–111`. |
| Zero nudge-only and five abandoned/cancelled-only orders | **Unverified.** The supplied output does not establish these counts. Neither does it establish that the newly included order has no provider parcel. |
| Spec permits 50 names and 50 IDs and documents no 429 or Retry-After | **Correct.** Spec `:760–794` and full-document search. |
| AWS API Gateway generated the 429s | **Unproven.** `amph-h.txt:1–13` establishes gateway traversal for a 200 response. Neither failure trace contains response headers establishing the throttle's origin. |
| Approximately 31 listing requests | **Estimate only.** It counts initial requests, excludes pagination and depends on distinct filter counts. |
| The second acquisition could only add subjects | **Incomplete.** It could also detect failed reads or newly discovered subjects. Existing conflicting payloads are silently retained. |
| Recording reads no provider | **Incorrect.** `getProducts()` is a Shopify request, and `legacyTerms` still reads Shopify by return ID. |
| Dry import prints newly discovered subjects | **New behavior requiring implementation.** Current reporting prints aggregate counts and postconditions, `cutoverRegistrationsCli.ts:37–47`. |

### R5-1 — Entry-point pricing inputs

**AGREE — FOUNDATION, with required amendments.**

The dependency boundary and real pricing regression test are correct.

Three omissions:

- The PGlite fixture creates `orders`, `productsorder` and `return_labels`, but lacks `shipping_fees`. Add the real schema-backed table and seed it. `tests/support/settlementDb.ts:177–180`, `db/schema.ts:214–215`.
- Fake the Shopify return-facts boundary as well as product acquisition while exercising real `legacyTerms`. Existing precedent is `tests/cutoverRegistrations.test.ts:40–60`.
- `getProducts()` requests only 250 active products and 50 variants per product (`db/queries.ts:484,731–769`). `valueSelection` can report degraded valuation (`basket.ts:113–139,199–214`), which `legacyTerms.ts:96–100` ignores. A successful HTTP response does not establish complete pricing inputs. Require authoritative coverage for the affected exchanges or hold unsupported valuations explicitly.

Also define what happens when a partially completed recording is resumed after catalogue or fee changes. Once-per-process loading guarantees consistency only within one invocation.

### R5-2 — Typed decision outcomes

**CHANGE — FOUNDATION direction, PATCH as specified.**

The typed SKU reader is sound. Keeping the existing throwing wrapper preserves lifecycle behavior.

The plan misses two actual consumers of `replacementsOf`:

| Consumer | Required behavior |
|---|---|
| `lib/parcels/legacyParcel.ts:271–275` | Hold the live parcel decision on unreadable SKUs. |
| `lib/settlement/legacy.ts:150–152` | Return a typed approval refusal before the transaction. |
| `lib/stockHolds/backfill.ts:87–98` | Return a typed backfill refusal before planning or writing. |

`variantSkus.ts:46–65` also calls a transport that throws on network failure (`db/queries.ts:293–310`). The typed reader must cover transport failures as well as malformed answers, while preserving configuration and programmer errors.

The proposed string `held:replacement-skus-unreadable:<detail>` is insufficient as the decision contract. `cutover.ts:294–298,938–953` currently flattens outcomes, and `ops.ts:1462–1469` recognizes only a `refused` array.

**Critical existing contradiction:** `tests/cutoverRegistrations.test.ts:319–328,726–733,1035–1043` explicitly demonstrates a permanently held manifest mismatch whose return is disposed and whose gate passes. The pending selector continues selecting it indefinitely.

Define an explicit terminal resolution for a decision whose subjects were disposed, including stable decision ID and audited evidence. Otherwise either incomplete decisions pass silently or every properly disposed mismatch blocks forever.

The claim that recording reads no provider before decisions also contradicts R5-1's eager catalogue acquisition.

### R5-3 — Shared census definition

**AGREE on predicates — FOUNDATION.**

**REJECT the proposed completeness gate — PATCH.**

Counterexample:

1. The importer stores the final order's `order_returns` item.
2. The process stops before storing that order's individual Shopify or Amphora items.
3. Every census order now has `order_returns` evidence.
4. The proposed gate passes despite missing subjects.

The ordering is explicit at `cutover.ts:128–146,177–188`. Postcondition c discovers Shopify and Amphora subjects from the evidence table itself (`:689–703`), so a missing subject can disappear from the gate entirely.

Require complete capture before recording, independently of the post-record b–h verdict. Scope `--order` explicitly so a partial acquisition cannot authorize a global recording.

Include tests for key-only and nudge-only orders, plus positive and empty provider answers. Determine whether `#313438` requires disposition only after acquiring its evidence.

### R5-4 — Amphora batching and recording

**CHANGE — batching and phase separation are FOUNDATION. Ownership and completeness as written are PATCH.**

**Ownership is the most serious issue.** The existing `order_id OR external_id` expression at `cutover.ts:143` is unsafe as the global routing rule.

The provider spec distinguishes:

- `order_id` — original Amphora order ID, `company-api.yaml:4333–4335`.
- `external_id` — external ID of the **return**, `:4357–4359`.

The app itself passes a submission ID as `externalId` at `lib/lifecycle/providers/amphoraCreate.ts:147–149`.

Use the provider's explicit order reference and the existing `amphoraOrderIdFromShopifyId` mapping (`amphora.ts:117–129`). Any additional legacy external-ID contract needs explicit provenance. Reject ambiguous or contradictory ownership.

Also require:

- Unique, validated filters across chunks.
- Exact requested versus returned by-ID membership.
- Revalidation of ownership on the authoritative by-ID response.
- Detection of incompatible duplicates across chunks.
- Detection of stored evidence with another owner or incompatible payload.
- An explicit outcome for orders without a usable discovery name.

The current listing reader validates duplicates within one traversal (`amphoraListing.ts:546–564`). It cannot establish cross-request ownership for the new batched caller.

The phase split should promise **no repeated census discovery**. A fully provider-independent recording would require capturing fulfillment facts and pricing inputs too.

The drift proposal is incomplete. A dry report that nobody is required to run cannot protect the cutover. Specify the authoritative cutoff and a mandatory reconciliation procedure for additions, removals and relevant changes discovered after capture.

### R5-D1 — 429 decision

**Choose A — FOUNDATION. Reject B — PATCH under the supplied contract.**

The existing typed `http` failure with `status: 429` is sufficient. Preserve it through CLI reporting, including which filter operation and page failed.

The supplied spec documents neither a rate-limit policy nor Retry-After. A successful response's headers do not establish the behavior of throttled responses. The Workflow skill's `RetryableError` example is unrelated to the provider contract.

A bounded Retry-After policy could be justified by a documented provider contract. That evidence is absent here.

Do not promise that batching eliminates throttling or that a failure costs only seconds. Both depend on page count, latency and production traffic.

### Runbook change

**CHANGE — FOUNDATION direction, incomplete execution contract.**

The new `--phase record --write` belongs between decision collection and 0019. Preserve the historical writer at that boundary.

Update all of:

- `lib/cutover/runbook.ts:127–155`
- `lib/parcels/cutover.ts:865–870,938–992`
- `lib/parcels/cutoverRegistrationsCli.ts:17–53`
- `scripts/cutover-registrations.ts` and `scripts/registration-ops.ts` usage documentation
- `tests/cutoverRunbook.test.ts:18–24`
- Both direct phase tests and real CLI sequence tests in `tests/cutoverRegistrations.test.ts:726–733,913–943,1030–1046`

Separate the acquisition-success exit contract from the recording-success exit contract. Today an evidence acquisition that succeeded still exits 1 because no decision exists yet. Rev 5 should eliminate that ambiguity.

## 4. Additional rehearsal-2 blockers and risks

These are static findings. Rehearsal 2 has not run, so data-dependent failures are identified separately.

| Step | Finding |
|---|---|
| 0019 and tracking collisions | **FOUNDATION.** Preserve the shortfall validation and canonical tracking guard. The two known shortfalls still require binding. `drizzle/0019_parcel_registrations_validate.sql:6`, `0021_track17_auto_check.sql:15–20`. |
| Payments and bind | **Coverage gap.** j covers all paid-state submissions, including cancelled submissions with an intent. The sheet exports only linked legacy submissions. Prove every remaining j violation has an actionable binding path. `cutover.ts:817–823`, `submissionStates.ts:131–132`, `ops.ts:191–205`. Verify `STRIPE_API_KEY` and guarded GET access before starting. |
| Drain | **PATCH in the recovery instruction.** The guard blocks four states, but `resolve-cancel` accepts only `unknown`, and confirming it still leaves a blocked `confirmed` command. `runbook.ts:192–198`, `drizzle/0026_cancel_commands_and_collection.sql:31–32`, `ops.ts:1411–1431`. Specify the actual state-specific resolution or stop. |
| Residual decisions | **Missing coverage.** A row can be classified `admits:false` and still fail a. The residual census only records classification. Provide the disposition/reconciliation path for every remaining a violation. `cutover.ts:659–665,796–813`, `reconcile.ts:672–701`, `scripts/reconcile-legacy.ts:440–459`. Verify Shopify `read_all_orders` first (`:154–158`). |
| Residual payments | **FOUNDATION**, subject to the missing SKU failure handling above. Retain the regenerated bind sheet and j/k verification after approvals. |
| Notification dispositions | **Operational blocker.** The CLI prints only the first 50 postcondition rows (`cutoverRegistrationsCli.ts:40–43`). The first rehearsal already had 416 unbound-history ops items. Export every unresolved l ID for review and verify l after dispositions. |
| Stock backfill | **Existing contradiction.** `backfill.ts:87–109` intends `no-sku` and `too-old` outcomes, but `amphoraStock.ts:86–115` refuses missing SKUs before those outcomes are reached. Preserve the conservative demand rule while defining authoritative no-SKU handling. The script also displays `too-old` as `NO-SKU` at `scripts/backfill-stock-holds.ts:25–30`. |
| Collection | **FOUNDATION.** Existing census already chunks by ID and apply starts no Workflow. Keep explicit review, durable request/ask evidence and verification. `lib/collection/cutover.ts:114–164,191–196,284–303`. |
| Final postconditions | **Incomplete until acquisition and decision terminal-state fixes.** Existing a–l alone cannot prove an omitted evidence subject ever existed. |
| Activation config | **FOUNDATION.** Explicit cap 5 and approved grace required. `activationConfig.ts:15–35`. Rehearsal must use a local record and avoid production configuration changes. |
| Pre-arm report | **Known blocker if holds remain open.** Merely listing F-B8-4's holds is insufficient. Each roster hold must be manually resolved, lines marked refunded, and admission must refuse through the expected hold ID. `protectedSubmissions.ts:78–100,145–165`, `prearm.ts:196–206`. |
| Activation inventory | **FOUNDATION.** Require complete populations, reviewed IDs, `signedBy`, `evidence`, per-population reasons and zero j/l gaps. The inventory limit is 5,000. `activation.ts:53,318–328,354–366,383–393`. |

One additional rehearsal requirement — `run.sh:3–9` and `guard.mjs:10–20` are pinned to rehearsal 1's endpoint. Rehearsal 2 needs its own verified branch identity, guard self-test and read-only provider boundary. The existing harness's Shopify mutation detection is lexical (`guard.mjs:39–46`), so it should not serve as the sole proof of query-only access.

## 5. Exact required changes before build

1. **Define atomic evidence completion.** Establish explicit capture membership, complete provider results, owner validation and a pre-record gate. Cover interruption and partial `--order` runs.
2. **Correct Amphora identity routing.** Batch both filters, validate authoritative by-ID membership and ownership, and refuse contradictory or missing evidence. Remove the undocumented external-ID ownership assumption.
3. **Complete the typed decision contract.** Propagate structured outcomes to both CLI exits, distinguish held from terminally resolved decisions, and narrow database contention classification.
4. **Update every SKU consumer.** Handle failures in live parcel recording, residual approval and stock backfill. Preserve lifecycle throwing semantics and distinguish authoritative absence from unreadability.
5. **Complete the pricing proof.** Add the missing PGlite fee table, exercise real pricing and uncached dependencies, and specify incomplete catalogue and resumed valuation behavior.
6. **Specify the capture cutoff and drift procedure.** Correct the provider-free recording claim. Make drift reconciliation an explicit runbook responsibility.
7. **Adopt R5-D1 A.** Retain typed HTTP 429 failures without automatic retries or guessed pacing.
8. **Correct the downstream runbook gaps.** Include payment coverage, drain states, non-admitting residuals, complete notification exports, stock no-SKU semantics and the actual protected-roster requirements.
9. **Expand the proof matrix.** Exercise interrupted capture, 51-value chunks, pagination, missing and conflicting IDs, both 429 paths, key-only and nudge-only orders, typed holds, fatal exceptions, disposed decisions, resumed recording and the entire 0018–0037 sequence through the real CLI parsers.

**Overall — NOT READY TO BUILD.** The root fix is larger than the three original symptoms. The central missing foundation is a durable, complete evidence capture with explicit ownership and terminal decision state. Once that contract is settled, the proposed phase split and uncached pricing boundary are sound.
tokens used
128,143
# Verdict — NOT READY

Rev 5 identifies the cache defect correctly and chooses the right direction for batching and dependency injection. **Three correctness blockers remain** — incomplete evidence can pass the proposed gate, Amphora ownership is insufficiently validated, and typed failures do not yet have complete handling across callers and command exits.

I reviewed `feat/f4-cutover` at `c410037` and confirmed that only the plan changed since `7671214`. I completed Phase A before opening Rev 5. No files were modified, tests executed, or production services contacted.

## 1. Files and skills opened

Paths below are relative to `/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover/` unless absolute. Some supporting files were inspected through targeted searches and excerpts.

**Plan and official references**

- `docs/superpowers/plans/2026-12-16-f4-merge-main.md`
- `/Users/santiagogerickeparga/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/workflow/SKILL.md`
- `/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/docs/amphora/company-api.yaml`
- `node_modules/workflow/docs/foundations/workflows-and-steps.mdx`
- `node_modules/next/dist/server/web/spec-extension/unstable-cache.js`

The worktree has no `.claude/skills/` directory.

**Rehearsal artifacts**, under `/private/tmp/claude-501/s/682004537387/scratchpad/b8/`

- `run.sh`, `guard.mjs`, `amph-h.txt`
- `out/08-import-write.txt`
- `out/13-import-record.txt`
- `out/13-import-record-429.txt`
- `out/13-import-record-429b.txt`

I did not read `netlog.txt`.

**Application and database**

- `db/{fees,queries,schema}.ts`
- `lib/{agreement,basket,feeLegs,fees,stripe,submissionStates}.ts`
- `lib/parcels/{cutover,legacyParcel,providers,cutoverRegistrationsCli,registrationOpsCli,ops,frozenReturnMethod,refresh}.ts`
- `lib/settlement/{legacy,legacyTerms,facts,shopify,reconcile,reconcileReads}.ts`
- `lib/server/{amphoraListing,amphora,amphoraReturnOf,amphoraStock,protectedSubmissions,serviceEnv}.ts`
- `lib/stockHolds/{replacements,backfill}.ts`
- `lib/lifecycle/variantSkus.ts`, `lib/lifecycle/providers/amphoraCreate.ts`
- `lib/cutover/{runbook,activationConfig,prearm,activation}.ts`
- `lib/collection/cutover.ts`
- `drizzle/0018_parcel_registrations.sql`
- `drizzle/0019_parcel_registrations_validate.sql`
- `drizzle/0020_customer_paths_and_observation.sql`
- `drizzle/0021_track17_auto_check.sql`
- `drizzle/0026_cancel_commands_and_collection.sql`

**Scripts and tests**

- `scripts/{cutover-registrations,registration-ops,reconcile-legacy,backfill-stock-holds,collection,f4-prearm-report,f4-activation-inventory}.ts`
- `tests/{cutoverRegistrations,cutoverRunbook}.test.ts`
- `tests/support/settlementDb.ts`
- `vitest.config.mts`

## 2. Phase A — independent design

### F-B8-1 — Pricing and decision isolation

| Mechanism | Verdict | Design and evidence |
|---|---|---|
| Inject `LegacyDeps` at both CLI entry points | **FOUNDATION** | Reuse `readFeeTable` and the existing `LegacyDeps` contract. Remove runtime-specific dependencies from the parcel writer. `db/fees.ts:17–33,53–57`, `lib/settlement/legacyTerms.ts:45–48,96–99`, `lib/parcels/legacyParcel.ts:126,258`. |
| Load shared pricing inputs once per recording invocation | **FOUNDATION** | Fail before recording when shared inputs cannot be established. Capture the valuation inputs consistently for that invocation. |
| Catch `unstable_cache` and fall back to uncached reads | **PATCH** | Next explicitly requires `workStore.incrementalCache` or `globalThis.__incrementalCache` at `unstable-cache.js:59–61`. A standalone CLI owns neither. |
| Typed decision outcomes | **FOUNDATION** | Preserve stable decision ID, order ID, registration ID on success, and structured refusal or unreadable-provider reason on failure. Keep one transaction per decision. `cutover.ts:281–299`, `legacyParcel.ts:340–425`. |
| Catch every thrown decision and continue | **PATCH** | Would conceal schema defects, programming errors, infrastructure failures and uncertain commits. |

The stack trace confirms the exact failure at `legacyTerms.ts:98`, called from `legacyParcel.ts:258`.

**Decision-local outcomes should include** missing or inconsistent manifests, wrong ownership, missing fulfillment mapping, authoritative provider-read failures, known transactional contention and domain refusals. An authoritative answer with no replacement SKU remains distinct from a failed SKU read.

**Fatal failures must propagate** — missing configuration, shared pricing-input failure, unexpected database errors, programming invariants, ambiguous commit outcomes and post-commit failures. In particular, `legacyParcel.ts:420–425` executes after the transaction. A failure there cannot honestly be reported as an unrecorded decision.

The current blanket classification of every `23505` and `23503` as contention at `legacyParcel.ts:413–415` is already too broad. Recognize the specific domain constraints.

The rehearsal diagnosis of residual approval pricing is wrong. `legacy.ts:128` calls `approvedTerms`, whose amounts are explicit at `legacyTerms.ts:292–305`. The reconciliation script's separate reference pricing already injects `readFeeTable` at `scripts/reconcile-legacy.ts:142–152,315–328`.

### F-B8-2 — Census and postcondition g

**FOUNDATION.** Define two shared SQL predicates.

- `NOTIFIED(o)` covers `last_tracking_key IS NOT NULL OR tracking_nudge_stage > 0`.
- `RETURN_STATE(o)` covers the existing confirmed-row, shipment, label and locator conditions, plus `NOTIFIED(o)`.

Use them in census selection, snapshot coverage and history coverage. Preserve the independent SELF-attempt check.

Evidence — `cutover.ts:98–108,193–219,767–786`. The rehearsal output independently confirms order `13592280072518` at `out/08-import-write.txt:110–111`.

**PATCH.** Adding that order manually, weakening g, or expanding only the census while leaving duplicate SQL predicates.

### F-B8-3 — Amphora, stored evidence and throttling

| Mechanism | Verdict | Design |
|---|---|---|
| Batch names and return IDs | **FOUNDATION** | Deduplicate filters, chunk each at 50, preserve complete pagination and existing budgets. |
| Assign records by names, array position or ambiguous ID matches | **PATCH** | Names discover candidates. Explicit provider identities establish ownership. |
| Separate acquisition from recording | **FOUNDATION** | Require durable proof of a complete acquisition before recording any decision. |
| Treat an `order_returns` row alone as completeness | **PATCH** | The marker can exist before the manifest, Amphora evidence, labels and snapshots have committed. |
| Surface existing typed HTTP 429 and stop acquisition | **FOUNDATION** | Preserve provider status, page and resource. Do not publish incomplete evidence. |
| Automatic backoff using guessed timing | **PATCH** | The supplied Amphora contract documents neither 429 nor Retry-After. |

The official Company API spec at `:59–75,747–794` supplies the batching and pagination contract. Reuse `amphoraListing.ts:233–246,440–587` and `amphora.ts:142–151`. The existing reader already retains HTTP status at `amphoraListing.ts:507–524`.

Both request types actually failed — `13-import-record-429.txt:1–6` is by ID, and `13-import-record-429b.txt:1–5` is by name.

**Recording from stored evidence is conditionally safe.** The capture must establish:

1. Explicit census membership and ownership.
2. Complete Shopify manifests, Amphora read-backs and local label evidence, including authoritative empty results.
3. Snapshots and required notification history.
4. A durable completion boundary, validated before recording.
5. A defined policy for provider drift during the pause.

Use the existing database transaction primitive and stable evidence IDs. A complete capture can be published atomically, or an explicitly identified acquisition can become complete after its contents are validated.

The current evidence inserts are individually committed and ignore conflicts (`cutover.ts:176–190`). Snapshots follow separately (`:193–219`). That is insufficient proof of completeness.

Recording still needs live Shopify facts for fulfillment IDs (`legacyTerms.ts:89–98`). The captured manifest lacks those IDs (`providers.ts:28–43,57–68`). Removing that read requires extending the stored evidence contract.

**Official runtime decision:** leave Workflow unchanged. The skill at `:452–458,485–487,742–754` describes durable step execution and retries. The installed Workflow documentation at `workflows-and-steps.mdx:93,118` explicitly says an ordinary invocation outside a workflow has no step retry semantics. These are standalone migration commands with database-owned progress. No new Workflow, LangGraph or Deep Agents primitive is warranted.

## 3. Phase B — Rev 5 review

### Factual claims

| Rev 5 claim | Finding |
|---|---|
| `legacy.ts`'s `appDeps` is dead | **Correct.** Only declared at `:53`. Approval uses `approvedTerms` at `:128`. |
| Residual approval does not invoke the cached fee reader | **Correct.** Its reference-fee calculation separately uses the uncached reader. |
| Parcel recording has no Next caller | **Correct for the current production call graph.** `cutover.ts:272–283`, `ops.ts:470–471`, `registrationOpsCli.ts:80–83`. The import in `legacy.ts:30` is unused. |
| It always failed | **Incorrect.** Only decisions reaching basket pricing fail. `legacyParcel.ts:246–258` can produce zero baskets. Six registrations already committed. |
| Census 904 and one missing history | **Confirmed** by `08-import-write.txt:1,110–111`. |
| Zero nudge-only and five abandoned/cancelled-only orders | **Unverified.** The supplied output does not establish these counts. Neither does it establish that the newly included order has no provider parcel. |
| Spec permits 50 names and 50 IDs and documents no 429 or Retry-After | **Correct.** Spec `:760–794` and full-document search. |
| AWS API Gateway generated the 429s | **Unproven.** `amph-h.txt:1–13` establishes gateway traversal for a 200 response. Neither failure trace contains response headers establishing the throttle's origin. |
| Approximately 31 listing requests | **Estimate only.** It counts initial requests, excludes pagination and depends on distinct filter counts. |
| The second acquisition could only add subjects | **Incomplete.** It could also detect failed reads or newly discovered subjects. Existing conflicting payloads are silently retained. |
| Recording reads no provider | **Incorrect.** `getProducts()` is a Shopify request, and `legacyTerms` still reads Shopify by return ID. |
| Dry import prints newly discovered subjects | **New behavior requiring implementation.** Current reporting prints aggregate counts and postconditions, `cutoverRegistrationsCli.ts:37–47`. |

### R5-1 — Entry-point pricing inputs

**AGREE — FOUNDATION, with required amendments.**

The dependency boundary and real pricing regression test are correct.

Three omissions:

- The PGlite fixture creates `orders`, `productsorder` and `return_labels`, but lacks `shipping_fees`. Add the real schema-backed table and seed it. `tests/support/settlementDb.ts:177–180`, `db/schema.ts:214–215`.
- Fake the Shopify return-facts boundary as well as product acquisition while exercising real `legacyTerms`. Existing precedent is `tests/cutoverRegistrations.test.ts:40–60`.
- `getProducts()` requests only 250 active products and 50 variants per product (`db/queries.ts:484,731–769`). `valueSelection` can report degraded valuation (`basket.ts:113–139,199–214`), which `legacyTerms.ts:96–100` ignores. A successful HTTP response does not establish complete pricing inputs. Require authoritative coverage for the affected exchanges or hold unsupported valuations explicitly.

Also define what happens when a partially completed recording is resumed after catalogue or fee changes. Once-per-process loading guarantees consistency only within one invocation.

### R5-2 — Typed decision outcomes

**CHANGE — FOUNDATION direction, PATCH as specified.**

The typed SKU reader is sound. Keeping the existing throwing wrapper preserves lifecycle behavior.

The plan misses two actual consumers of `replacementsOf`:

| Consumer | Required behavior |
|---|---|
| `lib/parcels/legacyParcel.ts:271–275` | Hold the live parcel decision on unreadable SKUs. |
| `lib/settlement/legacy.ts:150–152` | Return a typed approval refusal before the transaction. |
| `lib/stockHolds/backfill.ts:87–98` | Return a typed backfill refusal before planning or writing. |

`variantSkus.ts:46–65` also calls a transport that throws on network failure (`db/queries.ts:293–310`). The typed reader must cover transport failures as well as malformed answers, while preserving configuration and programmer errors.

The proposed string `held:replacement-skus-unreadable:<detail>` is insufficient as the decision contract. `cutover.ts:294–298,938–953` currently flattens outcomes, and `ops.ts:1462–1469` recognizes only a `refused` array.

**Critical existing contradiction:** `tests/cutoverRegistrations.test.ts:319–328,726–733,1035–1043` explicitly demonstrates a permanently held manifest mismatch whose return is disposed and whose gate passes. The pending selector continues selecting it indefinitely.

Define an explicit terminal resolution for a decision whose subjects were disposed, including stable decision ID and audited evidence. Otherwise either incomplete decisions pass silently or every properly disposed mismatch blocks forever.

The claim that recording reads no provider before decisions also contradicts R5-1's eager catalogue acquisition.

### R5-3 — Shared census definition

**AGREE on predicates — FOUNDATION.**

**REJECT the proposed completeness gate — PATCH.**

Counterexample:

1. The importer stores the final order's `order_returns` item.
2. The process stops before storing that order's individual Shopify or Amphora items.
3. Every census order now has `order_returns` evidence.
4. The proposed gate passes despite missing subjects.

The ordering is explicit at `cutover.ts:128–146,177–188`. Postcondition c discovers Shopify and Amphora subjects from the evidence table itself (`:689–703`), so a missing subject can disappear from the gate entirely.

Require complete capture before recording, independently of the post-record b–h verdict. Scope `--order` explicitly so a partial acquisition cannot authorize a global recording.

Include tests for key-only and nudge-only orders, plus positive and empty provider answers. Determine whether `#313438` requires disposition only after acquiring its evidence.

### R5-4 — Amphora batching and recording

**CHANGE — batching and phase separation are FOUNDATION. Ownership and completeness as written are PATCH.**

**Ownership is the most serious issue.** The existing `order_id OR external_id` expression at `cutover.ts:143` is unsafe as the global routing rule.

The provider spec distinguishes:

- `order_id` — original Amphora order ID, `company-api.yaml:4333–4335`.
- `external_id` — external ID of the **return**, `:4357–4359`.

The app itself passes a submission ID as `externalId` at `lib/lifecycle/providers/amphoraCreate.ts:147–149`.

Use the provider's explicit order reference and the existing `amphoraOrderIdFromShopifyId` mapping (`amphora.ts:117–129`). Any additional legacy external-ID contract needs explicit provenance. Reject ambiguous or contradictory ownership.

Also require:

- Unique, validated filters across chunks.
- Exact requested versus returned by-ID membership.
- Revalidation of ownership on the authoritative by-ID response.
- Detection of incompatible duplicates across chunks.
- Detection of stored evidence with another owner or incompatible payload.
- An explicit outcome for orders without a usable discovery name.

The current listing reader validates duplicates within one traversal (`amphoraListing.ts:546–564`). It cannot establish cross-request ownership for the new batched caller.

The phase split should promise **no repeated census discovery**. A fully provider-independent recording would require capturing fulfillment facts and pricing inputs too.

The drift proposal is incomplete. A dry report that nobody is required to run cannot protect the cutover. Specify the authoritative cutoff and a mandatory reconciliation procedure for additions, removals and relevant changes discovered after capture.

### R5-D1 — 429 decision

**Choose A — FOUNDATION. Reject B — PATCH under the supplied contract.**

The existing typed `http` failure with `status: 429` is sufficient. Preserve it through CLI reporting, including which filter operation and page failed.

The supplied spec documents neither a rate-limit policy nor Retry-After. A successful response's headers do not establish the behavior of throttled responses. The Workflow skill's `RetryableError` example is unrelated to the provider contract.

A bounded Retry-After policy could be justified by a documented provider contract. That evidence is absent here.

Do not promise that batching eliminates throttling or that a failure costs only seconds. Both depend on page count, latency and production traffic.

### Runbook change

**CHANGE — FOUNDATION direction, incomplete execution contract.**

The new `--phase record --write` belongs between decision collection and 0019. Preserve the historical writer at that boundary.

Update all of:

- `lib/cutover/runbook.ts:127–155`
- `lib/parcels/cutover.ts:865–870,938–992`
- `lib/parcels/cutoverRegistrationsCli.ts:17–53`
- `scripts/cutover-registrations.ts` and `scripts/registration-ops.ts` usage documentation
- `tests/cutoverRunbook.test.ts:18–24`
- Both direct phase tests and real CLI sequence tests in `tests/cutoverRegistrations.test.ts:726–733,913–943,1030–1046`

Separate the acquisition-success exit contract from the recording-success exit contract. Today an evidence acquisition that succeeded still exits 1 because no decision exists yet. Rev 5 should eliminate that ambiguity.

## 4. Additional rehearsal-2 blockers and risks

These are static findings. Rehearsal 2 has not run, so data-dependent failures are identified separately.

| Step | Finding |
|---|---|
| 0019 and tracking collisions | **FOUNDATION.** Preserve the shortfall validation and canonical tracking guard. The two known shortfalls still require binding. `drizzle/0019_parcel_registrations_validate.sql:6`, `0021_track17_auto_check.sql:15–20`. |
| Payments and bind | **Coverage gap.** j covers all paid-state submissions, including cancelled submissions with an intent. The sheet exports only linked legacy submissions. Prove every remaining j violation has an actionable binding path. `cutover.ts:817–823`, `submissionStates.ts:131–132`, `ops.ts:191–205`. Verify `STRIPE_API_KEY` and guarded GET access before starting. |
| Drain | **PATCH in the recovery instruction.** The guard blocks four states, but `resolve-cancel` accepts only `unknown`, and confirming it still leaves a blocked `confirmed` command. `runbook.ts:192–198`, `drizzle/0026_cancel_commands_and_collection.sql:31–32`, `ops.ts:1411–1431`. Specify the actual state-specific resolution or stop. |
| Residual decisions | **Missing coverage.** A row can be classified `admits:false` and still fail a. The residual census only records classification. Provide the disposition/reconciliation path for every remaining a violation. `cutover.ts:659–665,796–813`, `reconcile.ts:672–701`, `scripts/reconcile-legacy.ts:440–459`. Verify Shopify `read_all_orders` first (`:154–158`). |
| Residual payments | **FOUNDATION**, subject to the missing SKU failure handling above. Retain the regenerated bind sheet and j/k verification after approvals. |
| Notification dispositions | **Operational blocker.** The CLI prints only the first 50 postcondition rows (`cutoverRegistrationsCli.ts:40–43`). The first rehearsal already had 416 unbound-history ops items. Export every unresolved l ID for review and verify l after dispositions. |
| Stock backfill | **Existing contradiction.** `backfill.ts:87–109` intends `no-sku` and `too-old` outcomes, but `amphoraStock.ts:86–115` refuses missing SKUs before those outcomes are reached. Preserve the conservative demand rule while defining authoritative no-SKU handling. The script also displays `too-old` as `NO-SKU` at `scripts/backfill-stock-holds.ts:25–30`. |
| Collection | **FOUNDATION.** Existing census already chunks by ID and apply starts no Workflow. Keep explicit review, durable request/ask evidence and verification. `lib/collection/cutover.ts:114–164,191–196,284–303`. |
| Final postconditions | **Incomplete until acquisition and decision terminal-state fixes.** Existing a–l alone cannot prove an omitted evidence subject ever existed. |
| Activation config | **FOUNDATION.** Explicit cap 5 and approved grace required. `activationConfig.ts:15–35`. Rehearsal must use a local record and avoid production configuration changes. |
| Pre-arm report | **Known blocker if holds remain open.** Merely listing F-B8-4's holds is insufficient. Each roster hold must be manually resolved, lines marked refunded, and admission must refuse through the expected hold ID. `protectedSubmissions.ts:78–100,145–165`, `prearm.ts:196–206`. |
| Activation inventory | **FOUNDATION.** Require complete populations, reviewed IDs, `signedBy`, `evidence`, per-population reasons and zero j/l gaps. The inventory limit is 5,000. `activation.ts:53,318–328,354–366,383–393`. |

One additional rehearsal requirement — `run.sh:3–9` and `guard.mjs:10–20` are pinned to rehearsal 1's endpoint. Rehearsal 2 needs its own verified branch identity, guard self-test and read-only provider boundary. The existing harness's Shopify mutation detection is lexical (`guard.mjs:39–46`), so it should not serve as the sole proof of query-only access.

## 5. Exact required changes before build

1. **Define atomic evidence completion.** Establish explicit capture membership, complete provider results, owner validation and a pre-record gate. Cover interruption and partial `--order` runs.
2. **Correct Amphora identity routing.** Batch both filters, validate authoritative by-ID membership and ownership, and refuse contradictory or missing evidence. Remove the undocumented external-ID ownership assumption.
3. **Complete the typed decision contract.** Propagate structured outcomes to both CLI exits, distinguish held from terminally resolved decisions, and narrow database contention classification.
4. **Update every SKU consumer.** Handle failures in live parcel recording, residual approval and stock backfill. Preserve lifecycle throwing semantics and distinguish authoritative absence from unreadability.
5. **Complete the pricing proof.** Add the missing PGlite fee table, exercise real pricing and uncached dependencies, and specify incomplete catalogue and resumed valuation behavior.
6. **Specify the capture cutoff and drift procedure.** Correct the provider-free recording claim. Make drift reconciliation an explicit runbook responsibility.
7. **Adopt R5-D1 A.** Retain typed HTTP 429 failures without automatic retries or guessed pacing.
8. **Correct the downstream runbook gaps.** Include payment coverage, drain states, non-admitting residuals, complete notification exports, stock no-SKU semantics and the actual protected-roster requirements.
9. **Expand the proof matrix.** Exercise interrupted capture, 51-value chunks, pagination, missing and conflicting IDs, both 429 paths, key-only and nudge-only orders, typed holds, fatal exceptions, disposed decisions, resumed recording and the entire 0018–0037 sequence through the real CLI parsers.

**Overall — NOT READY TO BUILD.** The root fix is larger than the three original symptoms. The central missing foundation is a durable, complete evidence capture with explicit ownership and terminal decision state. Once that contract is settled, the proposed phase split and uncached pricing boundary are sound.
