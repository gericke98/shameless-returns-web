**Not ship.** Reviewed `origin/main..9bdfd5b`, including both specs and the installed Workflow 5.8.1 docs. Seven findings follow. No files were modified.

1. **Blocker — PATCH: processing ownership does not prevent another checkout for the same lines.**  
   [submissionScope.ts:77](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:77), [submissionScope.ts:210](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:210), [basket.ts:92](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/basket.ts:92).

   First payment → submission A becomes `processing` → workflow has not confirmed its rows yet → customer retries → those unconfirmed rows remain selectable → proposal B and another Stripe checkout are created. Neither proposal nor acceptance checks another submission’s ownership of the selected `productsorder_id`s. Per-submission effect deduplication cannot prevent the second charge.

   **Reproduced:** the real proposal SQL accepted two submissions covering the same row while the first was processing. Enforce exclusive line ownership transactionally when proposing/accepting; command-ID deduplication alone is insufficient.

2. **Major — PATCH: a late claimant can expose an unapplied operator confirmation as completed.**  
   [effects.ts:497](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effects.ts:497), [effects.ts:430](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effects.ts:430), [recovery.ts:94](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/recovery.ts:94).

   CORREOS Amphora create is slow → re-entry marks it `unknown` → operator confirms the existing RET ID → original claimant returns successfully. Its guarded confirmation loses to `resolved`, then `resultOf(now)` returns `confirmed` **without applying the resolution**. `amphora_return_id` remains null. The next approval refuses its missing prerequisite, and recovery excludes the now-refused submission—even though the create resolution still has `applied_at = NULL`.

   **Reproduced** with the real engine, resolver, approval prerequisite and migration. Every path returning a resolved confirmation must finish its application before downstream work proceeds.

3. **Major — PATCH: terminal outcomes can permanently lose their failure state or alert.**  
   [effects.ts:317](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effects.ts:317), [returnLifecycle.ts:55](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/workflows/returnLifecycle.ts:55), [steps.ts:123](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/steps.ts:123).

   Provider rejection commits → process dies or the run fails before `failSubmission`/`alertStopped` → recovery excludes the rejected effect. A paid Shopify refusal can remain `processing`, with no booking and no alert.

   There is another window inside `failSubmission`: `failed` commits before enqueueing its alert. If enqueue fails, the step retries, finds no processing row, and returns without ever enqueueing it. Missing-label recovery similarly excludes the submission before ensuring its separate alert exists.

   **Reproduced:** Shopify rejection persisted, no alert existed, and recovery returned no candidates. Failure state and notification obligations need the same durable boundary as the terminal effect outcome.

4. **Major — PATCH: Shopify confirmation can silently omit agreed lines and still accept the submission.**  
   [shopifyReturn.ts:218](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/shopifyReturn.ts:218), [shopifyReturn.ts:151](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/shopifyReturn.ts:151), [shopifyReturn.ts:315](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/shopifyReturn.ts:315).

   Agreement contains A+B → A’s refundable quantity becomes zero → inherited `buildReturnInput` filtering drops A → Shopify creates a return for B → missing A is only logged → the effect confirms and the submission becomes accepted. Amphora subsequently reads **both agreed lines**, while Shopify and settlement have an incomplete return.

   **Reproduced:** two agreed lines produced a one-line mutation and a confirmed outcome. Validate complete agreed quantities before dispatch and complete returned mappings before acceptance/adoption.

5. **Major — PATCH: unresolved Amphora SKUs are silently removed from the parcel.**  
   [amphoraCreate.ts:102](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/amphoraCreate.ts:102).

   A+B are agreed and confirmed in Shopify → only A’s SKU resolves → `.filter(i => i.sku)` removes B → Amphora creates/auto-approves a partial return → lifecycle records confirmation and emails the customer. The warehouse is not expecting the full agreed parcel; only an expiring console log describes the discrepancy.

   This carries forward the weakness explicitly left open in the spec. Require every agreed line’s SKU before dispatch; incomplete resolution must become a durable refusal.

6. **Major — PATCH: Correos customs and confirmation-email contents remain order-scoped.**  
   [correosLabel.ts:54](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/correosLabel.ts:54), [shipping.ts:97](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/shipping.ts:97), [notify.ts:83](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/notify.ts:83).

   A Canary Islands order contains several garments, but this submission returns only one. The new adapter passes the entire order to the SOAP builder, which declares the first five order products and their order quantities. Separately, a previous exchange on another submission can make the current refund’s email describe that exchange.

   Derive parcel contents and exchange details from this submission’s stable line IDs and agreed quantities. Whole-order reads are appropriate for address/contact data.

7. **Minor — PATCH: the two-label test does not pin the workflow stop it claims to protect.**  
   [lifecycleSteps.test.ts:113](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/tests/lifecycleSteps.test.ts:113).

   The test calls `runPlanned` for notify, checks `resultStops` separately, then asserts that Amphora approval was never called. It never invokes the workflow body. Removing the body’s handling of a `notify/refused` result leaves this test green. Add a real-body/runtime case with two labels and assert that downstream approval remains undispatched.

The following mechanisms were **FOUNDATION**, within the limits identified above:

- Atomic intent, shipment and frozen lane-plan insertion: [submissionScope.ts:206](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:206).
- Stable effect identity, guarded claims, frozen requests and transactional confirmation writes: [effects.ts:253](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effects.ts:253), [effects.ts:303](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effects.ts:303).
- Official `start({ experimental_hook })`, generation CAS, top-level start-hook ownership and one reused hook promise: [run.ts:35](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/run.ts:35), [returnLifecycle.ts:34](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/workflows/returnLifecycle.ts:34).
- Unknown/refused/not-configured transitions coupled atomically to outbox inserts; claimant-token protection and the persisted redispatch fence.
- Shared configuration readiness, absolute SELF deadlines, reminder claim guard and one-open-attempt constraint.
- Migration columns/types—including `refused`, `applied_at` and `lifecycle_checked_at`—align with their consumers. SQL-only constraints follow this repo’s manual-migration convention.
- Submit and Stripe no longer invoke the deleted inline booking pipelines. Refund-source error containment and `describeError` usage survived the rebase.

The documented F4-2/F4-3 cutover gates remain open; these are **PATCH if deployed together unchanged**, rather than additional undisclosed F4-1 findings:

- SELF tracking still requires unwritten `orders.return_submitted_at`: [submissionScope.ts:502](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:502).
- The old matcher rejects lifecycle submission UUIDs as conflicting order IDs: [amphoraReturnMatch.ts:86](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/amphoraReturnMatch.ts:86).
- Tracking/cancellation/status readers still consume order-level fields. The old SELF sweep still sends reminders, and [pinSelfTracking.ts:28](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/pinSelfTracking.ts:28) still approves outside the lifecycle.
- Exactly-once ops **inbox delivery** is not established: the inherited outbox sends before acknowledging, so a crash can cause redelivery ([opsAlertOutbox.ts:87](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/opsAlertOutbox.ts:87)). Durable queue deduplication does not remove that window.

Validation: four in-memory reproductions using production functions/SQL; TypeScript and `git diff --check` passed. I did not run artifact-producing builds or the full test suite.

No required spec or requested SDK document was unavailable. `.claude/skills/` does not exist. Production rows and live provider/Vercel behavior were not accessed, so current production uniqueness and real kill/replay behavior remain unverified.