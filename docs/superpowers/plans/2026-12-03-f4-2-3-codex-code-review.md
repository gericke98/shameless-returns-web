**NOT SHIP — 3 P1 and 4 P2 findings.**

Reviewed `9fcc07a..35f2719` as one branch. All requested inputs opened, including every commit body and superseding decisions D1–D9.

1. **P1 — PATCH: automatic admission is not bound to the facts its gate approved.**  
   [autoApprove.ts:211](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/autoApprove.ts:211), [ledger.ts:373](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/ledger.ts:373).

   The automatic gate reads stored facts, but passes no observation version into settlement. Admission rechecks receipt coverage under the registration lock without rechecking `status_exception` or fact disputes.

   **Reproduction:** real auto-approve → settlement → admission on PGlite; fake provider reads. After the gate approved stored `FINISHED`, a second real refresh observed `FINISHED_REJECTED` and committed an open `terminal_conflict`. Admission then produced:
   `admitted:1`, `held:[]`, one pending `process_refund`, with that investigation still open.

   **Concrete change:** carry explicit observation authority into automatic admission and validate it in the locked admission CAS: registration identity/version and the applicable exception/dispute predicates for the expanded admission unit. Changed authority must refuse admission before reservations or operations are written.

2. **P1 — PATCH: an absent Amphora record can authorize payment from an earlier count.**  
   [autoApprove.ts:88](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/autoApprove.ts:88).

   `absent` and `not-refreshable` are explicitly excluded from observation refusals. The gate subsequently reads the registration’s old count, status and receipt time. This bypasses F4-4a’s requirement for a successful observation in the same automatic invocation.

   **Reproduction:** seed a registration with stored coverage and an old receipt time; return no record from Amphora’s by-id read; return Shopify `OPEN`. The real automatic settlement path produced `admitted:1`, no hold, and a pending `process_refund`. `fact_version` remained unchanged.

   **Concrete change:** handle refresh outcomes exhaustively. An absent provider record must hold settlement and persist the required `no_registration_record` investigation. Neither absence nor inability to refresh may silently authorize use of old facts.

3. **P1 — PATCH: separating exceptions from status removed cancellation’s dispatch evidence.**  
   [liveReturns.ts:25](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/liveReturns.ts:25), [cancelEligibility.ts:45](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/cancelEligibility.ts:45).

   Refresh now stores `EXCEPTION*` in `status_exception`, preserving the ranked `status`. Both cancellation presentation and its locked claim inspect only `status`, although their moved-status list still includes `EXCEPTION` and `EXCEPTION_WAREHOUSE`.

   **Reproduction:** seed an accepted SELF return without an attempt; refresh it with Amphora `EXCEPTION`. PGlite stored `{status:"PENDING", status_exception:"EXCEPTION"}`. The real eligibility function returned `cancellable:true`, and the real cancellation claim returned `claimed`.

   **Concrete change:** include the separately stored exception evidence in the shared cancellation predicate and its read model. Preserve the existing blocking policy in both presentation and the locked claim before any external cancellation or refund.

4. **P2 — PATCH: payment binding assumes one submission per Shopify return, contradicting legacy reconstruction.**  
   [cutover.ts:324](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/cutover.ts:324), [legacyParcel.ts:220](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/legacyParcel.ts:220).

   Legacy reconstruction supports one submission per return × tender. Payment binding selects by Shopify return and asserts exactly one submission. A supported mixed-tender return therefore cannot receive either a paid or free binding through this interface.

   **Reproduction:** seed refund and credit submissions sharing one registration and Shopify return. Binding `free` returned `refused: payment-not-one-submission:…`; both bindings stayed null and postcondition `(j)` reported both submissions.

   **Concrete change:** make audited payment decisions identify explicit submission IDs, allowing several submissions to own one payment. Carry those identities through the census/decision interface; do not resolve ownership using return cardinality.

5. **P2 — PATCH: a duplicate command can expire the winning Checkout.**  
   [submitReturn.ts:181](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/handlers/customer/submitReturn.ts:181), [checkoutSettlement.ts:253](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/checkoutSettlement.ts:253).

   The initial command lookup does not protect later proposal replacement. A duplicate that initially saw no command can subsequently find—and expire—the same command’s newly attached session before encountering the unique constraint.

   **Reproduction:** run real handlers/proposal SQL on PGlite with fake Stripe. Pause request B after its command lookup misses; let A complete the same paid command; resume B. A received the Checkout URL, B returned `command-spent`, Stripe’s fake recorded that session expired, and the sole submission became `abandoned`.

   **Concrete change:** serialize command resolution and proposal replacement per order. Establish whether the prior proposal belongs to this command before expiring any session; same-command callers must replay/resume it.

6. **P2 — PATCH: exchange dispatch reuses a timeout calculated before stock authorization.**  
   [run.ts:117](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/run.ts:117), [run.ts:169](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/run.ts:169).

   The timeout is captured before claim and the intervening Shopify/SKU/Amphora stock work. A successful stock read can consume the remaining budget, yet `orderCreate` still dispatches using the earlier allowance.

   **Reproduction:** actual `runOutcome` with fake ledger/stock/transport and a controlled clock. Start with 5,000 ms; stock authorization consumes it and returns covered. The operation dispatches and sends with `timeout:5000` while `remaining:0`, returning `in-flight`.

   **Concrete change:** check remaining budget again after authorization and before recording dispatch. Return an undispatched claim safely when exhausted; calculate the transport timeout at the send boundary.

7. **P2 — PATCH: cancellation still has a lossy customer-email path.**  
   [cancelReturn.ts:145](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/handlers/customer/cancelReturn.ts:145), [cancelReturn.ts:177](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/handlers/customer/cancelReturn.ts:177).

   This retained path commits cancellation before sending directly to Postmark. A crash between those steps loses the message; a send failure is only logged. No persisted email intent remains for recovery.

   **Reproduction:** real cancellation handler, claim and finish SQL on PGlite; fake cancellation providers; Postmark throws. Result: `ok:true`, submission `cancelled`, one failed send, zero notification effects and zero ops alerts.

   **Concrete change:** insert a cancellation-notification effect atomically with cancellation completion, keyed by explicit cancellation/submission identity. Extend the existing engine’s ownership eligibility so this terminal notification remains dispatchable and recoverable.

The applicable official primitives are Workflow start hooks/steps, Neon non-interactive transactions, and PostgreSQL constraints, ordered locks and CAS. The installed Workflow documentation confirms start-token retention does not replace persisted effect ownership. No Deep Agents/LangGraph/LangChain primitive fits these deterministic paths.

Mechanism judgments apply to the reviewed implementation:

| Mechanism | Judgment | Evidence |
|---|---|---|
| Runtime payment creation and binding | FOUNDATION | [submissionScope.ts:323](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:323) |
| Legacy payment attribution | PATCH | Finding 4 |
| Submit command replay and Checkout replacement | PATCH | Finding 5 |
| Attempt identity, decision transactions and number claims | FOUNDATION | [selfTracking.ts:134](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/selfTracking.ts:134), [0020:114](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/drizzle/0020_customer_paths_and_observation.sql:114) |
| Approval prerequisite and frozen-request guard | FOUNDATION | [amphoraApprove.ts:58](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/amphoraApprove.ts:58) |
| Independent effect dispatch and recovery | FOUNDATION | [dispatch.ts:51](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/dispatch.ts:51), [recovery.ts:320](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/recovery.ts:320) |
| Registration ownership and frozen ordered lock sets | FOUNDATION | [locks.ts:70](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/locks.ts:70) |
| Refresh writer CAS and atomic consequences | FOUNDATION | [refresh.ts:326](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/refresh.ts:326) |
| Automatic settlement’s observation authority | PATCH | Findings 1–2 |
| Cancellation’s physical eligibility | PATCH | Finding 3 |
| Cancellation payment ownership/refund key | FOUNDATION | [submissionCancellation.ts:114](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/submissionCancellation.ts:114), [refundPayment.ts:27](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/refundPayment.ts:27) |
| Cancellation notification durability | PATCH | Finding 7 |
| Audited failed release and consequence CAS | FOUNDATION | [ops.ts:493](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:493) |
| Registration milestones and historical suppression | FOUNDATION | [parcelNotify.ts:70](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/parcelNotify.ts:70) |
| Success presentation and registration-based readers | FOUNDATION | [successPresentation.ts:65](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/successPresentation.ts:65), [dashboardReturns.ts:35](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/dashboardReturns.ts:35) |
| Shared execution budget | PATCH | Finding 6 |

All probes ran in memory with provider fakes; no network or production access. No files changed. I did not rerun the full suite/build or real two-connection deadlock tests. Repository `AGENTS.md` and `.claude/skills/` were absent; the supplied rules were applied.

**Verdict: NOT SHIP.**