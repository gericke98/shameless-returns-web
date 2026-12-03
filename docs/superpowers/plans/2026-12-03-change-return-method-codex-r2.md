**REVISE.** REV 2 closes **4 of 9** round-1 findings. **5 remain OPEN**, with **2 new P1s**.

Verified a clean `feat/f4-track17` at `ba0a053d4ca367fa0d3a68e05c37b8cc4e9e7938`. All supplied inputs opened; none remain unavailable. Repository `.claude/skills/` is absent. I read the installed official Workflow skill, bundled hook documentation, and local Amphora API specification. No network, writes, or tests. S1–S3 remain binding.

Plan references below mean the supplied [cm-plan.md](/private/tmp/claude-501/-Users-santiagogerickeparga-Proyectos-1-Shameless-shameless-returns-web/f2992579-7a09-4405-bd87-6f01d68751bf/scratchpad/cm-plan.md).

| R1 finding | Verdict | Mechanism assessment against REV 2 |
|---|---|---|
| #1 Old settlement money | **CLOSED** | **FOUNDATION:** atomic agreement rewrite plus `admission_seq` advance, `cm-plan.md:90–95`, fences [ledger.ts:405](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/ledger.ts:405). |
| #2 Payment ownership | **OPEN — P1** | Ownership relation is foundational; backfill plus a command-local assertion leaves adoption incomplete. **PATCH** as specified. |
| #3 Paid but ineligible | **OPEN — P1** | Session reconciliation and durable disposition are foundational; the refund’s executable ownership remains unspecified. **PATCH** as specified. |
| #4 Credit versus cash | **CLOSED** | **FOUNDATION:** compare Stripe obligations, `cm-plan.md:117–120`, matching [agreement.ts:85](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/agreement.ts:85). |
| #5 False booking claims | **OPEN — P1** | Explicit confirmation state is foundational; carrier/tracking → dated collection remains a **PATCH** inference. |
| #6 Unreachable eligibility | **CLOSED** | **FOUNDATION:** accepted-state predicate and `attemptDispatched`, `cm-plan.md:132–134`; consistent with [shopifyReturn.ts:419](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/shopifyReturn.ts:419). |
| #7 SELF wake recovery | **OPEN — P2** | Durable delivery progress is foundational; restricting recovery to the `committed` stage leaves another gap. **PATCH** as specified. |
| #8 Physical ownership | **OPEN — P2** | Frozen physical IDs are **FOUNDATION**; using a return ID as a ticket target conflates identifier domains. **PATCH** as specified. |
| #9 SELF notices/refusals | **CLOSED** | **FOUNDATION:** atomic supersession, explicit ordering against claimed instructions, and persisted refusals, `cm-plan.md:148–152`. Existing [effectStates.ts:13](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effectStates.ts:13) already supports terminal supersession. |

The remaining findings require these concrete changes:

1. **P1 — R1 #2 OPEN: make the payment relation authoritative for every writer.**  
   `cm-plan.md:98–106` specifies backfilling existing original payments and adding change payments, but omits updating ordinary paid acceptance and later payment binding. Those still write only `return_submissions.payment_id`: [submissionScope.ts:352](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:352), [cutover.ts:374](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/cutover.ts:374). After migration, a new paid SELF return can therefore lack its original row in the supposedly authoritative set; cancellation can miss that payment.

   **Change:** explicitly migrate every payment-binding writer and both shared-payment checks to `submission_payments`, atomically with acceptance/binding. Preserve order-scoped ownership constraints. Specify the replacement invariant precisely: `provenance='free'` is not the existing free-payment field—see [schema.ts:341](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/db/schema.ts:341) and `payment_provenance` at line 361. Test a submission created **after** migration, then topped up and cancelled.

2. **P1 — R1 #3 OPEN: the paid-after-cancellation refund has no executable owner.**  
   `cm-plan.md:110–113` creates a refund effect when payment succeeds after eligibility is lost. If cancellation already finished, a shipment-owned refund cannot run: [effects.ts:521](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effects.ts:521) requires lifecycle dispatch eligibility or the specific cancellation notice; [recovery.ts:318](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/recovery.ts:318) applies the same restriction. A registration-owned effect is likewise unavailable once the parcel is cancelled.

   **Change:** define a **payment-owned refund obligation and executor**, independently recoverable after submission cancellation, failure, or registration supersession. Reuse `payment-refund:<payment id>` across all planners. Test cancellation completing before the paid webhook arrives, then a crash before refund dispatch.

3. **P1 — R1 #5 OPEN: carrier and tracking do not confirm the collection date.**  
   `cm-plan.md:125–128` still lets refresh confirm a dated pickup from carrier/tracking alone. The local API’s [Return schema:3067](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/docs/amphora/company-api.yaml:3067) supplies tracking fields, not an agreed pickup date. Eleanor’s [record:15](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/memory/project_310741_eleanor_rebooked.md:15) demonstrates the exact failure: tracking existed, the collection email was sent, and the label was actually for drop-off.

   **Change:** refresh records carrier assignment only. Allow dated booking confirmation from explicit Amphora evidence confirming **collection and date**, bound to the frozen target; the proposed operator confirmation can provide that. Never populate `confirmed_date` from `requested_date` merely because tracking appeared.

4. **P2 — R1 #7 OPEN: wake recovery must survive command-stage advancement.**  
   `cm-plan.md:137–138` selects “committed changes,” but `cm-plan.md:124` advances them to `approved`, `ticket_sent`, and beyond. C4 starts effect dispatch **before** waking (`cm-plan.md:46–47`). Approval can therefore advance the command, followed by a crash before wake; a literal `state='committed'` recovery query misses it, leaving the old SELF run waiting.

   **Change:** create the wake obligation atomically at commit, keyed by change ID, and recover every undelivered obligation regardless of subsequent command stage. Extend the hook payload with explicit method-change identity. Test approval confirmation followed by a crash before wake—not only a crash immediately after C4.

5. **P2 — R1 #8 OPEN: tickets require the owning order ID, not the return ID.**  
   `cm-plan.md:145` says both providers address Amphora by frozen return ID only. Approval supports that; ticket creation does not. [TicketCreateInput:3345](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/docs/amphora/company-api.yaml:3345) requires an order reference. The repository explicitly documents that `RET …` return IDs differ from their `order_id`: [amphora.ts:109](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/amphora.ts:109). Passing `RET …` can refuse ticket creation after approval already succeeded.

   **Change:** freeze the return’s explicit owning Amphora order ID separately. Use that for ticket lookup/create, then persist and reuse the exact returned ticket ID. Keep the frozen return ID as the return being discussed. Test a `RET …` return belonging to an `SHP …` order.

Two new findings:

6. **P1 — NEW, PATCH: a duplicate paid delivery can refund a successfully committed change.**  
   `cm-plan.md:110–112` says a valid paid session either commits after rechecking C2 or becomes `refused_after_payment`. After the first successful delivery, C2 necessarily fails because the lane is now AMPHORA. A second webhook—or concurrent reconciliation—can therefore turn success into refusal and refund the top-up. Stripe charge idempotency does not prevent this state-transition error. Existing acceptance explicitly returns a duplicate outcome: [submissionScope.ts:430](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:430).

   **Change:** one shared payment-application function must lock the command and distinguish first application from an already-applied payment. Only the first application decides commit versus paid refusal; duplicates return the stored disposition without reevaluating eligibility or creating refunds. Test sequential redelivery and concurrent webhook/reconcile.

7. **P1 — NEW, PATCH: claim-time membership checks do not exclude conflicting physical commands in flight.**  
   `cm-plan.md:142–146` checks the target at claim, but the engine commits that claim before calling Amphora: [effects.ts:936](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effects.ts:936), dispatch at line 944. Meanwhile, reissue can move the shipment without checking dispatched effects ([ops.ts:648](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:648)); registration cancellation checks settlement ownership but not an in-flight collection approval ([ops.ts:811](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:811)). A delayed claimant can approve or request pickup on the old target after reissue, or overlap cancellation.

   **Change:** define durable, registration-scoped exclusion between approve/pickup, reissue, and cancellation, with explicit command ownership. Under the shared locks, conflicting mutations must refuse while a physical send is dispatched or unresolved; release ownership from recorded outcomes or explicit resolution. Test a sender paused after claim while reissue and each cancellation path attempt to proceed.

The retained **FOUNDATION** primitives are appropriate: `buildAgreement`, settlement CAS, F4 claim/fence/outcome handling, payment-ID refund keys, the alert outbox, and Workflow’s existing `createHook`/`resumeHook`. No agent-framework replacement is needed for this deterministic operation. The open ownership, evidence, and concurrency gaps prevent **AGREE**.