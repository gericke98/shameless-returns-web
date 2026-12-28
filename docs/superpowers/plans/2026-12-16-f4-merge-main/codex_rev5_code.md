# Verdict — NOT SHIP

Reviewed `7671214..59f3198` on `feat/f4-cutover`, read-only. **Five P1 blockers remain.** Rehearsal 2 can proceed as a diagnostic exercise under D5-B. It cannot establish cutover readiness with the current gates.

## Files opened

Brace notation enumerates files. Some were inspected through diffs or targeted excerpts. Paths are relative to the worktree unless indicated.

- `docs/superpowers/plans/2026-12-16-f4-merge-main{.md,/codex_rev5_r1.md,/codex_rev5_r2.md}`
- `~/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/workflow/SKILL.md`
- `../shameless-agent/docs/amphora/company-api.yaml`
- `node_modules/workflow/docs/foundations/workflows-and-steps.mdx`, `node_modules/next/dist/server/web/spec-extension/unstable-cache.js`
- `db/{drizzle,fees,queries}.ts`
- `drizzle/{0017_return_lifecycle,0018_parcel_registrations}.sql`
- `lib/{basket,feeLegs,fees,replacementPricing,shopifyIds}.ts`
- `lib/cutover/runbook.ts`, `lib/lifecycle/variantSkus.ts`
- `lib/parcels/{cutover,cutoverRegistrationsCli,legacyParcel,ops,providers,refresh,registrationOpsCli}.ts`
- `lib/server/{amphora,amphoraListing,amphoraStock}.ts`
- `lib/settlement/{legacy,legacyTerms,shopify}.ts`
- `lib/stockHolds/{backfill,replacements}.ts`
- `scripts/cutover-registrations.ts`
- `tests/{agreementCheck,cutoverProvidersChunking,cutoverRegistrations,cutoverRunbook,legacyParcel,legacyPricingCli,lifecycleProviders,reconcileLedgerDb,stockFailureRedaction,stockHoldBackfill}.test.ts`
- `tests/support/settlementDb.ts`
- Under `/private/tmp/claude-501/s/682004537387/scratchpad/` — `b8/out/{08-import-write,13-import-record,13-import-record-429,13-import-record-429b}.txt`, `b8r2/{tsc,suite}.txt`.

No `.claude/skills/` directory exists. `build.txt` was absent at the last check.

## Phase A — Independent findings

### P1 — Cutover blockers

**1. PATCH — Atomic writes still permit incomplete captures.** `lib/parcels/cutover.ts:128–129,339–348,1205–1215`, `drizzle/0018_parcel_registrations.sql:415–422`.
A Shopify return already stored under order A can be read for order B. Its insert silently conflicts, B's marker commits, and B counts as captured. The same applies to conflicting payloads. The marker check also ignores `order_id` and accepts old, partially published markers. Concurrent captures can merge different acquisitions.
**Root fix:** serialize publication per order, validate existing subject ownership and payloads transactionally, and establish complete membership before publishing a trustworthy marker.

**2. PATCH — Amphora contradictions can publish the wrong acquisition.** `lib/parcels/cutover.ts:176–215`, `lib/server/amphoraListing.ts:546–565`.
An extra by-ID record belonging outside the census is silently ignored. Two name chunks returning the same ID with owners A and B fail only B and overwrite A's candidate. A can commit an empty capture. A by-ID owner change similarly leaves the newly asserted owner eligible. `JSON.stringify` also makes equivalent objects with different property ordering contradictory.
**Root fix:** validate exact requested membership and consistent identity across the complete acquisition before grouping. Reuse the listing reader's structural equality. Reject contradictions for every affected owner or reject the acquisition.

**3. PATCH — The drift gate can certify an uncaptured order.** `lib/parcels/cutover.ts:1188–1221`, `lib/parcels/cutoverRegistrationsCli.ts:70`, `lib/cutover/runbook.ts:161–165`.
A new census order appearing after record has no marker. Dry import reads it, performs no comparison, returns success and prints “every census order captured.” An order leaving the census is never visited. Initial feasibility and cutoff verification require different contracts.
**Root fix:** compare the persisted captured population against current membership in both directions, require complete captures at verification, and retain an audited resolution for relevant drift.

**4. PATCH — Decision terminality trusts unvalidated ownership.** `lib/parcels/cutover.ts:466–475,905–918`, `lib/parcels/ops.ts:443–465,682–698`, `drizzle/0018_parcel_registrations.sql:402–411`.
The decision and disposition can both claim the same wrong order. Neither write proves ownership against the evidence. Postcondition c counts dispositions globally by subject ID. A wrong-order disposition can therefore satisfy c, or permanently prevent the correct disposition while the CLI reports success. A partially disposed decision remains recordable and can produce a registration/disposition contradiction.
**Root fix:** enforce canonical subject ownership and mutually exclusive resolution at the write boundary, then derive terminality and c from those validated records.

**5. PATCH — SKU transport classification violates the hard rule.** `lib/lifecycle/variantSkus.ts:40–41,55–60`, `db/queries.ts:293–312`.
`/fetch failed/` classifies an exception by English message. A connection failure during `response.text()` can throw another `TypeError` and terminate the whole pass. The typed contract consequently depends on runtime wording.
**Root fix:** establish typed transport outcomes around the actual fetch/body-read boundary, keeping configuration and programming failures separate. Preserve the pinned lifecycle API and throwing wrapper.

### P2 — Material correctness and proof gaps

- **PATCH — Scoped record bypasses global coverage.** `cutover.ts:1225–1232,1250–1264,515–526`. `--order` narrows the precondition but still binds shortfalls globally. Decisions can commit before g detects other missing orders. Require global coverage before writes and consistently scope mutations.
- **PATCH — Drift projection silently excludes additional facts.** `cutover.ts:268–277`, `amphoraListing.ts:146–175`, `refresh.ts:532–552`. Amphora `product_id` and `name` disappear alongside explicitly excluded fields. A product change with unchanged SKU and quantity passes. Define the complete decision-fact contract and justify each exclusion.
- **PATCH — Shopify completeness remains partial.** `providers.ts:60–76`. Missing line `pageInfo` is accepted, missing IDs become `"undefined"`, and a missing continuation cursor can restart pagination. Validate complete connections, stable IDs, quantities and cursor progression before publication.
- **PATCH — Incomplete catalogue can still select a fee band.** `legacyTerms.ts:97–113`, `basket.ts:59–64,189–196`, `fees.ts:132`, `db/queries.ts:484,737`. Missing original variants use fallback grams without degraded valuation. The pricing test accepts an entirely empty catalogue at `legacyPricingCli.test.ts:95–115`. Establish authoritative weight or explicit approved pricing when the band is uncertain.
- **PATCH — SKU absence and unreadability remain conflated downstream.** `replacements.ts:23–36`, `variantSkus.ts:51,70–72`, `backfill.ts:98–121`, `amphoraStock.ts:100–113`. Invalid variant IDs can become absence without a read. Genuine absence can abort the second stock read before the intended `no-sku` verdict. The latter is explicitly deferred under D5-B.
- **PATCH — Raw SKU errors escape the redaction boundary.** `variantSkus.ts:59–75`, `backfill.ts:49–65,101`, `tests/stockFailureRedaction.test.ts:70–81`. Provider messages, GraphQL errors and malformed nodes become printable refusal detail. The test mocks this reader successful. Carry structured, redacted failures through the script edge.
- **PATCH — Proof matrix is incomplete.** `tests/cutoverRegistrations.test.ts:369–418,1137–1156`, `cutoverProvidersChunking.test.ts:8–27`, `legacyParcel.test.ts:54–62,304–320`. Provider failure before writes does not prove transaction rollback. Chunk mocks prove sizes only. The 429 case covers names only. SKU mocks catch everything, bypassing the real classifier. JSON checks only `phase`.
- **PATCH — Missing regression cases.** No demonstrated mid-transaction rollback, conflicting stored owner/payload, extra ID, cross-chunk disagreement, missing name, by-ID 429, pagination across chunks, non-named 23505, degraded valuation, scoped coverage, real transport failure or live-record held exit.

### P3 — Operator contract

- **PATCH — Obsolete instructions can bypass recording.** `scripts/cutover-registrations.ts:6–16,27–28`, `cutover.ts:10–15`, `ops.ts:438–441` still describe import as recording and authorizing 0019. Update all command documentation.
- **PATCH — Runbook omits full downstream reports.** `runbook.ts:254,281`, `cutoverRegistrationsCli.ts:41,55`. Final still prints only 50 postcondition rows unless `--json` is supplied. Thrown acquisition failures also produce no JSON report.

## Phase B — Plan compliance

| Plan item | Judgment | Result |
|---|---|---|
| R5-1 dependency injection | FOUNDATION | Implemented. Uncached fee and catalogue reads once per invocation, dead dependencies removed. `providers.ts:96–112`, `legacyParcel.ts:165–187,259`. |
| R5-1a pricing | FOUNDATION / PATCH | Both specified holds implemented at `legacyTerms.ts:104–111`. Weight completeness remains unresolved and unrecorded. Real cache regression and seeded fee test are valuable. |
| R5-2 typed consumers | FOUNDATION / PATCH | All three consumers and lifecycle wrapper wired. Transport mechanism fails the hard rule. `legacy.ts:145–150`, `legacyParcel.ts:273–279`, `backfill.ts:98–101`. |
| R5-2a decisions | FOUNDATION / PATCH | Named constraints, transactional alert and both held exits implemented. `legacyParcel.ts:408–425`, `ops.ts:472–479`, `registrationOpsCli.ts:170–175`. D2-B and string reasons recorded. Ownership proof missing. |
| R5-3 census | FOUNDATION | Shared predicates and g implemented. `cutover.ts:111–139,982–999`. Addresses rehearsal 1's missing history. |
| R5-3a / D1-A | FOUNDATION / PATCH | Real transaction present. Conflict validation and global coverage missing despite prior review. Marker precedes snapshots within the transaction, harmless by itself. |
| R5-4 / R5-D1-A | FOUNDATION | Phase split, 50-value batching, existing typed 429, no automatic retry. `providers.ts:122–134`, `cutover.ts:1245–1274`. Separate `RecordProviders` is a sound unrecorded refinement. |
| R5-4a ownership | FOUNDATION / PATCH | `order_id` routing, missing-name refusal and removal of external-ID contradiction implemented as recorded. Exact by-ID and duplicate guarantees incomplete. |
| R5-4b / D4-A | PATCH | Drift step correctly positioned. Missing population proof and audited recovery. Manual intervention recorded, recovery mechanism absent. |
| R5-5 / D5-B | FOUNDATION / PATCH | Full returned-report JSON implemented. Payments, drain, residuals, stock and protected roster explicitly deferred. Diagnostic only. |
| Runbook and tests | FOUNDATION / PATCH | D1-A sequence updated. `tests/cutoverRunbook.test.ts:21–22` unchanged and does not enforce the new phase or drift ordering. |
| D3-A, M-2 through M-4 | Deferred | Recorded merge work, correctly outside this diff. |

**Official primitives — FOUNDATION.** PostgreSQL transactions, existing outbox, uncached `readFeeTable` and the Amphora listing reader fit these standalone commands. Workflow remains untouched. Its installed documentation at `workflows-and-steps.mdx:93,118` confirms ordinary calls have no workflow retry semantics.

**Verification:** supplied TypeScript output reports exit 0. The running suite showed 48 cutover registration tests and four legacy pricing tests passing. No completed suite summary or build result was available. I ran no tests and modified no files.

**Final decision — NOT SHIP.** Resolve the five P1s and establish the missing regression proofs before relying on rehearsal 2's green gates. D5-B separately blocks real cutover authorization.
