**NOT SHIP — 2 P1 and 2 P2 findings.**

Reviewed `283822e..e22ccaf`, all 12 commit bodies—including test claims, revert proofs and divergences—and the requested spec section with later decisions taking precedence. All supplied files were accessible; `.claude/skills/` is absent.

Each finding below was reproduced with production modules, real migrations in **in-memory PGlite**, and fake providers. No repository files, network services or production systems were changed.

1. **P1 — PATCH: a post-write Amphora HTTP error voids cancellation refunds.**

   Evidence: [customer.ts:32](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/cancellation/customer.ts:32).

   The shared cancellation classifier treats **every HTTP response error as definitive rejection**, including 500. Both cancellation paths consequently release their holds and void their conditional refund obligations when cancellation may have happened.

   **Reproduction:** the fake Amphora cancelled the return, then raised an HTTP 500. The real command became `rejected`; its refund became `void`; the submission remained `accepted` with no holder. Cancellation recovery and refund recovery both returned zero runs and sent nothing.

   **Concrete change:** use the existing Amphora outcome classification semantics consistently. An indeterminate post-write failure must become `unknown`, retaining the hold and conditional obligations until resolution. Only evidence establishing that cancellation did not happen may void them.

2. **P1 — PATCH: reissue bypasses an active cancellation, whose finisher then cancels the replacement parcel.**

   Evidence: [ops.ts:667](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:667), [submissionScope.ts:840](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:840).

   Reissue checks method-change ownership and collection asks, but omits the cancellation command holding the parcel’s members. Cancellation finishing follows the shipments’ **current registrations**, allowing the old command to affect a replacement target.

   **Reproduction:** claimed a paid customer cancellation and paused its sender after dispatch. Reissue succeeded despite `holder = cancellation` and the command being `dispatched`. After resuming the cancellation and running its real follow-up:

   - The original registration was `superseded`.
   - The replacement registration, carrying locator `NEW-PARCEL`, became `cancelled`.
   - The refund was sent and confirmed.

   **Concrete change:** include cancellation-command ownership in the shared physical-operation exclusion used by reissue, under the common locks. Bind cancellation finishing to its frozen physical target and members so an old command cannot finish a replacement parcel.

3. **P2 — PATCH: Checkout recovery interprets missing ambiguity evidence as proof that creation never happened.**

   Evidence: [payment.ts:120](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/payment.ts:120), [payment.ts:207](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/payment.ts:207).

   `checkout_ambiguous_at` is recorded only after catching a classified error. A process death after Stripe executes but before attachment or error recording leaves it null. After key expiry, a rejection of the stale creation parameters then produces `failed / pay-link-not-created`, releasing the slot despite the earlier possible creation.

   **Reproduction:** fake Stripe created a session; the attachment write failed to simulate termination. The persisted intent remained, with no session attachment and null ambiguity timestamp. After advancing creation age by 25 hours and pruning the fake key, the expiry-validation rejection moved the change to `failed`. A subsequent paid-session application returned `not-applicable` because no session was attached; no refund obligation existed.

   **Concrete change:** persist the potentially executing creation attempt **before** calling Stripe and distinguish it from proven non-execution. Once that attempt exceeds the recoverable key window without a recorded outcome, retain `unknown` for resolution. Absence of a caught error cannot establish non-creation.

4. **P2 — PATCH: cutover asks for collection despite its fresh Amphora read reporting receipt.**

   Evidence: [cutover.ts:139](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/collection/cutover.ts:139), [cutover.ts:191](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/collection/cutover.ts:191).

   Census records the read-back’s `amphoraStatus` for display, but decides collectibility exclusively from stored registration facts. Apply records only the order ID, leaving the freshly observed movement/receipt outside the authoritative facts consumed by `collectible`.

   **Reproduction:** stored registration status was `APROVED`; the census’s fake Amphora response said `RECEIVED`. Census returned `disposition: plan`. Apply created the request, and the real pickup effect sent one ticket message and moved it to `asked`.

   **Concrete change:** carry the provider observation through the read-only census and apply it through the shared registration-fact writer under the locks before planning. Planning and pickup claims should consume the resulting authoritative movement facts.

Of the original eight findings, **#1 and #7 are not fully closed**: their original reproductions are addressed, but findings 1 and 3 above expose incomplete outcome handling. The original reproductions for **#2, #3, #4, #5, #6 and #8 are closed**. N1’s unified-notice identity problem is fixed; its operation-exclusion and collectibility coverage remain incomplete as described above.

| Mechanism | Judgment | Evidence |
|---|---|---|
| Cancellation claim owns conditional refunds; confirmation activates them atomically | **FOUNDATION** | [submissionScope.ts:647](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:647), [commands.ts:65](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/cancellation/commands.ts:65). Positive control recovered and refunded once. |
| Cancellation HTTP outcome classification | **PATCH** | Finding 1. |
| Reissue/cancellation ownership boundary | **PATCH** | Finding 2. |
| Created and recovered refund-object classification | **FOUNDATION** | [refundPayment.ts:63](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/refundPayment.ts:63). Recovered failed-refund control retained `rejected`, `refunded:false`. |
| Persisted Checkout creation intent | **FOUNDATION** | [payment.ts:89](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/payment.ts:89). |
| Checkout send/outcome recovery | **PATCH** | Finding 3. |
| One immutable collection owner per registration | **FOUNDATION** | [0027:64](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/drizzle/0027_collection_requests.sql:64), frozen-target trigger at line 94. |
| Collection-ask exclusion inside settlement admission CAS | **FOUNDATION** | [ledger.ts:424](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/ledger.ts:424). |
| Frozen Amphora order/ticket binding | **FOUNDATION** | [amphoraPickup.ts:182](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/amphoraPickup.ts:182), [confirm.ts:201](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/collection/confirm.ts:201). |
| Immutable observation identity and ambiguous-stamp refusal | **FOUNDATION** | [confirm.ts:189](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/collection/confirm.ts:189). Two matching messages refused and both bodies were preserved. |
| One booked notice, waiting for confirmation | **FOUNDATION** | [plan.ts:70](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/collection/plan.ts:70), [parcelNotify.ts:151](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/parcelNotify.ts:151). Control waited before confirmation, then sent once without tracking. |
| Current-target validation and invalidation | **FOUNDATION** | [predicates.ts:56](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/collection/predicates.ts:56), [outcomes.ts:139](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/collection/outcomes.ts:139). |
| Cutover observation-to-collectibility handoff | **PATCH** | Finding 4. |
| SELF-notice applicability | **FOUNDATION** | [selfNotices.ts:22](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/selfNotices.ts:22). Obsolete rejection notice was superseded at commit. |
| Public gateway request projection | **FOUNDATION** | [request.ts:163](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/request.ts:163). Authenticated GET omitted seeded customer details in `reason`. |
| Notice completion and booking presentation | **FOUNDATION** | [outcomes.ts:182](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/collection/outcomes.ts:182), [successRead.ts:32](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/successRead.ts:32). Delivery control reached `done / notice-sent`. |

The migration chain passed from a fresh in-memory database. **The edited files are safe only under the approved “unapplied” premise.** Applying the older `283822e` version of `0025`, then rerunning final `0025–0027`, left `checkout_intent`, `failure` and `completion` absent; reading `completion` failed with PostgreSQL `42703`.

Deployment therefore requires verifying that premise, draining unfinished registration commands on old code, preventing new claims during migration, applying **0025 → 0026 → 0027**, then starting the final code. The approved copy and gateway handoff remain rollout gates. I did not inspect production migration history.

I checked the local Postgres and Workflow skills and bundled official Workflow docs. PostgreSQL constraints/transactions/CAS, the existing effect claim/fence/resolution engine, and Workflow hooks fit this deterministic domain; agent-framework primitives do not replace its ownership model.

Independent validation covered the targeted reproductions and positive controls above. The full Vitest suite, PG16 concurrency suite, build and destructive revert proofs were not rerun. The worktree remains clean.