codex
# F4 whole-branch code review

**Verdict — NOT READY FOR REHEARSAL (B8).**

I found four P0 mechanisms and several P1 defects. The most consequential are an admission-cap race, automatic settlement from a previously stored count after a fresh unreadable count, and stock-reservation transitions that can bypass the ownership guarantees.

The branch contains substantial foundational work. The remaining problems are concentrated at the boundaries between mechanisms, particularly B3/B4, B4/B6 and historical import versus live settlement.

## 1. Scope and reading record

| Item | Reviewed |
|---|---|
| Worktree | `wt-f4-cutover` |
| Branch | `feat/f4-cutover` |
| Base | `0e671df` |
| HEAD | `6f14c2f1277d8c24a6feeb03b4cff0f5d75f2a55` |
| Commits reachable from HEAD excluding base | 189 |
| Diff | 569 files, 79,827 insertions, 28,712 deletions |
| B7 fix | Included |
| Working tree | Clean |
| Files modified | None |

**Evidence limitation.** I inspected the complete diff and commit range programmatically, with detailed source inspection of the mechanisms below. I did not individually read every line of every changed file or independently execute the suite. The supplied test results remain implementer evidence. I did not connect to production, Neon, Vercel, Shopify, Stripe or Amphora.

The review environment also truncated some large source outputs. I cannot honestly certify an exhaustive line-by-line reading of every requested document and source file. The findings below stand on the specific code inspected.

### Skills and official documentation opened

The repository has no `.claude/skills/` directory.

Under `/Users/santiagogerickeparga/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/`:

- `workflow/SKILL.md`
- `workflow/upstream/SKILL.md`
- `vercel-functions/SKILL.md`

Under `/Users/santiagogerickeparga/.agents/skills/`:

- `neon-postgres/SKILL.md`
- `neon-postgres/references/branching.md`
- `neon-postgres-branches/SKILL.md`

Installed documentation:

- `node_modules/workflow/docs/foundations/errors-and-retries.mdx`
- `node_modules/workflow/docs/foundations/hooks.mdx`
- `node_modules/workflow/docs/foundations/idempotency.mdx`
- `node_modules/workflow/docs/foundations/starting-workflows.mdx`
- `node_modules/workflow/docs/foundations/workflows-and-steps.mdx`
- `node_modules/workflow/docs/api-reference/workflow-api/start.mdx`
- `node_modules/workflow/docs/api-reference/workflow-api/resume-hook.mdx`
- `node_modules/next/dist/docs/01-app/03-api-reference/04-functions/cookies.md`
- `node_modules/next/dist/docs/01-app/03-api-reference/04-functions/headers.md`
- `node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/02-route-segment-config/maxDuration.md`

The relevant official primitives are Workflow start-hook identity, durable steps, hook resumption, Neon non-interactive transactions and Postgres constraints and row locks. These fit the approved architecture. None provides automatic exactly-once execution of an arbitrary external payment or warehouse request. The domain ledger remains necessary.

### Specification files opened

Under `docs/superpowers/plans/`:

- `2026-12-16-f4-merge-main.md`
- `2026-12-16-f4-merge-main/{brief.md,codex_plan_r1.md,codex_plan_r2.md,g58-60.md,g61.md,g62.md,s-b-translations.md,conflict-map.txt,merge-base}`
- `2026-11-24-foundation-plan.md`
- `2026-12-08-portal-locales.md`
- `2026-12-14-amphora-complete-listing.md`

The earlier F4 documents are absent from this worktree. I accessed the following using `origin/docs/f4-return-lifecycle`, as identified in the brief:

- `2026-11-27-f4-return-lifecycle-plan.md`
- `2026-12-01-f4-1-t7-recovery-plan.md`
- `2026-12-01-f4-1-t9-fix-plan.md`
- `2026-12-02-f4-3-plan.md`
- `2026-12-02-f4-3-reader-inventory.md`
- `2026-12-02-f4-4a-registrations-plan.md`
- `2026-12-03-change-return-method-plan.md`
- `2026-12-03-f4-2-3-plan.md`
- `2026-12-03-f4-2-inventory.md`
- `2026-12-03-f4-4a-build-report.md`
- `2026-12-03-f4-4a-fix-report.md`
- `2026-12-03-track17-verify-plan.md`
- `2026-12-06-amphora-service-truth-plan.md`
- `2026-12-06-exchange-reservation-plan.md`
- `docs/superpowers/specs/2026-10-31-settlement-foundation-handoff.md`

### Source-file inventory

The following commands precisely enumerate the programmatically inspected file sets, including the earlier feature commits, deleted files and renamed migration fixtures.

```sh
git log 0e671df..6f14c2f
git diff 0e671df..6f14c2f
git diff --name-status 0e671df..6f14c2f
git diff --no-renames --name-only --diff-filter=AM 0e671df..6f14c2f
```

The last command enumerates 511 final-tree files including the promoted migration fixtures. The following is the more specific source reading inventory for the review, grouped by directory. Brace notation denotes individual files.

<details>
<summary>Production source, scripts, migrations and tests inspected in detail</summary>

**Infrastructure and database**

- `next.config.mjs`, `package.json`, `package-lock.json`, `vercel.json`, `vitest.config.mts`
- `db/{drizzle,transactions,opsAlertInsert,opsAlerts,queries,receiptShortfalls,replacementLines,repository,schema,submissions}.ts`
- `drizzle/0004_ops_alerts.sql`
- `drizzle/0005_receipt_shortfalls.sql`
- `drizzle/0006_return_submissions.sql`
- `drizzle/0011_reconciliation_identity.sql`
- `drizzle/0014_settlement_holds.sql`
- `drizzle/0016a_submission_cancel_audit.sql`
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
- `drizzle/0030_email_language_and_command_payload.sql`
- `drizzle/0031_settlement_admissions.sql`
- `drizzle/0032_provider_identity.sql`
- `drizzle/0033_identity_conflict_resolution.sql`

**Application and workflows**

- `app/api/cron/{amphora-sync,auto-approve,lifecycle-recovery,receipt-shortfalls,settlement-recovery,tracking-sync,tracking-verify}/route.ts`
- `app/api/webhooks/{amphora,stripe}/route.ts`
- `app/api/shipping-status/route.ts`
- `app/api/returns/route.ts`
- `app/api/returns/[submissionId]/change-method/{route.ts,preview/route.ts}`
- `app/api/returns/commands/[commandId]/{route.ts,fence/route.ts}`
- `app/api/returns/collection-requests/[requestId]/confirm/route.ts`
- `app/api/returns/collection-requests/confirmations/[confirmationId]/{route.ts,fence/route.ts}`
- `app/[id]/{clientOrder,page,wizardContext}.tsx`
- `app/[id]/components/{buttons/asyncButton,returnStatusPanel,trackingCapture}.tsx`
- `app/dashboard/{page,components/ReturnsTable,components/SelfTrackingReview}.tsx`
- `app/success/{page,successRefresh}.tsx`
- `workflows/{effectDispatch,returnLifecycle}.ts`

**Domain modules**

- `lib/{autoApproveGate,budget,cancelEligibility,carrierLookup,carriers,checkoutMetadata,correosLabel,countries,dashboardGrouping,emailLanguage,emails,evidenceHealth,fees,fulfillmentLines,portalWizard,registrationFacts,returnPayload,routeBudgets,selfTracking,shopifyIds,stockCoverage,submissionCancellation,submissionProposal,submissionStates,submitCommand,successPresentation,track17Check,trackingAttemptStates,trackingNumber,trackingUpdate,trackingVerification,warehouse}.ts`
- `lib/cancellation/{commands,customer,held,recovery}.ts`
- `lib/collection/{confirm,cutover,keys,outcomes,plan,predicates,refusals,states,unconfirmed}.ts`
- `lib/cutover/{activation,prearm,runbook,strayGate,writerSchema}.ts`
- `lib/gateway/{commandKeys,fence}.ts`
- `lib/i18n/{de,en,es,fr,index,it,nl}.ts`
- `lib/lifecycle/{agreementCheck,dispatch,effectStates,effects,intent,lanes,preconditions,recovery,resolveEffect,run,selfNotices,steps,variantSkus}.ts`
- `lib/lifecycle/providers/{amphoraApprove,amphoraCreate,amphoraPickup,amphoraReserve,amphoraReserveRelease,common,config,correosLabel,notify,parcelNotify,shopifyReturn}.ts`
- `lib/methodChange/{afterCommit,command,commit,eligibility,holder,keys,outcomes,payment,refusals,request,states,target,terms}.ts`
- `lib/parcels/{collectionFact,correosTracking,cutover,frozenReturnMethod,legacyParcel,locks,ops,providers,receipt,refresh}.ts`
- `lib/payments/refundLedger.ts`
- `lib/server/{amphora,amphoraIdentity,amphoraListing,amphoraReturnOf,amphoraStock,amphoraTransport,autoApproveConfig,backfillAmphoraReturnIds,bearer,checkoutSettlement,cron,dashboardReturns,gateway,gatewayAnswers,gatewayReturns,identity,identityConflicts,liveReturns,opsAlertOutbox,payments,postmark,protectedSubmissions,receiptShortfallSweep,refundPayment,replacementOrder,returnSubmission,serviceEnv,shipping,stripeErrors,submissionScope,successRead}.ts`
- `lib/server/handlers/admin/{selfTrackingReview,settleRow}.ts`
- `lib/server/handlers/customer/{cancelReturn,submitReturn,submitTracking}.ts`
- `lib/server/handlers/lookup.ts`
- `lib/settlement/{admission,agreementVersion,autoApprove,autoApproveCapabilities,effects,exchangeOrderInput,facts,holdResolution,ledger,legacy,legacyTerms,lineAction,plan,readiness,reads,reconcile,reconcileLedger,recovery,replacementFunding,returnOwnership,run,settle,shopify,stockGate,types,voidReconciliation}.ts`
- `lib/stockHolds/{backfill,blocked,commands,observe,outcomes,predicates,release,replacements,resolve,start,status}.ts`

**Operator scripts**

- `scripts/{amphora-request-pickup,audit-exchange-overcharges,backfill-amphora-return-ids,backfill-stock-holds,collection,cutover-registrations,f4-activation-inventory,f4-cutover-runbook,f4-prearm-report,f4-stray-gate,reconcile-legacy,registration-ops,resend-return-label,resolve-effect,resolve-identity-conflict,resolve-method-change,resolve-payment-refund,resolve-stock-hold}.ts`

**Tests specifically traced or searched for acceptance evidence**

- `tests/{activationInventory,amphoraListing,amphoraScripts,autoApproveConfig,autoApproveGate,autoApproveModes.integration,autoApproveObservationAuthority,autoApproveObservationRefused,autoApproveRoute,collectionCutover,cutoverRegistrations,cutoverRunbook,emailLanguageMigration,f4EvidenceCompleteness,legacyParcel,lifecycleProviders,methodChangePayLinkCreation,parcelRegistrationsMigration,persistOrderLocale,receiptShortfallSweep,receiptShortfallsRoute,registrationOps,returnLabelStorage,returnStatusRead,routeBudgets,settlementLedgerDb,stockFailureRedaction,stockHoldBackfill,stockHoldIdentity,stockHoldIdentityRaces,stockHoldResolve,stockHoldSettlement,stockReadDeadline,strayCancelMigration,submissionsDb,submitCommand,successPage}.test.ts`
- `tests/support/{fakeProviders,lifecycleFixture,parcelShipment,settlementDb,settlementSeed,storedProposal}.ts`

**Additional base-version comparisons**

- `0e671df:app/api/cron/auto-approve/route.ts`
- `0e671df:lib/server/payments.ts`
- `0e671df:scripts/cancel-stray-submission.ts`
- `391379f:package-lock.json`

</details>

---

# 2. Phase A — Independent findings

## P0 — Money, orders and reservation ownership

### A1. An unreadable fresh count can authorize automatic settlement from an earlier count

**PATCH · M6, R2-3, R2-8, D3-A, D9-A**

Evidence:

- [receipt.ts:179–190](lib/parcels/receipt.ts#L179)
- [refresh.ts:276–279](lib/parcels/refresh.ts#L276), [416–432](lib/parcels/refresh.ts#L416), [526–534](lib/parcels/refresh.ts#L526)
- [receipt.ts:72–95](lib/parcels/receipt.ts#L72)
- [autoApprove.ts:629–633](lib/settlement/autoApprove.ts#L629)
- [autoApproveGate.ts:169–205](lib/autoApproveGate.ts#L169)
- [ledger.ts:462–477](lib/settlement/ledger.ts#L462)

The M6 classifier itself is correct. An empty finished count produces `unreadable_count`.

The authorization chain loses that distinction. The projection supplies `null` for the new count, the stored write preserves `received_items` through `COALESCE`, and the coverage query also falls back to the stored count. `observationHold` authorizes every refreshed or projected result.

**Failure scenario**

1. A parcel previously had one received unit of SKU A.
2. Amphora now returns `FINISHED`, a valid processing timestamp and `items: []`.
3. The observation correctly says the count is unreadable.
4. The persisted registration advances its fact version and retains the previous positive count.
5. Shopify is open, the grace period has elapsed, and coverage says the line is covered.
6. Automatic admission can commit and pay.

Even an existing `unreadable_count` investigation does not prevent this. `FACT_DISPUTE_CAUSES` at [receipt.ts:415](lib/parcels/receipt.ts#L415) excludes it.

The existing integration tests cover changing a positive count to explicit zero. That exercises a different transition. See [autoApproveModes.integration.test.ts:272](tests/autoApproveModes.integration.test.ts#L272).

**Root fix:** Represent count validity independently of the last successfully recorded count. The current observation must supply admissible receipt evidence for unreserved goods. Carry that authority through projection, preparation and the locked commit. Preserve historical counts for audit without making them current authorization.

Test stored positive → fresh empty, malformed, unfinished and explicit zero separately, including the reserved money-only exception.

---

### A2. A lost transaction acknowledgement can still exceed the per-run admission cap

**PATCH · R2-2, D2-A**

Evidence:

- [admission.ts:530–554](lib/settlement/admission.ts#L530)
- [autoApprove.ts:299–310](lib/settlement/autoApprove.ts#L299), [534–537](lib/settlement/autoApprove.ts#L534)
- [ledger.ts:558–602](lib/settlement/ledger.ts#L558)
- [locks.ts:85–94](lib/parcels/locks.ts#L85)
- [0031_settlement_admissions.sql:33–44](drizzle/0031_settlement_admissions.sql#L33)
- [transactions.ts](db/transactions.ts)

The new admission identity is a genuine improvement. The remaining failure is the interpretation of an absent read-back.

```ts
if (!record) return { kind: "not-committed", ... };
```

A separate `READ COMMITTED` transaction cannot distinguish an aborted transaction from one that is still executing or committing.

**Failure scenario, cap = 1**

1. Admission A reaches Neon.
2. Its client connection fails before the server finishes committing.
3. A separate read of A's admission ID sees no committed record.
4. The run classifies A as not committed and continues.
5. Admission B locks a different submission. Its count also sees zero.
6. Both transactions commit.

The locks protect submissions and parcels. There is no shared lock or unique capacity allocation for the run. The resulting two durable admissions can both execute.

The test at [autoApproveModes.integration.test.ts:398–415](tests/autoApproveModes.integration.test.ts#L398) simulates a lost answer **after** the commit has finished. It does not establish the in-flight case.

**Root fix:** Give each run a durable capacity authority. Serialize admission accounting on that run within the existing non-interactive transaction, or allocate uniquely constrained run slots. Resolve uncertain attempts through the same authority so that an uncommitted read cannot release capacity.

Add a two-connection PostgreSQL test that pauses A before commit, loses the caller's answer, and lets B attempt the final slot.

---

### A3. Manual stock-hold resolution can orphan a live Amphora reservation

**PATCH · D6-A, stock-hold release invariant**

Evidence:

- [resolve.ts:58–73](lib/stockHolds/resolve.ts#L58), [84–125](lib/stockHolds/resolve.ts#L84)
- [amphoraReserve.ts:154–168](lib/lifecycle/providers/amphoraReserve.ts#L154), [205–216](lib/lifecycle/providers/amphoraReserve.ts#L205)
- [observe.ts:207–214](lib/stockHolds/observe.ts#L207)
- [ledger.ts:1137–1138](lib/settlement/ledger.ts#L1137)

`nothing-at-amphora` can end an unbound hold without establishing that the reserve effect has finished. `cancelled-by-hand` can end any live hold. Neither ending decision checks the reserve's dispatch ownership or outstanding send.

The ending statement supersedes only `undispatched` effects.

**Failure scenario**

1. The reserve effect claims the hold and starts its Amphora POST.
2. Amphora has not yet made that order visible.
3. An operator observes no order and records `nothing-at-amphora`.
4. The hold becomes `released`.
5. The POST succeeds, returning the normal `201 {}`.
6. Its confirmation can record acknowledgement, but the observer excludes the released hold.
7. The replacement order is no longer blocked by that hold.

There is now a warehouse reservation with no active release owner.

The shared locks serialize database decisions but cannot make an already-dispatched network request disappear.

**Root fix:** Make operator resolution an explicit transition of the combined hold and reserve-effect state. Under the existing locks, require authoritative evidence about every potentially landed reserve before ending it. A late confirmation must remain owned until its provider order has been accounted for and released.

The attachment path also needs to exclude a still-sendable reserve. Attaching an order while leaving its reserve effect eligible for a fresh POST creates a second ownership problem.

---

### A4. The provider identity invariant is incomplete at confirmation and adoption

**PATCH · R2-6, D6-A**

Evidence:

- [amphoraIdentity.ts:212–217](lib/server/amphoraIdentity.ts#L212)
- [amphoraReserveRelease.ts:45–47](lib/lifecycle/providers/amphoraReserveRelease.ts#L45), [143–177](lib/lifecycle/providers/amphoraReserveRelease.ts#L143)
- [amphoraReserve.ts:77–85](lib/lifecycle/providers/amphoraReserve.ts#L77)
- [amphoraCreate.ts:192–211](lib/lifecycle/providers/amphoraCreate.ts#L192)
- [effects.ts:829–862](lib/lifecycle/effects.ts#L829), [1462–1472](lib/lifecycle/effects.ts#L1462)
- [refresh.ts:515–540](lib/parcels/refresh.ts#L515)

The release claim checks `holdUncontested`. The shared `holdBinding` used at confirmation checks mismatch and exclusive ownership, but omits unresolved conflicts.

The equivalent registration predicate has no production enforcement.

**Failure scenario**

1. A release is dispatched for stored Amphora order A.
2. A conflicting observation is recorded for that hold while the request is outstanding.
3. A subsequent provider response or reconciliation identifies A as `CANCELLED`.
4. `holdBinding` sees neither a different stored ID nor another owner.
5. The effect can mark the hold released despite outstanding contradictory evidence.

There is another gap in the handling of contradictory answers. A release dispatch detecting a conflict returns `ambiguous` at [amphoraReserveRelease.ts:115–118](lib/lifecycle/providers/amphoraReserveRelease.ts#L115) and [133](lib/lifecycle/providers/amphoraReserveRelease.ts#L133). The engine performs another read. If that read differs, the original contradiction can be lost.

**Root fix:** Make the provider binding, exclusive ownership and unresolved-conflict checks one authoritative predicate applied at claim, observation, confirmation, adoption and release. Return contradictory evidence as a typed outcome that the engine persists directly.

An observed conflict must have its own durable disposition before the affected owner can advance.

---

## P1 — Wrong behaviour and cutover blockers

### A5. An Amphora approval can be confirmed without evidence of the requested approval

**PATCH · D6-A**

Evidence:

- [amphoraApprove.ts:68–71](lib/lifecycle/providers/amphoraApprove.ts#L68)
- [amphoraApprove.ts:275–310](lib/lifecycle/providers/amphoraApprove.ts#L275)
- [amphoraApprove.ts:337–350](lib/lifecycle/providers/amphoraApprove.ts#L337)
- [resolveEffect.ts:133–141](lib/lifecycle/resolveEffect.ts#L133)
- [effects.ts:1416–1429](lib/lifecycle/effects.ts#L1416)

The reconciliation path checks the returned ID and approval evidence. The carrier-bearing successful dispatch instead confirms using `request.returnId` regardless of whether the response contains that ID, the requested carrier number or an approved status.

The provider also has no `adopt` implementation. The generic adoption fallback accepts the operator's external ID.

**Failure scenario:** A SELF approval returns a successful HTTP response containing a pending record or a different carrier number. The effect confirms and inserts `tracking-confirmed`. The customer receives confirmation that their number was pinned when available provider evidence says otherwise.

An erroneous operator confirmation of an unknown approval reaches the same consequence.

**Root fix:** Use the provider-specific approval validator for every confirmation source, including successful dispatch and operator adoption. A response without sufficient evidence needs validated read-back. An operator decision must be checked against the frozen return, attempt and requested approval.

---

### A6. The runbook cannot execute its documented residual-approval sequence

**PATCH · R2-1, D1-A, R2-12**

There are two distinct defects.

**A6a. The documented command fails immediately.**

[runbook.ts:204–209](lib/cutover/runbook.ts#L204) invokes:

```sh
scripts/reconcile-legacy.ts --population residual-census --by <name> --write
```

[reconcile-legacy.ts:127–129](scripts/reconcile-legacy.ts#L127) requires `--out`.

The script also returns immediately from the census branch at [385–399](scripts/reconcile-legacy.ts#L385), before the approval-file handling at [484–526](scripts/reconcile-legacy.ts#L484). The subsequent approval invocation needs its own executable step and correctly selected population.

**A6b. Residual approval creates a submission after payment ownership has already been certified.**

Evidence:

- [runbook.ts:164–182](lib/cutover/runbook.ts#L164), [204–209](lib/cutover/runbook.ts#L204)
- [legacy.ts:177–189](lib/settlement/legacy.ts#L177)
- [legacyTerms.ts:189–199](lib/settlement/legacyTerms.ts#L189)
- [submissionStates.ts:129–132](lib/submissionStates.ts#L129)
- [cutover.ts:699–719](lib/parcels/cutover.ts#L699)

A residual approval creates an accepted legacy submission. Its insert does not establish `payment_id` or `payment_provenance`.

Postcondition j requires an accepted submission to have a payment or an explicit free decision. The binding phase has already ended.

**Failure scenario:** The rehearsal contains one residual requiring an actual approved payout. The approval creates its accepted submission. Final postconditions fail because that new submission has no payment decision.

The residual test at [cutoverRegistrations.test.ts:694–718](tests/cutoverRegistrations.test.ts#L694) exercises the no-payment-decided disposition. That does not prove the approved branch.

**Root fix:** Complete the dependency graph, including the actual CLI argument contract and payment ownership for every residual submission created after the first binding phase. Establish the correct evidenced payment decision when creating it, or explicitly run the binding authority after the last submission writer.

The integration test must invoke the actual commands through their argument parsers and exercise an approved residual.

---

### A7. The regenerated census sheet does not preserve stable parcel-decision identity

**PATCH · D1-A, D11-A, hard rule 4**

Evidence:

- [ops.ts:145–185](lib/parcels/ops.ts#L145)
- [ops.ts:270–276](lib/parcels/ops.ts#L270)
- [ops.ts:380–405](lib/parcels/ops.ts#L380)
- [registration-ops.ts:169–177](scripts/registration-ops.ts#L169)
- [cutover.ts:740–747](lib/parcels/cutover.ts#L740)

The sheet derives suggestions from order ID and row position. The later decision lookup uses:

```sql
payload @> ...
AND evidence ->> 'sheetParcel' = ...
```

The binding phase regenerates the sheet from evidence. It does not round-trip the actual recorded decision and registration IDs.

**Failure scenario**

An order has several Shopify returns and two physical parcels. The operator groups them manually and records the decisions. The later generated sheet reconstructs suggestions from evidence ordering, losing the operator's grouping.

Binding can refuse the parcel, or a subset payload can match a larger recorded JSON array through containment. Individual refusal results are printed without necessarily producing a nonzero exit.

Historical mapped notification rows left unbound are listed as nonblocking ops items. They can consequently lose their intended duplicate suppression.

**Root fix:** Once decisions exist, export their stable IDs, recorded membership and registration IDs. Bind by those IDs with exact membership validation. Preserve an explicit audited decision for each mapped historical notification that cannot be bound. Make the CLI fail on unresolved required bindings.

---

### A8. Collection can target an Amphora order contradicted by its own read-back

**PATCH · D5-A, D6-A, D7-A**

Evidence:

- [collection/cutover.ts:145–165](lib/collection/cutover.ts#L145)
- [collection/cutover.ts:208–221](lib/collection/cutover.ts#L208)
- [refresh.ts:528–534](lib/parcels/refresh.ts#L528)
- [amphoraPickup.ts:125–147](lib/lifecycle/providers/amphoraPickup.ts#L125)
- [amphora.ts:307–310](lib/server/amphora.ts#L307)

The collection census prefers the stored `amphora_order_id` whenever present. It does not compare it with `back.order_id`.

It then constructs a partial `ListedReturn` using the chosen order ID:

```ts
record: {
  id: entry.amphoraReturnId,
  internal_status: entry.amphoraStatus,
  order_id: entry.amphoraOrderId,
} as ListedReturn
```

That can replace the provider's actual observation with the stored value before persistence.

**Failure scenario:** A registration stores order A. Amphora's current return read names order B. The census carries A forward, its apply passes the target check, and recovery can open or update a ticket on A.

Separately, a successful `tickets/get` response with no `tickets` field becomes `[]`. The pickup executor can interpret a malformed response as proof that no ticket exists and call `tickets/create`.

**Root fix:** Preserve and validate the actual provider response through census and application. Compare each stored target identifier against the observed identifier. Record disagreements as conflicts. Validate ticket-list cardinality and shape before deciding whether to create or update a ticket.

The collection planning/activation separation itself is correct.

---

### A9. Recovery can indefinitely starve later unplanned effects

**PATCH · D4-A, D6-A**

Evidence:

- [recovery.ts:280–303](lib/lifecycle/recovery.ts#L280)
- [recovery.ts:361–385](lib/lifecycle/recovery.ts#L361)
- [effects.ts:917–924](lib/lifecycle/effects.ts#L917)
- [observe.ts:122–134](lib/stockHolds/observe.ts#L122), [267–281](lib/stockHolds/observe.ts#L267)

Unplanned recovery repeatedly selects the oldest eligible effects using `ORDER BY created_at, id LIMIT 50`. It does not advance a durable scan position or record that a still-dispatched effect was examined.

An incomplete read can keep a row `dispatched` indefinitely.

**Failure scenario:** Fifty older effects continually receive incomplete answers, have unavailable provider configuration or await confirmation. Each cron selects the same fifty. Effect 51, potentially a cancellation email, stock release or collection ask, may never execute.

The hold observer has a comparable fixed-prefix selection.

**Root fix:** Give pending recovery work durable, fair selection state. Reuse the planned lifecycle's checked-at rotation where appropriate, or maintain an explicit durable scan position. Preserve the send fence and effect identity.

The correctness requirement is eventual examination of every eligible item, independently of whether earlier items become resolvable.

---

### A10. Route budgets do not bound all work or guarantee durable evidence reporting

**PATCH · R2-8, D8-A**

Evidence:

- [routeBudgets.ts:42–92](lib/routeBudgets.ts#L42)
- [receiptShortfallSweep.ts:128–148](lib/server/receiptShortfallSweep.ts#L128), [235–269](lib/server/receiptShortfallSweep.ts#L235)
- [amphora-sync/route.ts:79–97](app/api/cron/amphora-sync/route.ts#L79)
- [dispatch.ts:103–120](lib/lifecycle/dispatch.ts#L103)
- [methodChange/payment.ts:140](lib/methodChange/payment.ts#L140), [529–534](lib/methodChange/payment.ts#L529)
- [settlement/recovery.ts:72–103](lib/settlement/recovery.ts#L72)

The central budget table and provider timeout classifier are useful. Several nested calls escape them.

| Path | Gap |
|---|---|
| Receipt sweep | Starts all parcel effects and reads every parcel's lines before checking the remaining decision budget. |
| Amphora sync | Starts all inserted effects after exhausting the work budget. |
| Pay-link reconciliation | Retrieves Stripe sessions with the deadline, but creates unattached sessions without passing that deadline. |
| Settlement recovery | Checks the deadline before entering admission, then passes `undefined` for the admission budget. |
| Registration persistence | A thrown write in a later page can return a generic 500 before earlier committed work is summarized and alerted. |

**Failure scenario:** The refresh commits many parcel notifications near the deadline. Sequential Workflow starts consume the remaining runtime. Vercel terminates the route before it reports committed work and queues its evidence-health alert.

Durability of inserted effects helps recovery, but the route has failed its evidence contract.

**Root fix:** Propagate the same deadline through nested provider calls and Workflow starts. Establish bounded batches for database work. Stop starting additional executors when the budget ends, leaving already durable work to recovery. Finalize the evidence report from accumulated outcomes on every controlled exit.

The current route-budget tests mostly establish configuration and arithmetic. They do not prove end-to-end execution under a large backlog.

---

### A11. The pre-arm report can forecast the wrong production cap

**PATCH · R2-9, R2-13, D9-A**

Evidence:

- [runbook.ts:240–245](lib/cutover/runbook.ts#L240)
- [runbook.ts:257–264](lib/cutover/runbook.ts#L257)
- [f4-prearm-report.ts:28–34](scripts/f4-prearm-report.ts#L28)
- [autoApproveConfig.ts:26–38](lib/server/autoApproveConfig.ts#L26)

The report reads its local environment. The runbook sets production's F4 cap to five later.

**Failure scenario:** The pre-arm CLI inherits main's 25 or its default of 25. It signs off reachability of 25 submissions. The deployed F4 runs with five. The approved report and the activated execution contract differ.

The inverse configuration mismatch is more dangerous.

**Root fix:** Establish and record the intended F4 configuration before generating the pre-arm report. Verify the deployed configuration against that same record before resume. Changing the configuration invalidates the forecast.

Five is the correct approved setting.

---

### A12. The activation inventory omits executable investigation communications

**PATCH · R2-5, D4-A**

Evidence:

- [activation.ts:82–191](lib/cutover/activation.ts#L82)
- [receiptShortfallSweep.ts:244–265](lib/server/receiptShortfallSweep.ts#L244)
- [receipt.ts:575–584](lib/parcels/receipt.ts#L575)
- [unconfirmed.ts:23–38](lib/collection/unconfirmed.ts#L23)

The activation inventory includes queued alerts and open shortfalls. The receipt sweep separately selects open parcel investigations and generates their due alerts.

An open investigation that has not yet produced an `ops_alerts` row is absent from the inventory.

The unconfirmed-collection alert producer has a similar distinction between its source and the eventual outbox row.

**Failure scenario:** Final activation inventory passes. The first sweep reads an existing investigation, advances its escalation state and sends a communication that no signed record explicitly accounted for.

This is operational communication exposure, not a demonstrated duplicate payout.

**Root fix:** Inventory the native executable populations of the alert producers, including open investigations and outstanding collection chases. Share their actual selection predicates, or use documented supersets with stable source IDs.

The test at [activationInventory.test.ts:65](tests/activationInventory.test.ts#L65) checks consistency between declared inventories. A missing producer absent from both lists can escape that test.

---

### A13. Dry reachability can disagree with armed admission on unchanged evidence

**PATCH · M3, R2-3, D3-A, D9-A**

Evidence:

- [receipt.ts:415–433](lib/parcels/receipt.ts#L415)
- [autoApproveGate.ts:163–167](lib/autoApproveGate.ts#L163)
- [autoApprove.ts:453–499](lib/settlement/autoApprove.ts#L453)
- [ledger.ts:472–477](lib/settlement/ledger.ts#L472)
- [prearm.ts:161–167](lib/cutover/prearm.ts#L161)

The gate's stored-dispute set contains `terminal_conflict` and `provider_status`.

The commit also blocks open `status_exception` investigations.

This produces a concrete disagreement without concurrent modification.

**Failure scenario, cap = 1**

1. A previous incident created an unresolved `status_exception` investigation on A.
2. Amphora subsequently reports a healthy finished parcel. The registration exception field is cleared.
3. A still has its unresolved investigation.
4. Dry preparation evaluates A as ready and marks B beyond the cap.
5. Armed admission rejects A through `observationStillHolds`.
6. B can consume the available slot.

The report has forecast a different submission.

The broader issue is that dry counts every `ready` preparation without evaluating all already-known authorization predicates of the expanded admission. Commit-time uncertainty should cover facts that can change after preparation.

**Root fix:** Define the complete read-side admission authority once, including open disputes and the expanded line set. Use that authority in dry preparation and revalidate the same conditions under the armed locks.

Add a parity test with an unresolved investigation, cleared current exception and two candidates competing for the final slot.

---

## P2 — Hygiene and documentation

| Finding | Evidence | Judgement and root fix |
|---|---|---|
| Old `decide` semantics remain in documentation | [ops.ts:78–100](lib/parcels/ops.ts#L78), [backfill-amphora-return-ids.ts:4–13](scripts/backfill-amphora-return-ids.ts#L4) | PATCH. Describe decision, historical import, live recording and binding accurately. |
| Sync reports a lower bound as an exact unattempted population | [amphora-sync/route.ts:85–86](app/api/cron/amphora-sync/route.ts#L85), [evidenceHealth.ts:195](lib/evidenceHealth.ts#L195) | PATCH. Represent complete counts or explicit truncation and remaining unknown work. |
| Whitespace gate fails | `app/api/webhooks/amphora/route.ts:163`, `lib/cutover/prearm.ts:355`, `lib/server/amphoraReturnOf.ts:117`, `lib/server/submissionScope.ts:883`, `tests/legacyParcel.test.ts:306` | PATCH. Remove trailing blank lines. `git diff --check 0e671df..HEAD` reports all five. |
| Full acceptance gate remains open | Supplied B7 result | One timeout failure and two build-dependent skips. Complete the static boundary and manifest checks against the actual build. |

---

## Money, orders and email paths that held up

I found no demonstrated duplicate payment in these specific mechanisms.

### Settlement execution — FOUNDATION

- [ledger.ts:623–640](lib/settlement/ledger.ts#L623) records actual inserted operation IDs with the admission.
- [run.ts:125–147](lib/settlement/run.ts#L125) checks coverage before dispatch and returns an unsent claim when the budget expires.
- [run.ts:383–396](lib/settlement/run.ts#L383) refuses an automatic repeat of an uncertain exchange order and bounds root-refund replay.
- [ledger.ts:1137–1138](lib/settlement/ledger.ts#L1137) prevents exchange-order claims while stock holds remain unreleased.

These mechanisms are sound in isolation. A2 and A3 affect the authorities they consume.

### Stripe refund obligation — FOUNDATION

- [refundLedger.ts:114–141](lib/payments/refundLedger.ts#L114) ties the conditional refund to the cancellation outcome.
- [refundLedger.ts:290–303](lib/payments/refundLedger.ts#L290) claims the payment obligation conditionally.
- [refundPayment.ts:128–141](lib/server/refundPayment.ts#L128) uses payment-based Stripe idempotency.
- [refundLedger.ts:462–475](lib/payments/refundLedger.ts#L462) fences operator redispatch.

This is the correct ownership model for refunds shared between cancellation entry points.

### Manual dry and unarmed execution — FOUNDATION

[autoApproveCapabilities.ts:144–156](lib/settlement/autoApproveCapabilities.ts#L144) gives manual dry only the read capability. The write capability is lazily constructed exclusively for armed execution.

[auto-approve/route.ts:51–85](app/api/cron/auto-approve/route.ts#L51) guards configuration and provider-failure alerts. [autoApprove.ts:323–329](lib/settlement/autoApprove.ts#L323) excludes manual dry from health alerts.

My conclusion:

- **Manual dry:** No business database write, investigation, outbox enqueue or external dispatch found in the reviewed execution path, including the explicit exception branches.
- **Unarmed:** No settlement or business-effect writer found. It deliberately retains operational alerts, which can write the outbox. That is the approved M2/D3-A contract.

The dry forecast's accuracy is a separate issue covered by A1 and A13.

### Language and command ownership — FOUNDATION

- [0030_email_language_and_command_payload.sql:61–114](drizzle/0030_email_language_and_command_payload.sql#L61)
- [submissionScope.ts:168](lib/server/submissionScope.ts#L168)
- [notify.ts:191](lib/lifecycle/providers/notify.ts#L191)
- [parcelNotify.ts:172–182](lib/lifecycle/providers/parcelNotify.ts#L172)
- [shipping.ts:308](lib/server/shipping.ts#L308)
- [payments.ts:128](lib/server/payments.ts#L128)
- [methodChange/payment.ts:74–76](lib/methodChange/payment.ts#L74)
- [submitReturn.ts:161–221](lib/server/handlers/customer/submitReturn.ts#L161)

The submission and registration have distinct immutable language authorities. Ordinary replay compares the persisted command request before the window check, and the competing-insert path rereads the winner.

The historical notification-binding weakness in A7 affects delivery suppression, not language selection.

---

## Migration assessment — 0017 through 0033

**The SQL ordering is substantially coherent. The complete operational sequence is not yet proven executable.**

| Migration | Static assessment | Existing-data condition |
|---|---|---|
| 0017 | FOUNDATION | Both uniqueness checks must pass. The stray gate covers holder and order-line duplicates. |
| 0018 | FOUNDATION | Historical recording must use only this schema. No premature stock or language writes. |
| 0019 | FOUNDATION | Validate only after every required open shortfall has a registration. |
| 0020 | FOUNDATION, conditional | Existing charged nonlegacy accepted rows must have consistent PaymentIntent ownership. Verify the actual backfill population in B8. |
| 0021 | FOUNDATION | Canonical-number collisions must be decided explicitly before applying the unique index. |
| 0022 | FOUNDATION | Additive lifecycle wake identity. |
| 0023 | FOUNDATION | Original submission-payment relation and its validation are correctly separated from the earlier import. |
| 0024 | FOUNDATION | Introduces the payment-refund authority before cancellation-command integration. |
| 0025 | FOUNDATION | Method-change schema follows payment ownership. |
| 0026 | FOUNDATION, conditional | Existing unfinished registration commands must be drained before application. |
| 0027 | FOUNDATION | Collection request and observation schema precede collection planning. |
| 0028 | FOUNDATION | Gateway command fencing follows the command tables. |
| 0029 | FOUNDATION | Stock-hold schema precedes the historical stock backfill. |
| 0030 | FOUNDATION, conditional | Historical language census and immutable command payload constraint fit main's pre-F4 schema. |
| 0031 | FOUNDATION for identity, PATCH for cap enforcement | Stores admission identity and membership. It lacks the shared run capacity authority described in A2. |
| 0032 | FOUNDATION for exclusivity, PATCH for conflict handling | The unique provider-order index enforces ownership. The losing writer does not reliably persist its contradiction. |
| 0033 | FOUNDATION for recorded decisions, PATCH for enforcement | Immutable conflict resolution exists. Consumers do not consistently enforce unresolved conflicts. |

The most useful integration evidence is [cutoverRegistrations.test.ts:725–815](tests/cutoverRegistrations.test.ts#L725), particularly the actual schema boundaries, stock initialization and tracking collision.

Two limits remain material:

1. Testing the migration files and calling domain functions does not prove the printed runbook commands.
2. Testing an explicitly disposed residual does not prove the approved residual path.

**I cannot certify safety on existing production rows from this static review.** That requires the planned restored-production rehearsal. The newly identified defects should be corrected before that rehearsal.

---

## Spec conformance

### R2-1 through R2-13

| Requirement | Judgement | Evidence |
|---|---|---|
| R2-1 Migration dependency boundaries | PATCH | Historical split exists. Residual payment dependency and executable commands remain incomplete. A6–A7. |
| R2-2 Admission capacity | PATCH | Stable IDs implemented. Uncertain in-flight commits remain unsafe. A2. |
| R2-3 Observation and preparation parity | PATCH | Shared preparation exists. Current count authority and known disputes diverge. A1, A13. |
| R2-4 Protected roster | FOUNDATION | [prearm.ts:198–203,223–254](lib/cutover/prearm.ts#L198), [protectedSubmissions.ts:143–167](lib/server/protectedSubmissions.ts#L143). Expected hold, manual resolution and refunded lines are checked using real preparation. |
| R2-5 Activation barrier | PATCH | Native inventory and deferred collection exist. Missing executable communications and late configuration verification remain. A11–A12. |
| R2-6 Provider identity | PATCH | Four-way correlation exists. Confirmation, adoption and operator transitions remain inconsistent. A3–A5, A8. |
| R2-7 Reader and transport | FOUNDATION for paged resources | [amphoraListing.ts:440–586](lib/server/amphoraListing.ts#L440), [amphoraTransport.ts](lib/server/amphoraTransport.ts). Shared traversal, typed failures and cursor validation are present. |
| R2-8 Typed failures | PATCH | Typed evidence exists, but count validity and final reporting are lost on some paths. A1, A10. |
| R2-9 Pre-arm reporting | PATCH | Rich report exists. Reachability can use the wrong cap and disagree on known admission predicates. A11, A13. |
| R2-10 Language and replay | FOUNDATION | D11/D12 ownership changes are present. |
| R2-11 Stray cleanup | FOUNDATION | [strayGate.ts:36–38,78–125](lib/cutover/strayGate.ts#L36) covers the all-lane census, audit and duplicate checks. |
| R2-12 Merge and acceptance tests | PATCH | B0 is present and the supplied compilation evidence is positive. The exact CLI and race acceptance proof remains incomplete. |
| R2-13 Activation verification | PATCH | Eight cron definitions are present. The cap verification is ordered after forecasting. Build, dependency and live environment verification remain outstanding. |

### M1 through M13

| Requirement | Judgement |
|---|---|
| M1 One paged Amphora reader | FOUNDATION for `/returns` and `/orders`. |
| M2 Explicit modes | FOUNDATION. |
| M3 Real dry admission | PATCH — A1, A13. |
| M4 Hand-settlement protection | FOUNDATION. |
| M5 Money-path integration | PATCH — admission capacity and stock release remain unsafe. |
| M6 Empty count | FOUNDATION classifier, PATCH authorization — A1. |
| M7 Remove obsolete readers and retain purposes | FOUNDATION for removal. The replacement report has the separate R2-9 defect. |
| M8 Email language | FOUNDATION under the approved D11 amendment. |
| M9 Portal translations | No implementation blocker identified. `/success` uses the negotiated locale and localized dates at [page.tsx:24–25,82–95,124–125](app/success/page.tsx#L24). |
| M10 Window and replay | FOUNDATION — [submitReturn.ts:190–199](lib/server/handlers/customer/submitReturn.ts#L190), [lookup.ts:105–109](lib/server/handlers/lookup.ts#L105), [submissionStates.ts:142–149](lib/submissionStates.ts#L142). |
| M11 Main-only stray command | FOUNDATION. Execution remains a production operator step. |
| M12 Lockfile | FOUNDATION by static comparison. The diff from `391379f` adds the five expected dependency entries without an observed F4 version replacement. `npm ci` and `npm ls` were not independently rerun. |
| M13 Acceptance coverage | PATCH — the new cases do not establish the failure transitions identified above. |

### Santi's D1–D12 decisions, option A

| Decision | Judgement | Remaining issue |
|---|---|---|
| D1 | PATCH | A6, A7. Historical import and residual approval do not form a complete executable graph. |
| D2 | PATCH | A2. Commit identity exists, but run capacity is insufficiently serialized. |
| D3 | PATCH | A1, A13. Read-only capabilities are sound. Authorization parity is incomplete. |
| D4 | PATCH | A9, A12. Inventory and recovery completeness. |
| D5 | FOUNDATION for deferred dispatch, PATCH for verification | Collection apply does not start Workflow. Target consistency and complete postconditions still need work. A8. |
| D6 | PATCH | A3–A5 and A8. |
| D7 | PATCH | The paged readers are sound. Ticket response validation remains incomplete. A8. |
| D8 | PATCH | A10. End-to-end budget and reporting contract. |
| D9 | PATCH | A1, A11, A13. Evidence and reachability can be overstated. |
| D10 | FOUNDATION | Full historical identity census and migration duplicate checks are present. |
| D11 | FOUNDATION | Immutable submission and registration languages, historical basis and delayed delivery ownership. |
| D12 | FOUNDATION | Stored canonical request, replay comparison, concurrent winner handling and discarded-proposal access policy. |

---

## Phase A verdict and per-mechanism judgement

| Mechanism | Judgement |
|---|---|
| Non-interactive Neon transactions | FOUNDATION |
| Settlement operation identity and dispatch | FOUNDATION |
| Admission record identity | FOUNDATION |
| Per-run admission capacity | **PATCH** |
| Current receipt authorization | **PATCH** |
| Manual dry capability isolation | FOUNDATION |
| Unarmed operational alerts | FOUNDATION |
| Dry reachability | **PATCH** |
| Protected operator roster | FOUNDATION |
| Stripe refund ownership and claim | FOUNDATION |
| Exchange order uncertain-send recovery | FOUNDATION |
| Lifecycle effect claims and send fence | FOUNDATION |
| Workflow start-hook identity | FOUNDATION |
| Recovery fairness | **PATCH** |
| Amphora paged reads | FOUNDATION |
| Provider identity through adoption and outcome | **PATCH** |
| Stock hold creation and release planning | FOUNDATION |
| Operator termination of stock holds | **PATCH** |
| Collection deferred execution | FOUNDATION |
| Collection target and ticket authorization | **PATCH** |
| Submission and parcel email language | FOUNDATION |
| Historical notification ownership | **PATCH** |
| Command replay and return window | FOUNDATION |
| Migration file ordering | FOUNDATION, conditional |
| Executable historical cutover | **PATCH** |
| Activation inventory | **PATCH** |
| End-to-end execution budgets | **PATCH** |
| Acceptance evidence | **PATCH** |

**Phase A: NOT READY FOR REHEARSAL.**

---

# 3. Phase B — Coordinator's notes

## 1. `registrationUncontested` has no production consumer

**Agree. Independently identified in A4. P0 for the combined ownership mechanism.**

[amphoraIdentity.ts:216–217](lib/server/amphoraIdentity.ts#L216) defines the predicate. Its production consumers are absent.

The unknown create effect provides a local stopping condition. It does not establish a registration-wide invariant for refreshes, operator decisions, continuing observation or later adoption.

The same omission affects hold confirmation, where the claim and outcome use different predicates.

D6-A requires the invariant to survive every transition. The current implementation does not.

## 2. Incomplete re-entry remains `dispatched`

**Agree with the state transition. Disagree that recovery is guaranteed.**

The state transition is appropriate. An incomplete provider read establishes neither success nor absence.

The production paths are:

| Effect | Recovery eligibility |
|---|---|
| Planned | `lifecycleCandidates` includes dispatched planned effects at [recovery.ts:114–145](lib/lifecycle/recovery.ts#L114). An ended generation can advance at lines 248–259. |
| Unplanned | Selected after the 30-minute send fence at [recovery.ts:381](lib/lifecycle/recovery.ts#L381). |
| Awaiting stock-release confirmation | The stock observer can re-enter earlier through [observe.ts:267–281](lib/stockHolds/observe.ts#L267). |

`resultStops` explicitly ends the current workflow on `dispatched` at [lanes.ts:141–145](lib/lifecycle/lanes.ts#L141).

Vercel Workflow will not automatically retry a successfully returned domain result. Recovery must therefore own the next read.

The fixed-prefix starvation defect in A9 prevents a general eventual-recovery guarantee. Preserve the dispatched state and repair recovery selection.

## 3. Concurrent holds binding the same Amphora ID

**Agree with the observation. Disagree that the current handling is sufficient. P1.**

The unique index at [0032:48–49](drizzle/0032_provider_identity.sql#L48) correctly prevents two owners.

The test at [stockHoldIdentityRaces.test.ts:85–96](tests/stockHoldIdentityRaces.test.ts#L85) explicitly accepts either a no-op or a unique-index exception from the loser. It proves exclusivity. It does not prove durable `taken` evidence.

There are also observation paths where the initial owners map becomes stale and the guarded update simply affects zero rows.

Under D6-A the losing observation must become a recorded contradiction. Relying on another invocation to recreate the evidence violates the approved contract.

**Root fix:** Serialize ownership arbitration by the provider resource and immutable provider ID, or use an explicit provider ownership relation with atomic claim-or-conflict semantics. Keep the unique constraint as the final database invariant.

## 4. Amphora-sync's unattempted count is a lower bound

**Agree. P2 for the count itself, P1 for the broader evidence-reporting defect.**

[amphora-sync/route.ts:86](app/api/cron/amphora-sync/route.ts#L86) fetches only the next selection.

[evidenceHealth.ts:195](lib/evidenceHealth.ts#L195) renders its length as the number of parcels not reached.

For example, three remaining pages may be represented by one page's worth of IDs.

The incomplete status generally survives, so this alone does not authorize a false payout. It misstates the backlog and fails the requested evidence accounting.

Use an exact remaining population count with a bounded ID sample, or explicitly represent a lower bound and truncation. Also preserve already-committed work on the exception path identified in A10.

## 5. `registration-ops decide` no longer records or binds

**Partially agree.**

The active runbook correctly separates the principal phases:

- Decision at [runbook.ts:131–137](lib/cutover/runbook.ts#L131).
- Historical recording at [141–147](lib/cutover/runbook.ts#L141).
- Payment and notification binding at [175–180](lib/cutover/runbook.ts#L175).

Stale descriptions remain at:

- [ops.ts:78](lib/parcels/ops.ts#L78)
- [ops.ts:100](lib/parcels/ops.ts#L100)
- [backfill-amphora-return-ids.ts:4–13](scripts/backfill-amphora-return-ids.ts#L4)

The more serious issue is that the separated binding stage reconstructs the sheet without preserving recorded parcel identity. A7 needs fixing even after the comments are corrected.

## 6. Dry evaluates all candidates and marks `capReached`

**The iteration choice is correct. The resulting forecast is not yet reliable.**

Evaluating beyond the cap is required to expose prospective reachability. Armed correctly stops attempting further admissions once its capacity is exhausted.

The disagreements come from other mechanisms:

1. An unresolved `status_exception` investigation is visible to the commit and omitted from the dry gate. A13 gives a deterministic counterexample.
2. Uncertain transaction handling can exceed the cap. A2.
3. A fresh unreadable count can leave both modes making the same unsafe decision. A1.
4. The pre-arm script can evaluate a different cap from the production deployment. A11.
5. Changes in receipt capacity, ownership or observation versions between preparation and commit remain genuine transaction-dependent uncertainty. The report should keep exposing these.

The correct fix is shared authorization for known evidence plus durable run-capacity ownership. Stopping dry at the cap would conceal useful information.

## 7. Production is armed at 25. Is five correct, and can main still run?

**Five is correct for initial F4 activation.**

M14 explicitly changes the unit from lines to admitted submissions and selects five for the initial F4 runs. See the [approved plan:127–129](docs/superpowers/plans/2026-12-16-f4-merge-main.md#L127).

I treat the current production setting of 25 and armed status as supplied production context. I did not independently query Vercel.

**The cutover is unsafe while a main writer can still run.** That includes the armed main auto-approval cron.

The existing runbook recognizes this at [runbook.ts:81–86](lib/cutover/runbook.ts#L81). Main's auto-approval route declares a 300-second duration. Pausing new traffic alone does not establish that an existing invocation has finished.

The safe ordering is:

1. Pause and establish the complete writer drain before the stray command or migration.
2. Verify the webhook, script, preview and already-running function exclusions.
3. Establish the intended F4 production settings, including cap five, before forecasting.
4. Complete the corrected import, historical ownership and activation gates.
5. Deploy the exact reviewed build while still paused.
6. Verify the effective deployed settings and repeat the activation inventory after the last authorized writer.
7. Resume only with Santi's production authorization.

There is no need to introduce another execution flag. The approved pause-and-drain barrier is the correct mechanism when its operational conditions are actually established.

---

## 4. Required proof before B8

I would require these regression cases in the corrective round.

| Priority | Required test |
|---|---|
| P0 | Stored positive receipt followed by an unreadable finished count cannot admit unreserved goods, in either mode. |
| P0 | Two PostgreSQL connections, an acknowledgement lost before commit visibility, cap one, and exactly one committed admission. |
| P0 | `nothing-at-amphora` and `cancelled-by-hand` racing an outstanding reserve cannot orphan a reservation or unblock an exchange prematurely. |
| P0 | A conflict recorded after claim prevents confirmation, adoption, status movement and release until explicitly resolved. |
| P1 | Wrong-ID, pending and wrong-carrier successful approval responses cannot produce tracking confirmation. |
| P1 | Execute the printed cutover commands with an approved residual, historical paid submissions and a manually grouped multi-parcel order. |
| P1 | Stored Amphora order A versus freshly observed B refuses collection planning. |
| P1 | Fifty permanently incomplete recoveries cannot prevent effect 51 from being examined. |
| P1 | An open investigation without an outbox row appears in activation inventory. |
| P1 | Dry and armed agree on the final available slot with a cleared current incident and an unresolved historical investigation. |
| P1 | Deadline exhaustion during persistence, Workflow starts and Stripe link creation produces truthful durable evidence. |
| P1 | The pre-arm configuration and the activated deployment configuration identify the same cap and settings. |

Then complete the full suite, build-dependent manifest checks, dependency verification and the approved restored-production Neon rehearsal.

**Final recommendation — keep the branch unmerged and unactivated. Correct the P0 and P1 mechanisms before B8.** The approved architecture remains viable. The principal remaining work is enforcing its existing ownership and evidence contracts consistently across all writers.
