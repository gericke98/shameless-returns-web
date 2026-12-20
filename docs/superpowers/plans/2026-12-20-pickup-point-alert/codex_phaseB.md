codex
# Phase B — Plan review, round 1

**Verdict — CHANGE BEFORE BUILD.** Rev 2 is directionally sound as a shipment-observation and operational-review system. It still contains PATCH mechanisms in parcel identity, discovery, DHL authority, notification eligibility and dispatch concurrency.

I would approve a revised foundation build without customer dispatch or Shopify writes. The remaining changes are structural, even within that narrower scope.

Reviewed read-only at `e92ef22`. Below, `P` denotes `docs/superpowers/plans/2026-12-20-pickup-point-alert.md`.

## Findings against Phase A

| Mechanism | Judgment | Required decision |
|---|---|---|
| Separate outbound registry | AGREE · FOUNDATION | Keep independent of return tracking. `P:32–44`, `app/api/cron/tracking-sync/route.ts:19–44`. |
| Parcel identity | CHANGE · PATCH | Replace the order/carrier/number composite. `P:38–41`. |
| Discovery | CHANGE · PATCH | Remove rolling-window completeness assumptions and age-based closure. `P:42–43`. |
| CTT/GLS exclusion | AGREE · FOUNDATION | Remove their unsupported classification paths completely. `P:15–17,45–47`. |
| DHL classification | CHANGE · PATCH | Distinguish provider-reported status from verified physical custody. `P:45–51`. |
| Observation history | MISSED · PATCH | Persist immutable observations and versioned projections. `P:40–41,58`. |
| Notification uniqueness | AGREE · FOUNDATION | Preserve parcel/purpose uniqueness once parcel identity is fixed. `P:52–54`. |
| Dispatch ownership | CHANGE · PATCH | Fence dispatch and result recording, including takeover and invalidation. `P:54–58`. |
| Postmark reconciliation | AGREE · FOUNDATION | At-most-once automatic dispatch, explicit uncertain outcomes. `P:55–57`. |
| Deadline and email eligibility | CHANGE · PATCH | Remove unsupported customer actions and incomplete pickup notices. `P:59–63`. |
| Shopify writes deferred | AGREE · FOUNDATION | Preserve the prohibition. `P:29–30,64–67`. |
| Discrepancy alerts | CHANGE · PATCH | Report evidence without alleging a fulfillment-specific discrepancy absent binding. `P:64–66`. |
| Scheduling and coverage | CHANGE · PATCH | Use private schedules and durable coverage accounting. `P:36,68–71`. |

### 1. Registry and discovery

`UNIQUE(amphora_order_id, carrier_code, leg_number)` identifies a tracking reference within an order. A relabel or additional leg can create another notification entitlement for the same parcel.

Use tenant-scoped Amphora fulfillment IDs as **fulfillment** identities. Obtain a producer-owned physical parcel identifier before assigning parcel-level notification rights. Store carrier references separately. Without that identifier, persist unresolved shipment records and observations.

Amphora documents fulfillment identity and tracking fields separately (`company-api.yaml:4708–4714,4815–4823`). The standard Shopify order relationship is valid (`lib/server/amphora.ts:143–150`).

An order created 31 days ago and shipped today disappears from discovery. A delayed shipment can remain unresolved after 45 days. Use authenticated `fulfillment_to_shipped`, paginated reconciliation including historical omissions, and durable unresolved IDs (`company-api.yaml:392–411,1910–1938`). Age can trigger review, never establish disposition.

### 2. DHL and the draft classifiers

**The critical disagreement with rev 2 is that a fixture validates an observation, not an entire carrier mapping.**

The [17TRACK reference](https://plus.17track.net/docs/guides/reference-data) defines normalized statuses. Ana demonstrates that their application can nevertheless be wrong (`track17_gettrackinfo_4cases_before.json:706–716`).

Hungary establishes `7041`, `DeliveryFailure_NoBody` and `Delivered_Other` on one shipment. Its delivery description says shipment address. Its location is merely `HU` (`:1228–1253,1274–1277`). It establishes neither pickup availability nor independently verified recipient collection.

Required draft changes:

- `lib/parcelSources.ts:30–45,85–97` — **PATCH**. Delete CTT descriptions and URL-derived binding. The official list’s omissions do not prove exhaustiveness.
- `lib/parcelSources.ts:46–55,98–99` — **PATCH**. Remove `trustSubStatus` and `deliveredIsReceipt`. The DHP branch also applies to every destination despite `P:47` specifying abroad. Require documented service-to-provider ownership.
- `lib/parcelState.ts:45–63,104–117` — **FOUNDATION** for timestamp validation and conflict rejection. Newest occurrence alone still requires documented chronology and current-source validity.
- `lib/parcelState.ts:66–88` — **PATCH**. Preserve rejection, invalid address, returning and returned as distinct observations. Use own-key lookup so inherited properties cannot classify unknown values.
- `lib/parcelState.ts:95–102,118–124` — **PATCH**. Provider plus instant is not event identity. Validate the requested shipment binding, sync status and freshness. Persist observation UUIDs, source timestamps and projection versions. Conflicting locations cannot authorize pickup instructions.

The corrected GLS registrations returned `-18019909` (`track17_gls_after_change.json:4–19`). This supports withholding automation. It does not establish permanent GLS incompatibility.

### 3. Notification ledger and customer actions

**There is a dispatch race.** Worker A claims an eligible notice. Worker B records collection. Worker A dispatches because eligibility was checked only before claiming (`P:54–58`).

Reuse the existing ownership-generation fence (`drizzle/0008_settlement_lease_generation.sql:1–17`) and Neon transactions (`db/drizzle.ts:76–103`). Atomically invalidate superseded work. Immediately before dispatch, revalidate fresh evidence, parcel version, recipient, deadline, owner and generation. Recover abandoned pre-dispatch claims. Reconcile abandoned dispatched operations without automatic resend.

[Postmark confirms it lacks idempotency keys](https://postmarkapp.com/support/article/what-is-an-idempotency-key). Only definitive rejection establishes non-acceptance.

`lib/parcelState.ts:128–136` is **PATCH**. Adding fixed milliseconds ignores service calendars, notice dates, timezone and deadline revisions. `P:59–63` also silently relaxes `brief.md:13–15,29–30`. Require actionable location, instructions and deadline for the specified pickup email. A failed attempt must not consume the pickup entitlement.

### 4. Operations, scheduling and acceptance

Keep Shopify read-only. An unrelated fulfillment’s delivery can produce a false discrepancy under `P:64–66`. Without binding, raise an order-level investigation with both observations. Correct the contradictory D2 default (`P:64,76`).

Use [Vercel Schedules](https://vercel.com/docs/schedules) with private `handleSchedule` (`vercel-schedules/SKILL.md:120–130,291–305`). Persist registration ownership, quota expenditure, uncovered shipments and reconciliation progress. A disabled sender cannot substitute for eligibility.

No agent primitive is warranted. Deterministic routing and PostgreSQL ownership already fit (`langchain-build-agent/SKILL.md:102–122`).

Expand `P:80–86` with relabels, late shipment, stale sync, same-instant corrections, multi-fulfillment discrepancies, collection between claim and dispatch, expired ownership and ambiguous acceptance.

**Approval boundary:** build the corrected registry, DHL reported observations, review cases, ops outbox and fenced notification schema. Exclude customer dispatch from this build. Ana’s acceptance criterion and authoritative receipt projection remain unresolved.

## Files opened

Targeted inspection of larger files, including all requested input categories.

- Scratchpad `codex/{phaseA_prompt,phaseA_final,brief,17track_docs_summary}.md`, `claims.md`, `live/{amphora_orders_4cases,amphora_45d_summary,shopify_314503,shopify_314421,shopify_313779,shopify_313865,track17_gettrackinfo_4cases_before,track17_gls_after_change}.json`.
- Worktree plan `P`, `lib/{parcelState,parcelSources,returnWindow,emails,trackingUpdate,trackingStatus}.ts`, `lib/server/{opsAlertOutbox,opsAlert,amphoraListing,amphora,serviceEnv,identity}.ts`, `lib/settlement/shopify.ts`, `lib/i18n/index.ts`, `app/api/cron/tracking-sync/route.ts`, `db/{schema,drizzle}.ts`, `vercel.json`, `tests/support/pg16.ts`, all 18 `drizzle/*.sql` files through `0016b`.
- `shameless-agent/docs/amphora/company-api.yaml`, `tools/track.py`, `docs/agent-gateway/{GLS-TRACKING-PLAN,CARRIER-PAGES-PLAN}.md`.
- Installed `langchain-build-agent`, `shopify-admin`, `vercel-schedules` SKILL.md files and `project_self_tracking_17track_verifier.md`.

`.claude/skills/` is absent. Carrier contracts, producer parcel bindings and merchant configuration remain unverified. No files changed or external mutations performed.
tokens used
44,332
# Phase B — Plan review, round 1

**Verdict — CHANGE BEFORE BUILD.** Rev 2 is directionally sound as a shipment-observation and operational-review system. It still contains PATCH mechanisms in parcel identity, discovery, DHL authority, notification eligibility and dispatch concurrency.

I would approve a revised foundation build without customer dispatch or Shopify writes. The remaining changes are structural, even within that narrower scope.

Reviewed read-only at `e92ef22`. Below, `P` denotes `docs/superpowers/plans/2026-12-20-pickup-point-alert.md`.

## Findings against Phase A

| Mechanism | Judgment | Required decision |
|---|---|---|
| Separate outbound registry | AGREE · FOUNDATION | Keep independent of return tracking. `P:32–44`, `app/api/cron/tracking-sync/route.ts:19–44`. |
| Parcel identity | CHANGE · PATCH | Replace the order/carrier/number composite. `P:38–41`. |
| Discovery | CHANGE · PATCH | Remove rolling-window completeness assumptions and age-based closure. `P:42–43`. |
| CTT/GLS exclusion | AGREE · FOUNDATION | Remove their unsupported classification paths completely. `P:15–17,45–47`. |
| DHL classification | CHANGE · PATCH | Distinguish provider-reported status from verified physical custody. `P:45–51`. |
| Observation history | MISSED · PATCH | Persist immutable observations and versioned projections. `P:40–41,58`. |
| Notification uniqueness | AGREE · FOUNDATION | Preserve parcel/purpose uniqueness once parcel identity is fixed. `P:52–54`. |
| Dispatch ownership | CHANGE · PATCH | Fence dispatch and result recording, including takeover and invalidation. `P:54–58`. |
| Postmark reconciliation | AGREE · FOUNDATION | At-most-once automatic dispatch, explicit uncertain outcomes. `P:55–57`. |
| Deadline and email eligibility | CHANGE · PATCH | Remove unsupported customer actions and incomplete pickup notices. `P:59–63`. |
| Shopify writes deferred | AGREE · FOUNDATION | Preserve the prohibition. `P:29–30,64–67`. |
| Discrepancy alerts | CHANGE · PATCH | Report evidence without alleging a fulfillment-specific discrepancy absent binding. `P:64–66`. |
| Scheduling and coverage | CHANGE · PATCH | Use private schedules and durable coverage accounting. `P:36,68–71`. |

### 1. Registry and discovery

`UNIQUE(amphora_order_id, carrier_code, leg_number)` identifies a tracking reference within an order. A relabel or additional leg can create another notification entitlement for the same parcel.

Use tenant-scoped Amphora fulfillment IDs as **fulfillment** identities. Obtain a producer-owned physical parcel identifier before assigning parcel-level notification rights. Store carrier references separately. Without that identifier, persist unresolved shipment records and observations.

Amphora documents fulfillment identity and tracking fields separately (`company-api.yaml:4708–4714,4815–4823`). The standard Shopify order relationship is valid (`lib/server/amphora.ts:143–150`).

An order created 31 days ago and shipped today disappears from discovery. A delayed shipment can remain unresolved after 45 days. Use authenticated `fulfillment_to_shipped`, paginated reconciliation including historical omissions, and durable unresolved IDs (`company-api.yaml:392–411,1910–1938`). Age can trigger review, never establish disposition.

### 2. DHL and the draft classifiers

**The critical disagreement with rev 2 is that a fixture validates an observation, not an entire carrier mapping.**

The [17TRACK reference](https://plus.17track.net/docs/guides/reference-data) defines normalized statuses. Ana demonstrates that their application can nevertheless be wrong (`track17_gettrackinfo_4cases_before.json:706–716`).

Hungary establishes `7041`, `DeliveryFailure_NoBody` and `Delivered_Other` on one shipment. Its delivery description says shipment address. Its location is merely `HU` (`:1228–1253,1274–1277`). It establishes neither pickup availability nor independently verified recipient collection.

Required draft changes:

- `lib/parcelSources.ts:30–45,85–97` — **PATCH**. Delete CTT descriptions and URL-derived binding. The official list’s omissions do not prove exhaustiveness.
- `lib/parcelSources.ts:46–55,98–99` — **PATCH**. Remove `trustSubStatus` and `deliveredIsReceipt`. The DHP branch also applies to every destination despite `P:47` specifying abroad. Require documented service-to-provider ownership.
- `lib/parcelState.ts:45–63,104–117` — **FOUNDATION** for timestamp validation and conflict rejection. Newest occurrence alone still requires documented chronology and current-source validity.
- `lib/parcelState.ts:66–88` — **PATCH**. Preserve rejection, invalid address, returning and returned as distinct observations. Use own-key lookup so inherited properties cannot classify unknown values.
- `lib/parcelState.ts:95–102,118–124` — **PATCH**. Provider plus instant is not event identity. Validate the requested shipment binding, sync status and freshness. Persist observation UUIDs, source timestamps and projection versions. Conflicting locations cannot authorize pickup instructions.

The corrected GLS registrations returned `-18019909` (`track17_gls_after_change.json:4–19`). This supports withholding automation. It does not establish permanent GLS incompatibility.

### 3. Notification ledger and customer actions

**There is a dispatch race.** Worker A claims an eligible notice. Worker B records collection. Worker A dispatches because eligibility was checked only before claiming (`P:54–58`).

Reuse the existing ownership-generation fence (`drizzle/0008_settlement_lease_generation.sql:1–17`) and Neon transactions (`db/drizzle.ts:76–103`). Atomically invalidate superseded work. Immediately before dispatch, revalidate fresh evidence, parcel version, recipient, deadline, owner and generation. Recover abandoned pre-dispatch claims. Reconcile abandoned dispatched operations without automatic resend.

[Postmark confirms it lacks idempotency keys](https://postmarkapp.com/support/article/what-is-an-idempotency-key). Only definitive rejection establishes non-acceptance.

`lib/parcelState.ts:128–136` is **PATCH**. Adding fixed milliseconds ignores service calendars, notice dates, timezone and deadline revisions. `P:59–63` also silently relaxes `brief.md:13–15,29–30`. Require actionable location, instructions and deadline for the specified pickup email. A failed attempt must not consume the pickup entitlement.

### 4. Operations, scheduling and acceptance

Keep Shopify read-only. An unrelated fulfillment’s delivery can produce a false discrepancy under `P:64–66`. Without binding, raise an order-level investigation with both observations. Correct the contradictory D2 default (`P:64,76`).

Use [Vercel Schedules](https://vercel.com/docs/schedules) with private `handleSchedule` (`vercel-schedules/SKILL.md:120–130,291–305`). Persist registration ownership, quota expenditure, uncovered shipments and reconciliation progress. A disabled sender cannot substitute for eligibility.

No agent primitive is warranted. Deterministic routing and PostgreSQL ownership already fit (`langchain-build-agent/SKILL.md:102–122`).

Expand `P:80–86` with relabels, late shipment, stale sync, same-instant corrections, multi-fulfillment discrepancies, collection between claim and dispatch, expired ownership and ambiguous acceptance.

**Approval boundary:** build the corrected registry, DHL reported observations, review cases, ops outbox and fenced notification schema. Exclude customer dispatch from this build. Ana’s acceptance criterion and authoritative receipt projection remain unresolved.

## Files opened

Targeted inspection of larger files, including all requested input categories.

- Scratchpad `codex/{phaseA_prompt,phaseA_final,brief,17track_docs_summary}.md`, `claims.md`, `live/{amphora_orders_4cases,amphora_45d_summary,shopify_314503,shopify_314421,shopify_313779,shopify_313865,track17_gettrackinfo_4cases_before,track17_gls_after_change}.json`.
- Worktree plan `P`, `lib/{parcelState,parcelSources,returnWindow,emails,trackingUpdate,trackingStatus}.ts`, `lib/server/{opsAlertOutbox,opsAlert,amphoraListing,amphora,serviceEnv,identity}.ts`, `lib/settlement/shopify.ts`, `lib/i18n/index.ts`, `app/api/cron/tracking-sync/route.ts`, `db/{schema,drizzle}.ts`, `vercel.json`, `tests/support/pg16.ts`, all 18 `drizzle/*.sql` files through `0016b`.
- `shameless-agent/docs/amphora/company-api.yaml`, `tools/track.py`, `docs/agent-gateway/{GLS-TRACKING-PLAN,CARRIER-PAGES-PLAN}.md`.
- Installed `langchain-build-agent`, `shopify-admin`, `vercel-schedules` SKILL.md files and `project_self_tracking_17track_verifier.md`.

`.claude/skills/` is absent. Carrier contracts, producer parcel bindings and merchant configuration remain unverified. No files changed or external mutations performed.
