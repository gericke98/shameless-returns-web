**SHIP for F4-4a at `9fcc07a`, with `pinSelfTracking` excluded.**

All supplied inputs opened and were read. `.claude/skills/` is absent. Reviewed the Supabase Postgres skill and installed PGlite documentation; applicable primitives are ordered PostgreSQL row locks and transaction rollback.

**Previous P1: CLOSED — FOUNDATION.** The typed refusal is retained by stable registration ID and blocks settlement for that invocation at [route.ts:177](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/app/api/cron/auto-approve/route.ts:177). No automatic retry was added.

Re-ran the reproduction using the real route, observer and admission SQL in memory, with provider fakes:

| Probe | Reservations | Operations |
|---|---:|---:|
| `2425ccf`: observation refused | 2 | 2 |
| `9fcc07a`: same refusal | 0 | 0 |
| Next invocation: zero count committed, lines short | 0 | 0 |

Successful observation still admitted both lines. A refused parcel also left an independent covered parcel eligible.

**Implementer’s claim upheld — FOUNDATION.** Auto-approve is the only reviewed settlement entry point that observes receipts before admitting. The other paths reach shared admission without refreshing receipts:

- Recovery: [recovery.ts:56](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/recovery.ts:56).
- Admin: [settleRow.ts:42](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/handlers/admin/settleRow.ts:42).
- Legacy reconciliation: [reconcile-legacy.ts:524](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/scripts/reconcile-legacy.ts:524).

Their admission transaction acquires registration locks and checks committed stored coverage before creating reservations and operations: [ledger.ts:378](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/ledger.ts:378). This supports the stated stored-count authority; it does not establish provider freshness.

**No P1/P2 defects introduced by `2425ccf..9fcc07a` found.**

Five probe groups and diff checks passed. No full suite/build or two-connection concurrency run. No network, production access or filesystem writes; working tree remains clean.