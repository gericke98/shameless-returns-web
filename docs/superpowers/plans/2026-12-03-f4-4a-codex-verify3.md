**NOT SHIP for F4-4a at `2425ccf`**, with `pinSelfTracking` excluded.

Both supplied documents opened and were read. `.claude/skills/` is absent. Reviewed the local Supabase Postgres skill and PGlite documentation; applicable primitives are PostgreSQL constraints, ordered row locks, and transaction rollback.

| Previous finding | Result | Reproduction and evidence |
|---|---|---|
| Investigation completion | **CLOSED — FOUNDATION** | Unconfirmed, unowned manifest stays open; settled owner plus historical refunded sibling resolves. Selection changes close nothing; dispositions do. [receipt.ts:307](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/receipt.ts:307) |
| `holder_command` constraints | **CLOSED — FOUNDATION** | Cross-order command rejected (`23503`); NULL holder rejected (`23514`); valid same-order cancellation accepted. [0018_parcel_registrations.sql:460](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/drizzle/0018_parcel_registrations.sql:460) |
| Bounded membership retry | **CLOSED — FOUNDATION** | Forced refusal produces exactly **one read and one run**, including wrapped errors. Real SQL membership assertion rolls back; a separate invocation succeeds. [locks.ts:36](/Users/santiagogickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/locks.ts:36) |

One new defect introduced by this range:

**P1 — PATCH: auto-approve continues settlement after its receipt observation is refused.** At [route.ts:98](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/app/api/cron/auto-approve/route.ts:98), `membership-changed` only logs a warning. The route then reads the previous stored count and proceeds. Admission’s coverage check also reads that stored count ([ledger.ts:391](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/ledger.ts:391)).

Reproduced with production route, receipt, and admission SQL in memory: stored counts were one unit per SKU; the fresh provider response reported zero; another submission joined between membership freeze and locking.

- **HEAD:** observation refused; **two reservations and two pending `process_refund` operations created**.
- **`19a0345`:** observation refreshed; both lines held as short; **zero reservations and operations**.

The refusal must propagate into settlement eligibility: defer that registration for this invocation until an observation succeeds. Automatic membership retries should remain removed.

Validation: nine probe groups plus the baseline/HEAD comparison passed; status sync/webhook refusal produced no writes or emails and returned 503. Migration reapplication plus `0019` validation, TypeScript, and diff checks passed. No full Vitest/build or two-connection concurrency run. No network/production access or filesystem writes; working tree remains clean.