**NOT SHIP — F1 and F5 remain OPEN.**

All requested inputs opened, including all six commit bodies and the binding decisions. Repository `AGENTS.md`, `.claude/skills/`, and the parent Neon skill were absent. I read the available Workflow/Neon skills and installed official docs. Applicable primitives: PostgreSQL locks/CAS/constraints, Neon non-interactive transactions, and the existing durable effect engine. No AI-agent framework fits these paths.

**115 tests passed across eight targeted files.** All seven exact original reproductions now pass. Two extended in-memory probes expose incomplete fixes:

| Finding | Verification and mechanism judgment |
|---|---|
| **F1 — OPEN / PATCH** | Original terminal-conflict repro is blocked. Existing reservations bypass version validation at [ledger.ts:367](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/ledger.ts:367), leaving the broader failure below. |
| **F2 — CLOSED / FOUNDATION** | Absent provider record: no admission, unchanged version, persisted investigation. Exhaustive outcomes at [autoApprove.ts:255](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/autoApprove.ts:255). |
| **F3 — CLOSED / FOUNDATION** | Real refresh stores the exception; presentation and locked claim both refuse cancellation. [cancelEligibility.ts:55](/Users/santiagogickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/cancelEligibility.ts:55), [liveReturns.ts:25](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/liveReturns.ts:25). |
| **F4 — CLOSED / FOUNDATION** | Mixed-tender submissions bind paid/free independently by submission ID. [cutover.ts:323](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/cutover.ts:323). |
| **F5 — OPEN / PATCH** | Original two-request repro replays correctly. Command resolution still precedes the lock, leaving the broader race below. [checkoutSettlement.ts:253](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/checkoutSettlement.ts:253). |
| **F6 — CLOSED / FOUNDATION** | Exhausted authorization budget returns the claim pending, attempt 0, undispatched; partial consumption reduces the send timeout. [run.ts:130](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/run.ts:130). |
| **F7 — CLOSED / FOUNDATION** | Real handler plus cancellation SQL, with failed Postmark delivery: cancellation succeeds and one durable `unknown` notice remains. Crash recovery and exact ownership checks pass. [submissionScope.ts:745](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:745). |

The remaining fix blockers are:

- **P1 — F1’s reservation exemption permits payment after warehouse rejection.** Seed an existing receipt reservation; let the gate approve `RECEIVED`; during admission, perform a real refresh to `FINISHED_REJECTED`. This valid transition creates no terminal conflict. Actual result: `admitted:1`, no holds, one pending refund operation, stored `FINISHED_REJECTED`, version 2. The exemption at [ledger.ts:367](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/ledger.ts:367) contradicts binding F1. Removing only that exemption **in memory** makes the probe refuse with `observation-changed` and zero operations. Authority must cover every registration in the expanded unit.

- **P2 — F5’s identity check does not serialize command resolution.** Pause duplicate command X after its lookup misses. Complete X, then complete newer command Y, which replaces X. Resume the duplicate X: it expires Y’s Checkout, abandons Y, then answers `command-spent`. Both sessions end expired. The order lock at [submissionScope.ts:139](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:139) occurs after Stripe settlement. This probe also fails against `35f2719`: it is an unresolved F5 weakness, not a newly introduced regression. Resolve the command and persist its replacement target atomically before expiry.

Divergence judgments:

| Divergence | Judgment |
|---|---|
| **(a) Dry run skips observation holds** | **Accept for preview only.** It cannot authorize settlement; its admitted count is not an armed-run prediction. [autoApprove.ts:190](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/autoApprove.ts:190). |
| **(b) Missing/not-live registration waits** | **FOUNDATION.** These invalidate the candidate snapshot; both hold settlement. Missing Amphora identity gets the immediate investigation. [autoApprove.ts:267](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/autoApprove.ts:267). |
| **(c) Version check only for newly reserved rows** | **PATCH — reject.** Reproduced P1 above. Dispute checks across the unit do not cover ordinary transitions to rejection. |
| **(d) Stripe outside the locked transaction** | Keeping HTTP outside a Neon transaction is sound. **The implemented protocol remains PATCH:** command resolution and replacement ownership are not atomic before Stripe effects. |
| **(e) Dashboard omits `status_exception`** | **Retained presentation gap**, unchanged by this range; no new P1/P2 finding. [page.tsx:78](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/app/dashboard/page.tsx:78). |
| **(f) Operator cancellation emails customers** | **FOUNDATION — accept.** Explicitly required by F7, through the same transactional notice producer. [providers.ts:140](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/providers.ts:140). |
| **(g) Two-pass legacy payment decision** | **FOUNDATION — accept.** Submission IDs exist after reconstruction; the second pass binds those explicit owners. [ops.ts:164](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:164). |

No additional P1/P2 regressions introduced by this range were established. No files changed; no network or production access. Full suite/build and real concurrent-connection tests were outside this narrow verification.