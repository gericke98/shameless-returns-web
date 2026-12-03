**SHIP for the combined F4-2/3 + 17track stack. No P1/P2 introduced by `9840589..ba0a053` found.**

Read all four commit bodies and every supplied input; none was inaccessible. `.claude/skills/` is absent. Used the local Workflow/Postgres skills and installed official Workflow docs. The implementation reuses start hooks, `resumeHook`, hook conflict/not-found semantics, SDK event hydration, and SQL CAS.

All mechanisms below are **FOUNDATION**.

| Reproduction / recovery hole | Result and evidence |
|---|---|
| R4-10: 201 overdue attempts | **CLOSED.** In-memory rerun: 201 handoffs, zero lookups, verifications or approval dispatches; second run did nothing. Expiry drains pages at [track17Check.ts:253](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/track17Check.ts:253). |
| R4-10: deadline passes during lookup | **CLOSED.** In-memory rerun: one expiry handoff, zero verifications, approvals or wakes. Confirmation enforces the deadline and atomically inserts the handoff alert at [selfTracking.ts:313](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/selfTracking.ts:313). |
| W2: stamp-before-wake failure | **CLOSED.** Injected wake failure left progress NULL despite the scan stamp; next scan woke and recorded it; third scan owed nothing. Recording follows Workflow’s answer at [run.ts:111](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/run.ts:111). |
| W2: `decided_at` versus `checked_at` | **CLOSED.** Inserted a decision after scanning with `decided_at` preceding the stamp; next scan delivered it. Selection compares attempt IDs at [recovery.ts:138](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/recovery.ts:138). |
| W2: started, unrecorded, then verified | **CLOSED.** Injected `HookConflictError` repaired the recorded run without advancing generation; next scan woke it. Paths: [recovery.ts:226](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/recovery.ts:226), [run.ts:40](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/run.ts:40). |

**Divergences 1–5: accepted, FOUNDATION.**

1. **Awaiting effect executors:** correct teardown barrier. Cancellation does not stop executing steps; awaiting completion precedes reset at [lifecycleRuntime.integration.test.ts:205](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/tests/lifecycleRuntime.integration.test.ts:205).
2. **ENDED runs through `wakeLifecycle`:** correctly settles owed progress. Independent probe returned HookNotFound, recorded the attempt, removed candidacy, and started nothing. [recovery.ts:215](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/recovery.ts:215).
3. **Changed expectations:** preserve “never restarted” while exposing the separate owed wake. [lifecycleRecovery.test.ts:201](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/tests/lifecycleRecovery.test.ts:201), [lifecycleWorkflow.test.ts:108](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/tests/lifecycleWorkflow.test.ts:108).
4. **`expiryBacklog`:** naming-only divergence; reporting and hourly alert remain connected. Budget probe produced backlog 2, then drained it next run. [track17Check.ts:264](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/track17Check.ts:264).
5. **Reset clears the FK:** required deletion ordering, confined to tests. PGlite reset passed after recording progress. [settlementDb.ts:121](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/tests/support/settlementDb.ts:121), [pg16.ts:80](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/tests/support/pg16.ts:80).

**`isOrderReference`: FOUNDATION as retained input validation under R4-11.** It compares explicit stored references at [carriers.ts:234](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/carriers.ts:234). Pin safety independently requires the verified attempt at preparation and claim: [amphoraApprove.ts:167](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/amphoraApprove.ts:167), [amphoraApprove.ts:60](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/amphoraApprove.ts:60).

Verification used production functions and migrations on in-memory PGlite with external boundaries mocked. Full Workflow-runtime and PostgreSQL 16 suites were not rerun. No files changed, network used, or production accessed. Migration **0022 must precede serving this code**, within the combined cutover.