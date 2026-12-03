**NOT SHIP for F4-4a at `19a0345`.** All six previous reproductions now pass, but the three commits introduce defects below. `pinSelfTracking` is excluded.

The supplied `scratchpad/f44-plan.md` was absent. I read the prior verification and the `scratchpad/spec/2026-12-02-f4-4a-registrations-plan.md` copy, including superseding rev 3.

“CLOSED” below refers to the previous finding’s reproduction.

| Finding | Status | Evidence |
|---|---|---|
| F4 | **CLOSED — FOUNDATION** | Two legacy members cancel together with one `parcel-<commandId>` refund. An outside legacy sibling refuses before dispatch. [ops.ts:687](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:687) |
| New 1: fence | **CLOSED — FOUNDATION** | Late rejection after operator confirmation releases nothing; admission remains refused. A customer-held member also refuses the parcel claim. [ops.ts:616](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:616), [ops.ts:645](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:645) |
| New 2: finished state | **CLOSED — FOUNDATION** | `confirmed → finished` occurs in the finish transaction. Repeat finish refuses and preserves later selections and tracking. [submissionScope.ts:581](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:581) |
| New 3: frozen locks | **CLOSED — FOUNDATION for the inversion** | Submission and shipment locks use the same frozen IDs. The joining-member interleaving raises `RG001 membership-changed` without locking that member’s shipment. The retry wrapper is separately a PATCH below. [locks.ts:65](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/locks.ts:65) |
| F10 | **CLOSED — FOUNDATION** | Delayed carrier assignment reaches the parcel at unchanged order status; duplicate observations make no change. [amphoraStatusSync.ts:125](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/amphoraStatusSync.ts:125) |
| F12 | **CLOSED for the previous reproduction** | A confirmed, unpaid, unowned live line now keeps the investigation open. The replacement completion predicate introduces the regressions below. [receipt.ts:277](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/receipt.ts:277) |

Only new defects introduced by this range:

1. **P2 — PATCH: investigation completion substitutes current selection state for terminal evidence.**  
   An entirely unowned, unconfirmed manifest now resolves an `unreadable_count` investigation as `settled`, with **zero submission lines and zero dispositions**. The baseline resolved **0** investigations; HEAD resolves **1**. `confirmed=false` supplies no audited settlement or disposition.

   The same predicate also introduces the opposite regression: a settled owned line plus an already-refunded, confirmed, unowned legacy sibling now remains open. HEAD resolves **0**; baseline resolves **1**. Legacy cutover explicitly represents settled siblings as unowned with historical reservations.

   Evidence: [receipt.ts:299](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/receipt.ts:299), [legacyParcel.ts:145](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/legacyParcel.ts:145), [legacyParcel.ts:273](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/legacyParcel.ts:273).

2. **P2 — FOUNDATION incomplete: the new command ownership constraints admit invalid ownership.**  
   PGlite accepted an order-200 submission referencing an order-100 command, including with `holder=NULL`. The FK lacks the spec’s composite order binding; the CHECK accepts SQL NULL. These are database-invariant reproductions, not an observed normal application path.

   Evidence: [0018_parcel_registrations.sql:457](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/drizzle/0018_parcel_registrations.sql:457), [0018_parcel_registrations.sql:460](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/drizzle/0018_parcel_registrations.sql:460).

3. **Hard-rule blocker — PATCH: bounded automatic membership retries.**  
   `withFrozenMembers` repeats the transaction up to three times. A forced membership-change probe produced exactly **three reads and three runs**. Frozen IDs plus validation fix the inversion; the bounded retry remains contrary to your explicit rule.

   Evidence: [locks.ts:32](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/locks.ts:32).

Validation: **37 existing test bodies passed through an in-memory assertion adapter**, exercising production functions/SQL with fake providers. Additional interleaving, baseline-comparison, and constraint probes ran. **0018 + 0019 passed in one transaction on empty and populated lifecycle fixtures.** TypeScript and diff checks passed.

Vitest itself was blocked by temporary-directory creation. Real two-connection concurrency and the full build were not rerun. No network or production access; working tree remains clean.