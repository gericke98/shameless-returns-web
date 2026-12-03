**NOT SHIP — one P2.**

Reviewed `879a40d..9840589`, all eight commit bodies, the complete spec history, and all three prior reviews. R3-1’s existence-only decision remains closed; R4-9 governs locator formatting.

1. **P2 — Automatic confirmation can bypass the deadline and its human handoff. FOUNDATION, incomplete.**

   Expiry processes only 200 rows at [track17Check.ts:238](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/track17Check.ts:238). The subsequent lookup selection at [track17Check.ts:271](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/track17Check.ts:271) includes overdue attempts. Automatic confirmation checks `auto_check`, but never `auto_until`, at [selfTracking.ts:298](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/selfTracking.ts:298).

   **Reproduced against `9840589` using PGlite, real migrations and production functions:**

   - Seed 201 registered, automatic attempts whose deadlines passed yesterday. Return valid carrier evidence. One cron execution produces **200 expiry handoffs, one verification, and one approval dispatch**. The last attempt receives no expiry alert.
   - With just one attempt, let its deadline pass while `gettrackinfo` is in flight. Using the real lookup/verdict functions over the captured UPS response produces `decided_at > auto_until`, one approval dispatch, and zero handoff alerts.

   The promised 72-hour ownership boundary therefore depends on scan timing and capacity.

   **Concrete change:** enforce the deadline in the locked automatic decision statement. An expired attempt must atomically relinquish automatic ownership and enqueue its expiry alert; only an unexpired attempt may become verified and create an approval effect. Restrict registration/lookup populations accordingly, and drain expiry pages within budget while reporting remaining backlog. Add both reproductions as regression tests.

| Mechanism | Judgment | File:line evidence |
|---|---|---|
| Explicit carrier-option IDs and proven service keys | FOUNDATION | `lib/carriers.ts:31`, `:125`, `:143`, `:159` |
| Correlated existence verdict; registration excluded as evidence | FOUNDATION | `lib/trackingVerification.ts:99`, `:122` |
| Locator preserved separately from canonical identity | FOUNDATION | `lib/trackingNumber.ts:30`, `:42` |
| SQL claim identity, collision census and uniqueness | FOUNDATION | `drizzle/0021_track17_auto_check.sql:14`, `:25`, `:33` |
| Stored automatic ownership and post-commit registration recovery | FOUNDATION | `lib/selfTracking.ts:183`, `lib/track17Check.ts:100`, `:260` |
| Cron/operator arbitration and atomic approval insertion | FOUNDATION | `lib/selfTracking.ts:298`, `:304`, `:403` |
| Human handoff plus transactional alert | FOUNDATION | `lib/selfTracking.ts:341` |
| Deadline enforcement | **FOUNDATION, incomplete — P2 above** | `lib/track17Check.ts:238`, `:271`; `lib/selfTracking.ts:298` |
| Frozen pin request, guarded dispatch and crash recovery | FOUNDATION | `lib/lifecycle/providers/amphoraApprove.ts:60`, `:172`; `lib/lifecycle/effects.ts:565`; `lib/lifecycle/recovery.ts:291` |
| Refresh supersession and retained claims | FOUNDATION | `lib/parcels/refresh.ts:268`, `:389`, `:407` |
| Audited number release | FOUNDATION | `lib/selfTracking.ts:424` |
| Cutover locator conversion | FOUNDATION | `lib/parcels/cutover.ts:211` |
| Visible automatic ownership | FOUNDATION | `app/dashboard/components/SelfTrackingReview.tsx:109` |
| Inherited own-order-reference guard | PATCH, explicitly documented | `lib/carriers.ts:225` |

Additional in-memory checks passed: all 15 fixtures, JS/SQL identity variants, NACEX slash preservation through the Amphora fake, competing decision calls, stale confirmation after handoff, no-token handoff deduplication, supersession/release interactions, and recovery selection after commit. PGlite serializes transactions; the PostgreSQL 16 race suite and recorded revert proofs were inspected, not rerun.

Used local Workflow/Postgres skills and installed official Workflow docs. All four supplied files opened. `.claude/skills/` and the plan-referenced `t17-inventory` were absent; official 17track docs/carrier-list contents were not independently retrieved under the no-network constraint. No files changed, network calls made, or production accessed.