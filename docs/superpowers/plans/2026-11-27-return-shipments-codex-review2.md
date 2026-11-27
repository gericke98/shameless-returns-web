**Not ship. No P0 established.** Rev 2 resolves several ownership defects, but retains P1 lifecycle and migration gaps.

I read both documents fully and rechecked the affected code. HEAD is `437fa0d`; only four documents differ from `76ee0a2`, confirming identical source. `.claude/skills/`, migration `0017`, and the proposed shipment/rollback implementations are absent. Amphora’s published YAML was inaccessible; production data and RET behavior remain unverified. No files changed.

Below, **P** means [rev 2](docs/superpowers/plans/2026-11-27-return-shipments-plan.md). Statuses judge the **plan**, not implementation.

| Round-1 finding | Status and reason |
|---|---|
| R1-1 | **PARTIAL** — non-payable archival fixes historical repricing; post-cutover legacy linkage remains incomplete (decision 2). |
| R1-2 | **PARTIAL** — audited decisions replace cardinality guessing; one archive still conflates registrations and owners (2). |
| R1-3 | **PARTIAL** — maintenance and reconciliation are named; neither drainage nor lossless rollback is established (3–4). |
| R1-4 | **PARTIAL** — atomic pending obligations fix pre-claim loss; effect boundaries and recovery remain incomplete (1). |
| R1-5 | **RESOLVED** — explicit submission IDs, ownership checks, and pending states cover customer paths (P:70–75). |
| R1-6 | **PARTIAL** — scoped resets/reversals are specified; shared-return membership lacks persisted parent identity (2). |
| R1-7 | **PARTIAL** — domestic SELF coverage and actual cadences are addressed; Correos field authority is unspecified (5). |
| R1-8 | **RESOLVED** — separate RET approve/cancel proofs now block deployment; those proofs remain unexecuted (P:125–127). |
| R1-9 | **RESOLVED** — composite ownership FK, unique Amphora identities, explicit attempts, and original-row joins address the finding (P:27–40,60,76). |

| Round-1 inventory item | Status and reason |
|---|---|
| `clientOrder.tsx` | **RESOLVED** — explicitly moved, P:83. |
| `returnOutcome.ts` | **RESOLVED** — explicitly moved, P:84. |
| `pinSelfTracking.ts` | **RESOLVED** — stored RET identity, P:65–66. |
| `selfReturnNudges.ts` | **RESOLVED** — explicitly moved, P:84. |
| `trackingUpdate.ts` | **RESOLVED** — explicit attempt identity, P:39,84. |
| `amphoraWebhook.ts` | **RESOLVED** — tracking-attempt writer explicitly included, P:65. |
| `amphora-request-pickup.ts` | **RESOLVED** — stored ID replaces name selection, P:86. |
| `DashboardOrder` | **RESOLVED** — explicitly moved, P:83. |

**Mechanism judgments**

| Mechanism | Judgment and evidence |
|---|---|
| Shipment model, composite FK, atomic acceptance | **FOUNDATION**, P:27–48; PostgreSQL [constraints](https://www.postgresql.org/docs/current/ddl-constraints.html) and [modifying CTEs](https://www.postgresql.org/docs/16/queries-with.html) fit. |
| Claims and submission locks | **FOUNDATION** exclusion; **PATCH** recovery lifecycle, P:34–57. |
| Agreed method/items, stable Amphora IDs, matcher/webhook routing | **FOUNDATION**, P:58–79. |
| Submission-scoped customer/dashboard readers | **FOUNDATION**, P:70–86. |
| Expanded synchronization | **PATCH** without field authority, P:80–82. |
| Cancellation | **FOUNDATION** scoped reset; **PATCH** membership contract, P:90–95. |
| Archive and ownership decisions | **FOUNDATION** evidence preservation; **PATCH** conversion into shipment ownership, P:99–111. |
| Pause barrier and reverse-copy rollback | **PATCH**, P:115–120. |
| RET gate, tests, single-deploy build stages | **FOUNDATION**, P:125–145; tests need the cases below. |

**Remaining decisions—all P1; newly introduced failures identified explicitly**

1. **Effect lifecycle — new claim model still groups external effects.** P:34–36 permits only `correos_label|amphora_return`, but domestic preregistration performs separate create and approve calls ([`amphoraReturn.ts:363`](lib/server/amphoraReturn.ts:363), `:373`). Confirmation also occurs after acceptance ([`submitReturn.ts:204`](lib/server/handlers/customer/submitReturn.ts:204)); recovery can book without completing it. A crash between effects, or after entering `booking`, has no specified continuation beyond alerting.

   **A—recommended:** honor the existing Workflow decision (`foundation-plan.md:129`), persisting confirmation, label, create, approve/pin, and notification obligations with dependencies, frozen requests, fenced results, and evidence-based resolution. **B:** explicitly replace that decision with the complete existing ledger lifecycle (`ledger.ts:625,768,792`). [Workflow steps](https://workflow-sdk.dev/docs/foundations/workflows-and-steps) do not eliminate provider-outcome reconciliation.

2. **Archive/legacy ownership — new cardinality conflict.** P:99 copies *all* registrations into one archive, then P:106 links it to one submission. Labels can represent different parcels (`db/schema.ts:173`). Separately approved legacy subsets can create multiple submissions for one Shopify return (`legacy.ts:151,204`). Moreover, neither shipment nor decision schema stores the Shopify return ID required by P:110; cancellation currently obtains it through mutable product rows (`submissionCancellation.ts:79–83`).

   **A—recommended:** keep immutable archive snapshots separate; create evidence-backed parcel/registration records, explicit submission memberships and Shopify-return relationships, and atomically cancel every affected member. **B:** retain one-to-one ownership only after a complete pre-cutover legacy normalization proves that invariant; block deployment otherwise.

3. **Barrier — pause is not proven drainage.** P:115–117 asserts “nothing writes.” Vercel documents blocking the [active production deployment](https://vercel.com/docs/rest-api/projects/pause-a-project), not draining existing executions or independent scripts/previews. A webhook also exists (`app/api/webhooks/amphora/route.ts:45`).

   **A—recommended:** pause ingress, explicitly stop and drain every writer, reconcile external effects/events, then perform final backfill. **B:** implement a database-enforced writer-generation handover plus external-effect drainage. Neither permits pause alone.

4. **Rollback — new lossy downgrade.** P:119 cannot encode two shipments in one order’s columns; it also omits pending/failed/cancelled work.

   **A—recommended:** declare roll-forward recovery after shipment writes begin. **B:** prepare a rollback release that understands the shipment schema and preserves every obligation; abandon reverse-copy rollback.

5. **Sync — new domestic overwrite exposure.** P:80 expands Amphora sync, while `amphoraWebhook.ts:112–131` overwrites tracking from Amphora payloads. Existing code documents conflicting domestic carrier data (`amphora-sync/route.ts:153–158`).

   **A—recommended:** persist explicit field authority: Correos registration owns its tracking; Amphora supplies warehouse lifecycle. **B:** store provider observations separately and derive an authoritative projection. Both require a conflicting-carrier test.