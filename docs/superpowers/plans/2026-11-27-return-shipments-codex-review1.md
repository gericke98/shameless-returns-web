**Not ship. No P0 established.** The ownership change is necessary, but the plan leaves lifecycle and migration defects.

Records first: HEAD is `b6b39af`; only the three plan/review documents differ from `76ee0a2`. I read both plans, DR’s prior review, and RS’s existing named files. `.claude/skills/`, migration `0017`, the proposed defect files, and RS’s “inventory §D” are absent. Production DDL and live RET behavior remain unverified; Amphora’s published YAML was inaccessible. No files changed.

I consulted the Shopify/Postgres skills and official docs. Both acceptance functions **can** insert shipments atomically: make their guarded `UPDATE … RETURNING` feed an `INSERT` CTE. PostgreSQL supports this; Neon’s HTTP transport does not prevent it (`lib/server/submissionScope.ts:180,196`). [PostgreSQL documentation](https://www.postgresql.org/docs/current/queries-with.html#QUERIES-WITH-MODIFYING).

Here **RS** means [the reviewed plan](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/docs/superpowers/plans/2026-11-27-return-shipments-plan.md).

| Mechanism | Judgment |
|---|---|
| Shipment table + atomic creation | **FOUNDATION**, incomplete coverage/integrity (RS:28,44) |
| Booking claim | **FOUNDATION** exclusion; **PATCH** lifecycle (RS:32) |
| Submission-scoped item lists | **FOUNDATION** (RS:51) |
| `external_id = submission_id` | **FOUNDATION** (RS:53) |
| Matcher redesign | **FOUNDATION** new identity; **PATCH** historical mapping (RS:63) |
| Webhook using stored RET ID | **FOUNDATION** (RS:67) |
| Cancellation per submission | **PATCH** as specified (RS:58) |
| Backfill rules | **PATCH** (RS:77) |
| Expand/contract rollout | **PATCH** cutover/rollback (RS:82,102) |
| RET verification | **FOUNDATION** gate; **PATCH** negative branch (RS:87) |

**Mechanical inventory.** I ran the requested searches, including camelCase timestamp variants, excluding `node_modules`, `.next`, `docs`, `.git`, and the dependency lockfile: **1,502 matching lines across 151 files**. Additional consumers/contracts not explicitly moved by §3/§4:

- `app/[id]/clientOrder.tsx:52` — order-scoped tracking panels.
- `lib/returnOutcome.ts:49` — order-scoped success/tracking.
- `lib/pinSelfTracking.ts:30` — approves derived SHP ID.
- `lib/selfReturnNudges.ts:30` — old method/submission-time fields.
- `lib/trackingUpdate.ts:81` — parcel identity derived from locator content.
- `lib/amphoraWebhook.ts:145` — old tracking-attempt field writer.
- `scripts/amphora-request-pickup.ts:230,234` — ownership by populated external ID; selects first matching **name**.
- `types/index.ts:218` — dashboard shipment fields remain on `DashboardOrder`.

Other matches include tests, comments, transport DTOs, pricing choices, and Shopify return statuses—not additional `orders` shipment readers/writers.

Required corrections:

1. **P1 — Historical backfill cannot reuse D1 indiscriminately.** RS:79 promises the same legacy mechanism, but `legacy.ts:94` refuses refunded rows; `:105` excludes standing reconciliations. `legacyTerms.ts:86` recalculates current prices/fees. Settled history must not become a fresh accepted payment obligation. **Root fix:** reuse reconciled records or introduce explicit non-payable historical recording, preserving settlement evidence. Inventory every submission state and every accepted-row insertion path, including `legacy.ts:60,204`, not only the two accept functions.

2. **P1 — “Exactly one accepted submission” does not establish historical ownership.** RS:77,82 assigns all order labels through that count. Earlier cancelled submissions can own retained labels (`db/schema.ts:173`); accepted submissions with no shipment state are omitted entirely. Existing matcher explicitly documents Amphora-recreated records with null external IDs (`amphoraReturnMatch.ts:17`). **Root fix:** persisted, audited mappings by submission, Shopify return, label registration, and Amphora record IDs; unresolved ownership blocks cutover. Never map history merely by cardinality.

3. **P1 — Cutover loses concurrent writes; rollback reads stale data.** RS:102 backfills before deploying while old writers remain active. Stripe still writes shipment state through lane functions (`stripe/route.ts:304`); crons also mutate it. **Root fix:** define a drained write barrier and final reconciliation before switching authority. Retained, unwritten columns do not provide rollback safety; rollback needs an explicit data reconciliation procedure.

4. **P1 — Acceptance can strand work before the booking claim.** Stripe returns immediately on duplicate acceptance (`stripe/route.ts:268`), calls lanes directly (`:304`), and recovery handles settlement approvals/operations (`recovery.ts:51,75`). A crash after acceptance but before claiming triggers neither completion nor RS’s stale-claim alert. Correos registration and Amphora preregistration are also separate effects (`shipping.ts:327,415`). **Root fix:** acceptance persists all pending obligations; record and reconcile each external effect independently, with booking serialized against cancellation.

5. **P1 — Customer paths still lack submission identity and pending states.** Success identifies only the order (`success/page.tsx:26`); tracking input has no submission ID (`submitTracking.ts:23`), and `activeSelfSubmission` refuses multiple matches (`submissionScope.ts:455`). **Root fix:** carry and ownership-check explicit submission IDs through checkout success, tracking, cancellation, panels, and email links. Distinguish awaiting acceptance, accepted/unbooked, booked, and cancelled; never choose “latest.”

6. **P1 — Cancellation changes are insufficient.** Input names only the order (`cancelReturn.ts:19`); membership claims every current submission (`submissionCancellation.ts:107`). Deleting `resetOrderReturnStatements` also deletes its **product reset**, leaving cancelled lines confirmed (`submissionScope.ts:401`). **Root fix:** explicit submission selection, its payment/Shopify/Amphora reversals, and atomic reset of only its owned lines.

7. **P1 — Domestic SELF lifecycle remains unobserved.** Amphora sync skips Spain (`amphora-sync/route.ts:168`); tracking sync skips non-Correos carriers (`tracking-sync/route.ts:172`). **Root fix:** synchronization authority follows shipment ownership/method, preserving owned Correos tracking. Cadences are 15-minute sync/recovery, daily 07:00 auto-approve and 08:00 tracking (`vercel.json:5,17,21,25`); rollout verification must cover those actual cycles.

8. **P1 — §6’s negative branch cannot support new returns.** Domestic approval already passes `created.id` (`amphoraReturn.ts:373`), contradicting “today we send SHP.” Legacy-only SHP calls cannot operate new UUID-owned returns if RET calls fail. **Root fix:** verify approve and cancel separately; block deployment until submission-addressable operations are established.

9. **P2 — Identity integrity remains procedural.** RS:29’s insertion convention is not a database constraint. **Root fix:** enforce submission/order ownership and unique stored Amphora identities; reject duplicate matcher candidates. Freeze the original variant or join through the stable product-row ID—`submission_lines` contains the replacement variant, not the original (`0006_return_submissions.sql:58`). Replace locator-based identity resets with explicit shipment/attempt identity.