codex
# Round 2 — NOT READY TO BUILD

**7 partly resolved, 2 resolved, 0 wholly unresolved.** The amendments improve the design substantially. Three correctness blockers remain in evidence completeness, decision ownership and pricing. The #63 merge also changes the pricing contract fundamentally.

Reviewed commit `685f285` read-only. No working-tree edits inspected, tests run or services contacted. `P` below means `docs/superpowers/plans/2026-12-16-f4-merge-main.md`.

## 1. The nine required changes

| # | Resolved | Judgment and evidence |
|---|---|---|
| 1. Atomic capture | Partly | **FOUNDATION** per-order transaction and shared predicates. **PATCH** trusting the marker without validating conflicting stored evidence. Missing Shopify `nodes` becomes an empty answer. `P:731–735`, `cutover.ts:176–188`, `providers.ts:55–70`, `0018:415–422`. |
| 2. Amphora ownership | Partly | **FOUNDATION** `order_id`, exact by-ID membership, batching and duplicate checks. **PATCH** treating a numeric return external ID as contradictory ownership without provenance. Missing-name behavior still unspecified. `P:737–744`, `company-api.yaml:4333–4359`, `amphora.ts:117–129`, `cutover.ts:108,141`. |
| 3. Typed decisions | Partly | **FOUNDATION** named constraints and per-decision results. **PATCH** string reasons, unspecified live CLI exit, and terminality based solely on Shopify dispositions. Dispositions currently accept unchecked order IDs. `P:719–726`, `ops.ts:368–379,675–691,1462–1469`, `cutover.ts:692–705`. |
| 4. SKU consumers | Yes | **FOUNDATION** all three consumers, transport failures, throwing lifecycle wrapper and authoritative absence distinguished. Backfill's separate stock contradiction remains under #8. `P:655–658,727–729`, `variantSkus.ts:43–68`, `legacy.ts:150`, `backfill.ts:87–98`. |
| 5. Pricing proof | Partly | **FOUNDATION** fixture, dependency injection and explicit resume policy. **PATCH** relying on `degraded` for completeness. Missing replacement price returns `basis: "paid"`, which is **not degraded**. `P:713–717`, `replacementPricing.ts:169–185`, `basket.ts:204–214`, `queries.ts:484,737`. |
| 6. Cutoff and drift | Partly | **FOUNDATION** mandatory comparison and corrected Shopify-read claim. **PATCH** blanket exclusion of Amphora changes and no durable resolution for drift against write-once evidence. Refresh handles live registrations only. `P:746–752`, `refresh.ts:178,532–552,661`. |
| 7. R5-D1 A | Yes | **FOUNDATION** existing typed HTTP failure, no automatic retry. Preserve operation and page in reporting. `P:703–708,760`, `amphoraListing.ts:282–291,507–524`, `company-api.yaml:760–794`. |
| 8. Downstream runbook | Partly | **FOUNDATION** complete JSON export. **PATCH** postponing known structural contradictions to rehearsal. `P:754–757`, `ops.ts:191–205,1420–1427`, `0026:31–33`, `backfill.ts:94–109`, `amphoraStock.ts:100–113`, `protectedSubmissions.ts:145–165`. |
| 9. Proof matrix | Partly | **FOUNDATION** proposed cases. Missing partial `--order`, stored conflicts, missing names, resumed recording, drift resolution, both CLI exits and explicit full-sequence assertions. `P:695–696,759–762`, `cutoverRegistrations.test.ts:1030–1046,1067–1112`. |

## 2. Factual checks

- **Confirmed** 904 orders, missing history `13592280072518`, and both 429 routes. **Correction** 416 was `unboundHistory` ops items, not measured final l violations. `08-import-write.txt:1,111,147`, `13-import-record-429{,b}.txt:1–5`, `cutover.ts:838–850,862–868`.
- **442/442 order_id ownership — unverifiable by me.** Same for zero external-only, contradictory IDs, missing names, nudge-only and five cancelled-only counts. Six registrations are reported at `P:536`, independently unverified. The cache failure is confirmed at `13-import-record.txt:1–5`.
- **Confirmed** the outbox already supports transactional insertion. Remove the conditional post-commit alternative. `opsAlertOutbox.ts:38–42`, `opsAlertInsert.ts:13–23`.
- **Confirmed** both PR merge bases, 13 F4 deletions versus #63 modifications, one reverse deletion, two production writers and 13 test files containing inserts. Exact textual conflict counts, deployment of 0016b and reset failure were not independently reproduced.
- **Confirmed** 0016b is silently pre-applied by the graph, requires `carried_cents`, and #63 excludes valued acceptance. #64 withdraws new SELF while F4 replays stored commands. `runbook.ts:352–357`, `#63/0016b:43–48`, `#63/legacyTerms.ts:350–366`, `#64/submitReturn.ts:137–142`, `F4/submitReturn.ts:184–191`.
- **Official primitives — FOUNDATION.** Existing PostgreSQL transactions, outbox and uncached `readFeeTable` fit. No agent orchestration or Workflow retry primitive belongs in these standalone CLIs. `workflows-and-steps.mdx:93,118`, `db/fees.ts:17,53–54`.

## 3. STILL OPEN — final A/B decisions for Santi

**D1. Capture completeness and ownership**
- **A (recommended)** Atomic per-order publication with validated complete responses, exact stored owner/payload agreement, explicit missing-name refusal and global pre-record coverage. Ignore external IDs for ownership.
- **B** Versioned acquisition ledger with explicit membership, validated publication and evidence references. Larger change, equally foundational.

**D2. Decision terminality and exits**
- **A (recommended)** Typed reason objects, both CLIs fail on holds, transactional alerts, explicit audited decision resolution covering every named subject and owner.
- **B** Derive terminality from exhaustive owner-validated dispositions for all named subjects, reporting their stable IDs alongside the decision ID.

**D3. Pricing and #63 M-1**
- **A (recommended)** Adopt #63's approved-only acceptance. Record parcel membership independently, then require W4 approval before creating payable submissions. Reuse #63's incomplete-valuation result for diagnostics.
- **B** Formally revise D4 to permit valued acceptance under a complete authoritative pricing contract shared by all eligible writers. A cutover-only exception is **PATCH**.

**D4. Drift**
- **A (recommended)** Stop on changed membership, ownership or decision-relevant facts. Require audited superseding evidence and affected decisions before resuming. Exclude only explicitly refresh-owned mutable fields.
- **B** Version captures and automatically invalidate dependent decisions on relevant change, requiring fresh approval.

**D5. Downstream and rehearsal proof**
- **A (recommended)** Close payment coverage, state-specific drain, non-admitting residuals, authoritative stock absence, protected roster and #9 tests before rehearsal. Verify branch isolation and provider read-only access.
- **B** Make rehearsal 2 explicitly diagnostic-only, with these unresolved contracts blocking cutover authorization.

**M-2. W4 ownership**
- **A (recommended)** One parcel-linked approval writer with #63's per-line funding and allocation audit.
- **B** Separate approval and parcel linking through durable IDs, blocking admission until both are complete.

**M-3. SELF replay**
- **A (recommended)** Replay matching stored commands first. Reject new SELF claims. Represent an absent claim explicitly in the canonical request.
- **B** Refuse all SELF claims, including historical replay, through an explicitly revised command contract.

**M-4. Deleted files**
- **A (recommended)** Map each #63 invariant and regression test to its F4 replacement, documenting genuinely retired behavior.
- **B** Rebase #63 onto F4 first and reconcile those invariants there before integrating #64.

## 4. Files opened

Paths relative to the worktree unless specified. Brace notation enumerates files.
- `docs/superpowers/plans/2026-12-16-f4-merge-main{.md,/codex_rev5_r1.md}`
- `~/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/workflow/SKILL.md`, `node_modules/workflow/docs/foundations/workflows-and-steps.mdx`, `../shameless-agent/docs/amphora/company-api.yaml`
- `/private/tmp/claude-501/s/682004537387/scratchpad/b8/{guard.mjs,amph-h.txt,out/08-import-write.txt,out/13-import-record{,-429,-429b}.txt}`
- `db/{fees,queries,opsAlertInsert}.ts`, `lib/{basket,replacementPricing,submissionStates}.ts`, `lib/cutover/runbook.ts`
- `lib/parcels/{cutover,legacyParcel,ops,providers,refresh,registrationOpsCli,cutoverRegistrationsCli}.ts`
- `lib/server/{amphora,amphoraListing,amphoraStock,opsAlertOutbox,protectedSubmissions,submissionScope,handlers/customer/submitReturn}.ts`
- `lib/settlement/{legacy,legacyTerms}.ts`, `lib/stockHolds/{backfill,replacements}.ts`, `lib/lifecycle/{variantSkus,providers/amphoraCreate}.ts`
- `drizzle/{0018_parcel_registrations,0026_cancel_commands_and_collection}.sql`, `tests/{cutoverRegistrations.test,support/pg16,support/settlementDb}.ts`
- #63 `26b5ec6` — `drizzle/0016b_legacy_terms_approvals.sql`, `lib/settlement/{legacyTerms,legacyTermsApproval}.ts`, `lib/server/submissionScope.ts`, `tests/strayCancelMigration.test.ts`
- #64 `a769c41` — `lib/{returnMethods,server/handlers/customer/submitReturn}.ts`
- Also searched tracked `lib/` and `tests/` for submission-line inserts and inspected branch change inventories. No repository `.claude/skills/` entries at the pinned commit.
tokens used
69,160
# Round 2 — NOT READY TO BUILD

**7 partly resolved, 2 resolved, 0 wholly unresolved.** The amendments improve the design substantially. Three correctness blockers remain in evidence completeness, decision ownership and pricing. The #63 merge also changes the pricing contract fundamentally.

Reviewed commit `685f285` read-only. No working-tree edits inspected, tests run or services contacted. `P` below means `docs/superpowers/plans/2026-12-16-f4-merge-main.md`.

## 1. The nine required changes

| # | Resolved | Judgment and evidence |
|---|---|---|
| 1. Atomic capture | Partly | **FOUNDATION** per-order transaction and shared predicates. **PATCH** trusting the marker without validating conflicting stored evidence. Missing Shopify `nodes` becomes an empty answer. `P:731–735`, `cutover.ts:176–188`, `providers.ts:55–70`, `0018:415–422`. |
| 2. Amphora ownership | Partly | **FOUNDATION** `order_id`, exact by-ID membership, batching and duplicate checks. **PATCH** treating a numeric return external ID as contradictory ownership without provenance. Missing-name behavior still unspecified. `P:737–744`, `company-api.yaml:4333–4359`, `amphora.ts:117–129`, `cutover.ts:108,141`. |
| 3. Typed decisions | Partly | **FOUNDATION** named constraints and per-decision results. **PATCH** string reasons, unspecified live CLI exit, and terminality based solely on Shopify dispositions. Dispositions currently accept unchecked order IDs. `P:719–726`, `ops.ts:368–379,675–691,1462–1469`, `cutover.ts:692–705`. |
| 4. SKU consumers | Yes | **FOUNDATION** all three consumers, transport failures, throwing lifecycle wrapper and authoritative absence distinguished. Backfill's separate stock contradiction remains under #8. `P:655–658,727–729`, `variantSkus.ts:43–68`, `legacy.ts:150`, `backfill.ts:87–98`. |
| 5. Pricing proof | Partly | **FOUNDATION** fixture, dependency injection and explicit resume policy. **PATCH** relying on `degraded` for completeness. Missing replacement price returns `basis: "paid"`, which is **not degraded**. `P:713–717`, `replacementPricing.ts:169–185`, `basket.ts:204–214`, `queries.ts:484,737`. |
| 6. Cutoff and drift | Partly | **FOUNDATION** mandatory comparison and corrected Shopify-read claim. **PATCH** blanket exclusion of Amphora changes and no durable resolution for drift against write-once evidence. Refresh handles live registrations only. `P:746–752`, `refresh.ts:178,532–552,661`. |
| 7. R5-D1 A | Yes | **FOUNDATION** existing typed HTTP failure, no automatic retry. Preserve operation and page in reporting. `P:703–708,760`, `amphoraListing.ts:282–291,507–524`, `company-api.yaml:760–794`. |
| 8. Downstream runbook | Partly | **FOUNDATION** complete JSON export. **PATCH** postponing known structural contradictions to rehearsal. `P:754–757`, `ops.ts:191–205,1420–1427`, `0026:31–33`, `backfill.ts:94–109`, `amphoraStock.ts:100–113`, `protectedSubmissions.ts:145–165`. |
| 9. Proof matrix | Partly | **FOUNDATION** proposed cases. Missing partial `--order`, stored conflicts, missing names, resumed recording, drift resolution, both CLI exits and explicit full-sequence assertions. `P:695–696,759–762`, `cutoverRegistrations.test.ts:1030–1046,1067–1112`. |

## 2. Factual checks

- **Confirmed** 904 orders, missing history `13592280072518`, and both 429 routes. **Correction** 416 was `unboundHistory` ops items, not measured final l violations. `08-import-write.txt:1,111,147`, `13-import-record-429{,b}.txt:1–5`, `cutover.ts:838–850,862–868`.
- **442/442 order_id ownership — unverifiable by me.** Same for zero external-only, contradictory IDs, missing names, nudge-only and five cancelled-only counts. Six registrations are reported at `P:536`, independently unverified. The cache failure is confirmed at `13-import-record.txt:1–5`.
- **Confirmed** the outbox already supports transactional insertion. Remove the conditional post-commit alternative. `opsAlertOutbox.ts:38–42`, `opsAlertInsert.ts:13–23`.
- **Confirmed** both PR merge bases, 13 F4 deletions versus #63 modifications, one reverse deletion, two production writers and 13 test files containing inserts. Exact textual conflict counts, deployment of 0016b and reset failure were not independently reproduced.
- **Confirmed** 0016b is silently pre-applied by the graph, requires `carried_cents`, and #63 excludes valued acceptance. #64 withdraws new SELF while F4 replays stored commands. `runbook.ts:352–357`, `#63/0016b:43–48`, `#63/legacyTerms.ts:350–366`, `#64/submitReturn.ts:137–142`, `F4/submitReturn.ts:184–191`.
- **Official primitives — FOUNDATION.** Existing PostgreSQL transactions, outbox and uncached `readFeeTable` fit. No agent orchestration or Workflow retry primitive belongs in these standalone CLIs. `workflows-and-steps.mdx:93,118`, `db/fees.ts:17,53–54`.

## 3. STILL OPEN — final A/B decisions for Santi

**D1. Capture completeness and ownership**
- **A (recommended)** Atomic per-order publication with validated complete responses, exact stored owner/payload agreement, explicit missing-name refusal and global pre-record coverage. Ignore external IDs for ownership.
- **B** Versioned acquisition ledger with explicit membership, validated publication and evidence references. Larger change, equally foundational.

**D2. Decision terminality and exits**
- **A (recommended)** Typed reason objects, both CLIs fail on holds, transactional alerts, explicit audited decision resolution covering every named subject and owner.
- **B** Derive terminality from exhaustive owner-validated dispositions for all named subjects, reporting their stable IDs alongside the decision ID.

**D3. Pricing and #63 M-1**
- **A (recommended)** Adopt #63's approved-only acceptance. Record parcel membership independently, then require W4 approval before creating payable submissions. Reuse #63's incomplete-valuation result for diagnostics.
- **B** Formally revise D4 to permit valued acceptance under a complete authoritative pricing contract shared by all eligible writers. A cutover-only exception is **PATCH**.

**D4. Drift**
- **A (recommended)** Stop on changed membership, ownership or decision-relevant facts. Require audited superseding evidence and affected decisions before resuming. Exclude only explicitly refresh-owned mutable fields.
- **B** Version captures and automatically invalidate dependent decisions on relevant change, requiring fresh approval.

**D5. Downstream and rehearsal proof**
- **A (recommended)** Close payment coverage, state-specific drain, non-admitting residuals, authoritative stock absence, protected roster and #9 tests before rehearsal. Verify branch isolation and provider read-only access.
- **B** Make rehearsal 2 explicitly diagnostic-only, with these unresolved contracts blocking cutover authorization.

**M-2. W4 ownership**
- **A (recommended)** One parcel-linked approval writer with #63's per-line funding and allocation audit.
- **B** Separate approval and parcel linking through durable IDs, blocking admission until both are complete.

**M-3. SELF replay**
- **A (recommended)** Replay matching stored commands first. Reject new SELF claims. Represent an absent claim explicitly in the canonical request.
- **B** Refuse all SELF claims, including historical replay, through an explicitly revised command contract.

**M-4. Deleted files**
- **A (recommended)** Map each #63 invariant and regression test to its F4 replacement, documenting genuinely retired behavior.
- **B** Rebase #63 onto F4 first and reconcile those invariants there before integrating #64.

## 4. Files opened

Paths relative to the worktree unless specified. Brace notation enumerates files.
- `docs/superpowers/plans/2026-12-16-f4-merge-main{.md,/codex_rev5_r1.md}`
- `~/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/workflow/SKILL.md`, `node_modules/workflow/docs/foundations/workflows-and-steps.mdx`, `../shameless-agent/docs/amphora/company-api.yaml`
- `/private/tmp/claude-501/s/682004537387/scratchpad/b8/{guard.mjs,amph-h.txt,out/08-import-write.txt,out/13-import-record{,-429,-429b}.txt}`
- `db/{fees,queries,opsAlertInsert}.ts`, `lib/{basket,replacementPricing,submissionStates}.ts`, `lib/cutover/runbook.ts`
- `lib/parcels/{cutover,legacyParcel,ops,providers,refresh,registrationOpsCli,cutoverRegistrationsCli}.ts`
- `lib/server/{amphora,amphoraListing,amphoraStock,opsAlertOutbox,protectedSubmissions,submissionScope,handlers/customer/submitReturn}.ts`
- `lib/settlement/{legacy,legacyTerms}.ts`, `lib/stockHolds/{backfill,replacements}.ts`, `lib/lifecycle/{variantSkus,providers/amphoraCreate}.ts`
- `drizzle/{0018_parcel_registrations,0026_cancel_commands_and_collection}.sql`, `tests/{cutoverRegistrations.test,support/pg16,support/settlementDb}.ts`
- #63 `26b5ec6` — `drizzle/0016b_legacy_terms_approvals.sql`, `lib/settlement/{legacyTerms,legacyTermsApproval}.ts`, `lib/server/submissionScope.ts`, `tests/strayCancelMigration.test.ts`
- #64 `a769c41` — `lib/{returnMethods,server/handlers/customer/submitReturn}.ts`
- Also searched tracked `lib/` and `tests/` for submission-line inserts and inspected branch change inventories. No repository `.claude/skills/` entries at the pinned commit.
