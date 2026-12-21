codex
# Phase A — Independent design review

**Verdict: DO NOT SHIP against the current evidence.**

Reviewed `feat/pickup-point-alert` at `e92ef22`, independently of the coordinator’s plan. Read-only. No files changed, customer emails sent, Shopify mutations executed, or tracking quota consumed.

The root problem is bigger than missed pickup notifications. **There is no reliable, parcel-level record of whether the customer actually received the shipment.** Both the notification system and the return window need that record.

## 1. Tracking authority — FOUNDATION

Use Amphora for shipment discovery, the final-mile carrier for physical custody, and Shopify for commerce identity and delivery projection.

Neither Amphora nor Shopify can currently establish physical delivery reliably.

| Case | Amphora | Shopify | Carrier evidence | Correct decision now |
|---|---|---|---|---|
| #314503 Ana | FULFILLED | DELIVERED, Dec 4 | CTT Portugal waiting Dec 4, returning Dec 15 | Suppress email. Investigate false delivery. |
| #314421 Inés | FULFILLED, refused | ATTEMPTED_DELIVERY | GLS history unavailable through current registration | Suppress email. Record return evidence and reconcile. |
| #313779 Hungary | SHIPPED_PUDO | IN_TRANSIT | DHL reports delivery to shipment address Dec 3 | Suppress email. Verify recipient delivery before writing. |
| #313865 Luna | SHIPPED_PUDO | DELIVERED through manual correction | Earlier GLS pickup event, subsequent contradictory events | Suppress email. Preserve existing correction. |

Evidence:

- `amphora_orders_4cases.json:4-5,67,75-76,146-147,206,221-222`
- `shopify_314503.json:18-31,68-72`
- `shopify_314421.json:18-31,68-72`
- `shopify_313779.json:18-31`
- `shopify_313865.json:198-254`
- `track17_gettrackinfo_4cases_before.json:617-620,689-716,1243-1253`

Amphora’s own specification is particularly revealing. `Order.internal_status` describes `FULFILLED` as successful delivery, while the fulfillment webhook explicitly includes rejected shipments among its final states. `company-api.yaml:2631-2634,1940-1949`.

**PATCH:** restricting discovery to `SHIPPED` and `SHIPPED_PUDO`, excluding Shopify-delivered orders, or trusting either system’s final status as customer receipt. All three lose Ana.

## 2. Tracking source per carrier — FOUNDATION, with unresolved access requirements

I would procure structured final-mile tracking through the carrier contract holder, normally Amphora, before building automated customer actions.

| Carrier | Recommended production source | Existing evidence and limitations |
|---|---|---|
| GLS Spain | Contracted GLS tracking feed with event codes and parcel identifiers | Existing gateway reader demonstrates structured `state.code` and `tracking[].code`. Its authorization and volume assumptions cover individual support inquiries. |
| DHL / DHP | Authorized DHL tracking API covering international final-mile events | Existing Spain reader loses international history. API access was rejected. 17TRACK carrier `7041` provides useful corroboration. |
| CTT Portugal | CTT Portugal final-mile feed with native event codes and collection details | Essential for Ana. CTT Express delivery is insufficient. The Portugal page was challenged. |
| CTT Spain | CTT Express structured tracking feed for shipments where it owns final delivery | Existing reader demonstrates event codes. Require explicit confirmation of final-mile ownership. |
| UPS | Authorized UPS tracking API or contracted structured feed | Existing page reader unavailable. 17TRACK `100002` is an existing secondary source. |
| Correos | Existing authenticated Correos integration, extended to consume documented event codes | Credentials already exist. Current return-tracking parser relies on descriptions. |

Sources: `GLS-TRACKING-PLAN.md:6-19,27-39`, `CARRIER-PAGES-PLAN.md:5-17,33-47`, `tools/track.py:17-32,132-137`, `lib/server/serviceEnv.ts:136-143`, `lib/trackingStatus.ts:151-177`.

### 17TRACK decision

**FOUNDATION:** use 17TRACK as a secondary observation source where its specific carrier mapping has been validated. Explicitly register the correct carrier and required destination fields. Use its documented webhook and registration primitives.

**PATCH:** purchase 17TRACK and treat its normalized statuses as universal delivery truth.

For Ana, the same `Delivered_Other` classification covers both an available-for-collection event and an unsuccessful delivery. The pickup milestone is null.

- `track17_gettrackinfo_4cases_before.json:431-434,689-692,706-716`
- `17track_docs_summary.md:5-7`

GLS auto-detection also registered both Spanish shipments under Swiss Post. The prior successful GLS experiment used `100189` with `destination_postal_code`. That experiment deserves verification against the two actual GLS cases.

- `track17_gettrackinfo_4cases_before.json:946-1013,1603-1670`
- `project_self_tracking_17track_verifier.md:17-21`

### Cost

The observed 45-day volume represents approximately 2,361 shipped parcels across the listed carriers, about 1,574 per 30 days at that peak rate. Multi-leg registrations increase consumption.

Only 24 free credits remained on December 20. The API documentation charges one credit for a new carrier-number registration, including a successful carrier change. This contradicts the memory note’s statement that carrier changes are free. I would budget against the [current API quota documentation](https://plus.17track.net/docs/guides/authentication).

No verified monetary price or contracted carrier quota was available. Obtain commercial terms before choosing a paid provider.

Evidence: `claims.md:14-22`, `amphora_45d_summary.json:2-12`, `17track_docs_summary.md:2-7`.

## 3. Classification without regex — FOUNDATION only for contractual vocabulary

**An exact-string table over a genuinely closed, carrier-defined status vocabulary is FOUNDATION. An exact-string table over descriptions observed in fixtures is PATCH.**

The distinction is whether the provider defines those strings as machine-readable semantic values.

| Mechanism | Judgment |
|---|---|
| Documented carrier enum or event code mapped exhaustively to a domain state | **FOUNDATION** |
| Documented closed string enum, even if its values happen to be human-readable | **FOUNDATION** |
| Exact matching against Portuguese sentences captured in real events | **PATCH** |
| Regex, substring matching, translated descriptions, or LLM interpretation | **PATCH** |
| Assuming every `DELIVERED` means recipient collection | **PATCH** |
| Inferring a handoff from the number format or time proximity | **PATCH** |

Fixtures demonstrate behavior and catch regressions. They cannot establish that a vocabulary is closed.

The existing `trackingPhase()` normalizes text and applies patterns. `parseCorreosTracking()` also selects the last array element. Neither mechanism belongs in this outbound decision path. `lib/trackingStatus.ts:54-68,151-177`.

### Proposed domain states

Persist an explicit carrier observation and project it into one of these states.

| State | Required meaning | Customer action |
|---|---|---|
| `IN_TRANSIT` | Carrier is transporting the parcel | None |
| `DELIVERY_ATTEMPT_FAILED` | Delivery attempt failed | Only communicate a documented customer action |
| `AWAITING_COLLECTION` | Recipient can collect at an identified location | Initial notification and eligible reminder |
| `CUSTOMER_ACTION_REQUIRED` | Carrier specifies a concrete action | Appropriate instructions |
| `COLLECTED` | Confirmed recipient collection | Cancel pending notifications |
| `DELIVERED_TO_RECIPIENT` | Confirmed final recipient delivery | Cancel pending notifications |
| `RETURNING` | Return journey has started | Cancel pending notifications |
| `RETURNED` | Returned to sender | Cancel pending notifications |
| `UNKNOWN` / `CONFLICT` | Insufficient or contradictory evidence | Operational review |

A failed attempt and a parcel available for collection are distinct facts. A parcel held in a sorting facility is another distinct fact.

Use the carrier’s authoritative current state or documented event ordering. Preserve source sequence, occurrence time, ingestion time, and corrections separately. Conflicting observations without a defined ordering become `CONFLICT`. Never resolve them by array position, arbitrary ranking, or ingestion order.

The existing return milestone ranking is unsuitable here because physical custody can change in several directions. `lib/trackingUpdate.ts:70-102`.

## 4. Shipment discovery and scheduling — FOUNDATION

Use an independent outbound shipment registry.

The current `tracking-sync` is a daily domestic **return** notification job. Its data population excludes ordinary outbound customers who have never opened the returns portal.

Evidence: `app/api/cron/tracking-sync/route.ts:19-44`, `vercel.json:23-26`, `db/schema.ts:18-27`.

### Discovery

1. Subscribe to Amphora’s authenticated `fulfillment_to_shipped` webhook.
2. Upsert the shipment using stable external identifiers.
3. Reconcile against complete paginated Amphora `/orders` data.
4. Retain every unresolved shipment until authoritative physical disposition is established.
5. Record missing carrier bindings, unavailable tracking, and incomplete pages as explicit operational failures.

Amphora supports `ids`, `created_after`, and `next_url`. Its documented creation filter cannot discover every subsequent change to an older order. Maintain unresolved order IDs and periodically reconcile the historical population, including missed webhook deliveries.

Evidence: `company-api.yaml:65-75,384-441,1910-1938,4708-4714,4815-4823`.

Reuse the pagination validation in `lib/server/amphoraListing.ts:272-303`, generalized to an explicitly allowed endpoint. Its current path is `/returns`.

Reuse `amphoraWebhookEnv()` and the existing verified server identity boundary. Webhook authentication establishes the sender. The payload still needs an independently verified order and parcel binding. `lib/server/serviceEnv.ts:130-134`, `lib/server/identity.ts:90-105`.

### Scheduling primitive

Use a private **Vercel Schedule** with `handleSchedule` and a `schedule/v1beta` function target. Run discovery reconciliation and due-work selection every 15 minutes, subject to contracted carrier freshness and capacity.

Persist schedule execution IDs for operational deduplication. Customer-message uniqueness belongs to the parcel ledger.

The schedule must withstand overlapping executions, delayed occurrences and duplicate delivery. Bound each invocation’s work and persist its progress.

Official skill: `~/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/vercel-schedules/SKILL.md:120-130,135-164,291-315,321-326`. [Vercel Schedules](https://vercel.com/docs/schedules).

**PATCH:** adding another loop inside the existing daily return cron, scanning only a rolling creation-date window, or treating the schedule execution ID as the customer-message identity.

## 5. Parcel identity and Shopify binding — FOUNDATION

This is a prerequisite for both outbound email and delivery writes.

### Stable identities

| Entity | Identity |
|---|---|
| Store | Shopify Shop GID |
| Order | Shopify Order GID and verified legacy resource ID |
| Amphora order | Tenant ID plus Amphora order ID |
| Amphora fulfillment | Tenant ID plus fulfillment ID |
| Physical parcel | Immutable parcel ID assigned by the shipment producer, bound to an internal UUID |
| Carrier leg | Parcel ID plus explicit carrier shipment or consignment ID |
| Carrier event | Provider identity plus documented immutable event ID, where available |
| Shopify fulfillment | Shopify Fulfillment GID |
| Notification | Store ID, parcel ID, notification purpose |
| Delivery operation | Store ID, fulfillment GID, delivery operation kind |

The internal parcel UUID must be bound to a unique producer-side parcel identity. Minting a fresh UUID on each observation would merely move the duplication problem.

A tracking number is a carrier reference. Multiple references can belong to one physical parcel, and a fulfillment can cover multiple parcels.

### Order linkage

The existing repo has the correct standard-order relationship.

`lib/server/amphora.ts:143-150` constructs the Amphora order ID from the Shopify legacy order ID using the established `SHP ` namespace.

All four captures support this relationship. For example, Ana has Amphora order `SHP 13646432895302` and Shopify Order GID ending in `13646432895302`.

Evidence: `amphora_orders_4cases.json:146-147`, `shopify_314503.json:6`.

### Fulfillment linkage

The order relationship alone does not establish which fulfillment contains the physical parcel.

Ana demonstrates why tracking-number manipulation is unsafe.

| Field | Observed reference |
|---|---|
| Amphora carrier number | `0082800082809774578167001` |
| Shopify tracking number | `0082800082809774578167` |
| CTT Portugal object reference | `DS265609414PT` |

Evidence: `amphora_orders_4cases.json:195-198`, `shopify_314503.json:27-31`.

The Amphora tracking reference also appears in the Shopify tracking URL’s `t` parameter. That is valuable evidence for investigating the integration contract. It becomes an acceptable structured reference only if the producer confirms its semantics and uniqueness.

**Root fix:** have the integration that creates the Shopify fulfillment persist the explicit relationship between Amphora fulfillment, physical parcel, carrier legs, and Shopify fulfillment GID. Use producer-supplied metadata or a durable integration mapping.

For historical records, accept a uniquely verified common identifier under a documented contract or an audited human binding with evidence.

**PATCH:** stripping trailing digits, prefix matching, selecting the first fulfillment, assuming a single fulfillment always identifies the parcel, or joining on order display names.

The available Amphora schema exposes a fulfillment ID and tracking fields. It does not establish the required Shopify fulfillment cross-reference. `company-api.yaml:4708-4714,4805-4840`.

## 6. Persistence and concurrency — FOUNDATION

Add dedicated outbound tables through the existing SQL migration and Drizzle mechanism.

| Table | Responsibility |
|---|---|
| `outbound_parcels` | Immutable parcel identity, current custody state and state version |
| `outbound_carrier_legs` | Explicit carrier shipment references and final-mile ownership |
| `outbound_fulfillment_bindings` | Verified parcel-to-Shopify fulfillment relationships |
| `outbound_observations` | Source evidence, event identity, chronology and classification version |
| `outbound_notifications` | Initial and reminder operations, dispatch ownership and provider evidence |
| `outbound_delivery_operations` | Shopify delivery operations and reconciliation |
| `outbound_review_cases` | Missing identity, conflicts, uncertain external outcomes and recorded decisions |

Enforce database uniqueness for producer identities and notification purposes.

The email uniqueness constraint is **`(shop_id, parcel_id, purpose)`**, with purposes `INITIAL` and `REMINDER`.

The brief’s proposed `(order_id, carrier_event_id)` is **PATCH** for this requirement. An order may contain several parcels. One waiting parcel may emit several carrier events. 17TRACK’s documented event shape does not even expose an immutable event ID.

Evidence: `brief.md:13-15,26,29-30`, `17track_docs_summary.md:6`.

### Transaction protocol

Reuse the settlement ledger’s concurrency model.

1. Lock the parcel row in a fixed Neon transaction.
2. Validate the new observation against the recorded provider state.
3. Update the state version and invalidate obsolete pending work atomically.
4. Insert the eligible notification under the unique constraint.
5. Claim it using an atomic conditional update with an owner UUID and lease generation.
6. Immediately before dispatch, read fresh authoritative carrier evidence. Recheck the parcel version, eligibility, recipient, deadline and ownership.
7. Persist the transition to `DISPATCHED` before crossing the network boundary.
8. Record the external result under the same ownership fence.

A worker takeover can reclaim pre-dispatch work. It cannot turn a possibly executed external operation back into an unsent operation.

Official primitives are PostgreSQL unique constraints, row locks, conditional updates and the existing Neon batched transaction API.

Evidence: `db/drizzle.ts:76-103`, `db/schema.ts:377-398`, `drizzle/0007_settlement_operations.sql:13-18,50-85`, `drizzle/0008_settlement_lease_generation.sql:1-17`.

## 7. Email delivery and exactly-once semantics — FOUNDATION with a provider limitation

Returns-web already sends customer email directly through Postmark.

Reuse:

- Sender `hello@shamelesscollective.com`.
- Postmark transactional stream `outbound`.
- Existing HTML and text template conventions.
- Existing ES/EN email locale type.
- Server-only credentials.

Evidence: `lib/emails.ts:1-16,378-388`, `app/api/cron/tracking-sync/route.ts:48-75,241-249`, `lib/server/serviceEnv.ts:155-159`, `lib/i18n/index.ts:19-27,61-68`.

Use the verified Shopify order’s contact and checkout locale. Ana’s `customerLocale` is `en-PT`, so she receives English. Persist the actual recipient and locale used for each authorized operation. `shopify_314503.json:6-14`.

### The important limitation

[Postmark explicitly states that it does not support idempotency keys](https://postmarkapp.com/support/article/what-is-an-idempotency-key).

Consequently:

- Database uniqueness can guarantee one logical notification per parcel and purpose.
- Fenced dispatch can prevent concurrent workers from sending the same operation.
- Postmark cannot guarantee exactly one accepted message across an ambiguous network failure.

If Postmark accepts the message and the process dies before recording the response, the application cannot safely decide to send again.

Use immutable notification IDs in Postmark metadata, retain the returned `MessageID`, and reconcile uncertain outcomes using provider evidence. Require HTTP success and `ErrorCode: 0`. An unresolved outcome stays unresolved and generates an operational review case.

Evidence: `lib/server/opsAlert.ts:52-59,90-96`, [Postmark Email API](https://postmarkapp.com/developer/api/email-api).

**PATCH:** copying the existing ops-alert outbox’s send-again behavior for customer email. It explicitly leaves failed dispatches pending. `lib/server/opsAlertOutbox.ts:64-85`.

**PATCH:** copying the tracking cron’s write-before-send mechanism. It can permanently lose a notification and does not establish exclusive concurrent dispatch ownership. `app/api/cron/tracking-sync/route.ts:235-260`.

My recommendation is to retain Postmark with **at-most-once automatic dispatch and explicit reconciliation**. If guaranteed exactly-once provider acceptance is a hard requirement, procure a transport with contractual idempotency and durable result lookup. That is a larger requirement than implementing an outbox.

## 8. Collection deadline and reminder — FOUNDATION

Accept a deadline from either of these sources.

1. An explicit parcel-specific carrier collection deadline.
2. A documented carrier service retention policy with all necessary inputs, including service ID, point type, starting event, local timezone, working-day calendar, holidays and extensions.

A carrier-provided deadline takes precedence when the contract defines it as the current authoritative value.

Persist its source, policy version, timezone, effective instant and any later revision.

**PATCH:** inferring Ana’s deadline from the eleven days between her pickup-point event and the return event. The latter establishes when the return was observed. It does not establish the collection cutoff.

Her capture provides the location and availability timestamp, but no deadline. `track17_gettrackinfo_4cases_before.json:706-724`, `shopify_314503.json:24-26`.

Similarly, identification requirements, collection codes, locker instructions and opening hours must come from the applicable carrier service or point record.

### Reminder policy

I recommend one reminder 24 hours before the confirmed deadline, as an explicit merchant policy subject to approval.

At dispatch, require:

- Initial notification accepted.
- Current authoritative state still awaiting collection.
- Current confirmed deadline still in the future.
- Reminder due under its current deadline revision.
- No existing reminder dispatch.

A deadline extension reschedules the pending reminder without creating another reminder entitlement.

If the deadline is unavailable, do not invent one or schedule a guessed reminder. Open an operational case. An initial email without a deadline would require an explicit change to the brief’s success criteria.

A carrier update can occur between the final read and email acceptance. No polling design can eliminate that external race. Require a contractual freshness standard and suppress sends whenever current state cannot be established.

## 9. Shopify `fulfillmentEventCreate DELIVERED` — FOUNDATION under strict evidence

**I would not authorize automatic delivery writes using any of the four supplied captures alone.**

Automatic writes are appropriate once the following evidence is available.

1. Verified store, order, physical parcel, final-mile carrier leg and Shopify fulfillment binding.
2. Carrier-native evidence explicitly establishing recipient collection or final recipient delivery.
3. An authoritative occurrence timestamp.
4. Complete parcel coverage for that fulfillment.
5. No unresolved contradictory evidence.
6. A fresh Shopify read confirming a live fulfillment without an existing qualifying delivery.
7. Verified API permissions and understood notification behavior.

For a multi-parcel fulfillment, record delivery only after all its physical parcels are confirmed received. Use the actual last receipt time.

Reuse the existing pinned Admin GraphQL transport, `2026-04`, and the existing distinction between answered and unanswered requests. `lib/settlement/shopify.ts:1-25,27-60`.

The official [fulfillmentEventCreate mutation](https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/fulfillmentEventCreate) requires `write_fulfillments` and `fulfill_and_ship_orders`. Its [input](https://shopify.dev/docs/api/admin-graphql/2026-04/input-objects/FulfillmentEventInput) supports `fulfillmentId`, status and `happenedAt`.

The installed Shopify skill requires documentation lookup and operation validation. `~/.claude/plugins/cache/shopify-ai-toolkit/shopify-plugin/1.0.0/skills/shopify-admin/SKILL.md:10-21,43-62`.

### Side effects

A delivered event can:

- Add a persistent fulfillment history event.
- Change fulfillment display status and delivery date.
- Affect customer-facing tracking and order status.
- Trigger shipment notifications depending on Shopify configuration.
- Trigger downstream integrations and qualifying Shopify Flow workflows.
- Open or alter the returns window.

The mutation input has no `notifyCustomer` suppression parameter. Verify the actual store behavior with a controlled test fulfillment before production authorization.

See [Shopify order tracking](https://help.shopify.com/en/manual/fulfillment/setup/order-status-page/order-tracking), [store notifications](https://help.shopify.com/en/manual/fulfillment/setup/notifications), and [Fulfillment event created](https://help.shopify.com/en/manual/shopify-flow/reference/triggers/fulfillment-event-created).

Luna proves the date projection matters. Her event was created December 19 with `happenedAt` December 11, and `deliveredAt` reflects December 11. `shopify_313865.json:21-24,249-254`.

Use a separate delivery-operation ledger. Record the returned Shopify event GID and verify the resulting fulfillment. An unanswered mutation remains dispatched pending reconciliation. Never blindly repeat it.

## 10. Return-window authority — the larger root fix

**PATCH:** adding only missing `DELIVERED` events while leaving false-positive delivery dates trusted.

`receivedOn()` currently accepts the latest `deliveredAt` among all non-cancelled fulfillments once every such fulfillment has a date. Its aggregation rule is coherent. Its evidence source is demonstrably unreliable.

`lib/returnWindow.ts:70-80,91-106`.

Ana already has a Shopify delivery timestamp for a parcel she never received. Creating more delivery events cannot repair that failure.

**FOUNDATION:** introduce an authoritative recipient-receipt record at the parcel level, aggregate it over complete fulfillment membership, and use that verified projection to establish the return window.

Preserve the existing Madrid calendar and campaign calculations. Change the delivery evidence supplied to them.

The Shopify projection and the portal must agree with the same receipt record. Existing Shopify delivery timestamps that conflict with carrier custody must enter an audited correction process. The integration emitting premature delivery events must also be corrected at its source.

That requires investigating Amphora’s delivery publishing behavior and obtaining ownership of the upstream mapping. It exceeds the original notification feature, but it is necessary to meet goal 3 correctly.

## 11. Agent architecture — FOUNDATION

No autonomous agent, LLM classifier, Deep Agent, or LangChain memory mechanism belongs in the production decision path.

This is deterministic business routing with durable database state, explicit authorities, and external side effects.

LangGraph supports deterministic workflows, but the existing PostgreSQL operation ledger already supplies the required ownership, transaction and reconciliation boundaries. Introducing another persistence authority would complicate those guarantees. LangSmith evaluators can assess agent behavior, but there is no model behavior to evaluate here.

Official guidance: `~/.codex/skills/langchain-build-agent/SKILL.md:8-16,49-53,65-78,102-122,124-135`, [LangChain custom workflows](https://docs.langchain.com/oss/javascript/langchain/multi-agent/custom-workflow).

## 12. Acceptance tests and release gates — FOUNDATION

Use real PostgreSQL concurrency tests through `tests/support/pg16.ts:1-6,25-62`, followed by an isolated Neon preview branch.

| Test | Required result |
|---|---|
| Ana replayed as of Dec 4 with authoritative pickup and deadline evidence | One initial email naming the correct point and deadline |
| Ana replayed with the complete Dec 20 history | Zero emails, zero delivery writes, false-delivery discrepancy recorded |
| Inés returned | Zero emails and zero delivery writes |
| Hungary DHL address delivery | Zero pickup emails, delivery write held absent sufficient evidence |
| Luna’s existing correction | Zero duplicate delivery events |
| Multiple waiting scans for one parcel | One initial notification |
| Two parcels in one order | Independent notification entitlements |
| Two parcels in one Shopify fulfillment | Delivery waits for both receipts |
| Concurrent scheduled runs | One dispatch owner per operation |
| Crash before external dispatch | Recoverable ownership |
| Crash after possible provider acceptance | No automatic duplicate |
| Deadline extension | Pending reminder rescheduled |
| Collection before reminder | Reminder cancelled |
| Unknown code, conflicting chronology, missing binding | No customer effect, recorded review case |
| Invalid webhook secret or cross-tenant identity | Rejected |
| Missing carrier feed or incomplete discovery | Visible coverage failure |

Preview must use isolated transport credentials and controlled recipients, with no production Shopify write capability. Render both languages at desktop and 390px. Complete the HEAVY-tier implementation review before release.

`brief.md:28-39`, `tests/support/pg16.ts:36-62`, `vercel-schedules/SKILL.md:298-305`.

### Decisions required before approval

1. Obtain contracted carrier access and authoritative pickup, collection, return and deadline semantics.
2. Establish producer-owned parcel-to-fulfillment bindings.
3. Decide whether Postmark’s at-most-once automatic dispatch satisfies the business requirement.
4. Approve the reminder lead time and missing-deadline policy.
5. Verify Shopify permissions, notification effects and upstream false-delivery correction ownership.

The current evidence supports the architecture. It does not support claiming all three goals are production-ready.

---

# Files opened

All explicitly requested local input paths were accessible. I also located the memory note referenced by the brief.

For precision, the larger files were inspected through targeted line extraction and filtering. I did not complete a verbatim line-by-line review of every unrelated schema definition, email template, migration statement or raw tracking payload field.

### Scratchpad

Root: `/private/tmp/claude-501/s/125242507538/scratchpad/`

- `codex/brief.md`
- `claims.md`
- `codex/17track_docs_summary.md`
- `live/amphora_orders_4cases.json`
- `live/amphora_45d_summary.json`
- `live/shopify_314503.json`
- `live/shopify_314421.json`
- `live/shopify_313779.json`
- `live/shopify_313865.json`
- `live/track17_gettrackinfo_4cases_before.json`
- `live/shopify_314503.err`
- `live/shopify_314421.err`
- `live/shopify_313779.err`
- `live/shopify_313865.err`

### Returns-web worktree

Root: `/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-pickup-alert/`

- `lib/returnWindow.ts`
- `lib/emails.ts`
- `app/api/cron/tracking-sync/route.ts`
- `lib/trackingUpdate.ts`
- `lib/trackingStatus.ts`
- `lib/server/opsAlertOutbox.ts`
- `lib/server/opsAlert.ts`
- `db/schema.ts`
- `db/drizzle.ts`
- `lib/server/amphoraListing.ts`
- `lib/server/amphora.ts`
- `lib/settlement/shopify.ts`
- `lib/server/serviceEnv.ts`
- `lib/server/identity.ts`
- `lib/i18n/index.ts`
- `vercel.json`
- `tests/support/pg16.ts`

### Migrations

- `drizzle/0001_return_tracking_state.sql`
- `drizzle/0002_delivery_address.sql`
- `drizzle/0003_exchange_of.sql`
- `drizzle/0004_ops_alerts.sql`
- `drizzle/0005_receipt_shortfalls.sql`
- `drizzle/0006_return_submissions.sql`
- `drizzle/0007_settlement_operations.sql`
- `drizzle/0008_settlement_lease_generation.sql`
- `drizzle/0009_settlement_reconciliation.sql`
- `drizzle/0010_settlement_approvals.sql`
- `drizzle/0011_reconciliation_identity.sql`
- `drizzle/0012_reconciliation_void.sql`
- `drizzle/0013_tracking_verification.sql`
- `drizzle/0014_settlement_holds.sql`
- `drizzle/0015_no_exchange_reservation.sql`
- `drizzle/0016_operator_hold.sql`
- `drizzle/0016a_submission_cancel_audit.sql`
- `drizzle/0016b_legacy_terms_approvals.sql`

### Related repository

Root: `/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/`

- `docs/amphora/company-api.yaml`
- `tools/track.py`
- `docs/agent-gateway/GLS-TRACKING-PLAN.md`
- `docs/agent-gateway/CARRIER-PAGES-PLAN.md`

### Skills and memory

- `~/.codex/skills/langchain-build-agent/SKILL.md`
- `~/.claude/plugins/cache/shopify-ai-toolkit/shopify-plugin/1.0.0/skills/shopify-admin/SKILL.md`
- `~/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/vercel-schedules/SKILL.md`
- `~/.claude/projects/-Users-santiagogerickeparga-Proyectos-1-Shameless-shameless-agent/memory/project_self_tracking_17track_verifier.md`

### Precisely what remained unreadable or unverified

- `.claude/skills/` does not exist in this worktree.
- The Shopify skill’s `scripts/search_docs.mjs` failed on network access. Its escalation request was rejected. I consulted Shopify’s official public reference directly. No GraphQL operation was generated or validated.
- The deployed Shopify token’s scopes, merchant notification configuration and downstream automation configuration.
- Contracted carrier APIs, native code dictionaries, parcel-specific deadlines, collection instructions and commercial pricing.
- The actual producer-side parcel-to-Shopify fulfillment mapping.
- A verified GLS registration result using the correct carrier and postcode for these two shipments.
- A verified CTT Portugal native collection event code and Ana’s actual collection deadline.

The brief requests project-record updates before delivery. I left those untouched because this review was explicitly read-only.
tokens used
73,306
# Phase A — Independent design review

**Verdict: DO NOT SHIP against the current evidence.**

Reviewed `feat/pickup-point-alert` at `e92ef22`, independently of the coordinator’s plan. Read-only. No files changed, customer emails sent, Shopify mutations executed, or tracking quota consumed.

The root problem is bigger than missed pickup notifications. **There is no reliable, parcel-level record of whether the customer actually received the shipment.** Both the notification system and the return window need that record.

## 1. Tracking authority — FOUNDATION

Use Amphora for shipment discovery, the final-mile carrier for physical custody, and Shopify for commerce identity and delivery projection.

Neither Amphora nor Shopify can currently establish physical delivery reliably.

| Case | Amphora | Shopify | Carrier evidence | Correct decision now |
|---|---|---|---|---|
| #314503 Ana | FULFILLED | DELIVERED, Dec 4 | CTT Portugal waiting Dec 4, returning Dec 15 | Suppress email. Investigate false delivery. |
| #314421 Inés | FULFILLED, refused | ATTEMPTED_DELIVERY | GLS history unavailable through current registration | Suppress email. Record return evidence and reconcile. |
| #313779 Hungary | SHIPPED_PUDO | IN_TRANSIT | DHL reports delivery to shipment address Dec 3 | Suppress email. Verify recipient delivery before writing. |
| #313865 Luna | SHIPPED_PUDO | DELIVERED through manual correction | Earlier GLS pickup event, subsequent contradictory events | Suppress email. Preserve existing correction. |

Evidence:

- `amphora_orders_4cases.json:4-5,67,75-76,146-147,206,221-222`
- `shopify_314503.json:18-31,68-72`
- `shopify_314421.json:18-31,68-72`
- `shopify_313779.json:18-31`
- `shopify_313865.json:198-254`
- `track17_gettrackinfo_4cases_before.json:617-620,689-716,1243-1253`

Amphora’s own specification is particularly revealing. `Order.internal_status` describes `FULFILLED` as successful delivery, while the fulfillment webhook explicitly includes rejected shipments among its final states. `company-api.yaml:2631-2634,1940-1949`.

**PATCH:** restricting discovery to `SHIPPED` and `SHIPPED_PUDO`, excluding Shopify-delivered orders, or trusting either system’s final status as customer receipt. All three lose Ana.

## 2. Tracking source per carrier — FOUNDATION, with unresolved access requirements

I would procure structured final-mile tracking through the carrier contract holder, normally Amphora, before building automated customer actions.

| Carrier | Recommended production source | Existing evidence and limitations |
|---|---|---|
| GLS Spain | Contracted GLS tracking feed with event codes and parcel identifiers | Existing gateway reader demonstrates structured `state.code` and `tracking[].code`. Its authorization and volume assumptions cover individual support inquiries. |
| DHL / DHP | Authorized DHL tracking API covering international final-mile events | Existing Spain reader loses international history. API access was rejected. 17TRACK carrier `7041` provides useful corroboration. |
| CTT Portugal | CTT Portugal final-mile feed with native event codes and collection details | Essential for Ana. CTT Express delivery is insufficient. The Portugal page was challenged. |
| CTT Spain | CTT Express structured tracking feed for shipments where it owns final delivery | Existing reader demonstrates event codes. Require explicit confirmation of final-mile ownership. |
| UPS | Authorized UPS tracking API or contracted structured feed | Existing page reader unavailable. 17TRACK `100002` is an existing secondary source. |
| Correos | Existing authenticated Correos integration, extended to consume documented event codes | Credentials already exist. Current return-tracking parser relies on descriptions. |

Sources: `GLS-TRACKING-PLAN.md:6-19,27-39`, `CARRIER-PAGES-PLAN.md:5-17,33-47`, `tools/track.py:17-32,132-137`, `lib/server/serviceEnv.ts:136-143`, `lib/trackingStatus.ts:151-177`.

### 17TRACK decision

**FOUNDATION:** use 17TRACK as a secondary observation source where its specific carrier mapping has been validated. Explicitly register the correct carrier and required destination fields. Use its documented webhook and registration primitives.

**PATCH:** purchase 17TRACK and treat its normalized statuses as universal delivery truth.

For Ana, the same `Delivered_Other` classification covers both an available-for-collection event and an unsuccessful delivery. The pickup milestone is null.

- `track17_gettrackinfo_4cases_before.json:431-434,689-692,706-716`
- `17track_docs_summary.md:5-7`

GLS auto-detection also registered both Spanish shipments under Swiss Post. The prior successful GLS experiment used `100189` with `destination_postal_code`. That experiment deserves verification against the two actual GLS cases.

- `track17_gettrackinfo_4cases_before.json:946-1013,1603-1670`
- `project_self_tracking_17track_verifier.md:17-21`

### Cost

The observed 45-day volume represents approximately 2,361 shipped parcels across the listed carriers, about 1,574 per 30 days at that peak rate. Multi-leg registrations increase consumption.

Only 24 free credits remained on December 20. The API documentation charges one credit for a new carrier-number registration, including a successful carrier change. This contradicts the memory note’s statement that carrier changes are free. I would budget against the [current API quota documentation](https://plus.17track.net/docs/guides/authentication).

No verified monetary price or contracted carrier quota was available. Obtain commercial terms before choosing a paid provider.

Evidence: `claims.md:14-22`, `amphora_45d_summary.json:2-12`, `17track_docs_summary.md:2-7`.

## 3. Classification without regex — FOUNDATION only for contractual vocabulary

**An exact-string table over a genuinely closed, carrier-defined status vocabulary is FOUNDATION. An exact-string table over descriptions observed in fixtures is PATCH.**

The distinction is whether the provider defines those strings as machine-readable semantic values.

| Mechanism | Judgment |
|---|---|
| Documented carrier enum or event code mapped exhaustively to a domain state | **FOUNDATION** |
| Documented closed string enum, even if its values happen to be human-readable | **FOUNDATION** |
| Exact matching against Portuguese sentences captured in real events | **PATCH** |
| Regex, substring matching, translated descriptions, or LLM interpretation | **PATCH** |
| Assuming every `DELIVERED` means recipient collection | **PATCH** |
| Inferring a handoff from the number format or time proximity | **PATCH** |

Fixtures demonstrate behavior and catch regressions. They cannot establish that a vocabulary is closed.

The existing `trackingPhase()` normalizes text and applies patterns. `parseCorreosTracking()` also selects the last array element. Neither mechanism belongs in this outbound decision path. `lib/trackingStatus.ts:54-68,151-177`.

### Proposed domain states

Persist an explicit carrier observation and project it into one of these states.

| State | Required meaning | Customer action |
|---|---|---|
| `IN_TRANSIT` | Carrier is transporting the parcel | None |
| `DELIVERY_ATTEMPT_FAILED` | Delivery attempt failed | Only communicate a documented customer action |
| `AWAITING_COLLECTION` | Recipient can collect at an identified location | Initial notification and eligible reminder |
| `CUSTOMER_ACTION_REQUIRED` | Carrier specifies a concrete action | Appropriate instructions |
| `COLLECTED` | Confirmed recipient collection | Cancel pending notifications |
| `DELIVERED_TO_RECIPIENT` | Confirmed final recipient delivery | Cancel pending notifications |
| `RETURNING` | Return journey has started | Cancel pending notifications |
| `RETURNED` | Returned to sender | Cancel pending notifications |
| `UNKNOWN` / `CONFLICT` | Insufficient or contradictory evidence | Operational review |

A failed attempt and a parcel available for collection are distinct facts. A parcel held in a sorting facility is another distinct fact.

Use the carrier’s authoritative current state or documented event ordering. Preserve source sequence, occurrence time, ingestion time, and corrections separately. Conflicting observations without a defined ordering become `CONFLICT`. Never resolve them by array position, arbitrary ranking, or ingestion order.

The existing return milestone ranking is unsuitable here because physical custody can change in several directions. `lib/trackingUpdate.ts:70-102`.

## 4. Shipment discovery and scheduling — FOUNDATION

Use an independent outbound shipment registry.

The current `tracking-sync` is a daily domestic **return** notification job. Its data population excludes ordinary outbound customers who have never opened the returns portal.

Evidence: `app/api/cron/tracking-sync/route.ts:19-44`, `vercel.json:23-26`, `db/schema.ts:18-27`.

### Discovery

1. Subscribe to Amphora’s authenticated `fulfillment_to_shipped` webhook.
2. Upsert the shipment using stable external identifiers.
3. Reconcile against complete paginated Amphora `/orders` data.
4. Retain every unresolved shipment until authoritative physical disposition is established.
5. Record missing carrier bindings, unavailable tracking, and incomplete pages as explicit operational failures.

Amphora supports `ids`, `created_after`, and `next_url`. Its documented creation filter cannot discover every subsequent change to an older order. Maintain unresolved order IDs and periodically reconcile the historical population, including missed webhook deliveries.

Evidence: `company-api.yaml:65-75,384-441,1910-1938,4708-4714,4815-4823`.

Reuse the pagination validation in `lib/server/amphoraListing.ts:272-303`, generalized to an explicitly allowed endpoint. Its current path is `/returns`.

Reuse `amphoraWebhookEnv()` and the existing verified server identity boundary. Webhook authentication establishes the sender. The payload still needs an independently verified order and parcel binding. `lib/server/serviceEnv.ts:130-134`, `lib/server/identity.ts:90-105`.

### Scheduling primitive

Use a private **Vercel Schedule** with `handleSchedule` and a `schedule/v1beta` function target. Run discovery reconciliation and due-work selection every 15 minutes, subject to contracted carrier freshness and capacity.

Persist schedule execution IDs for operational deduplication. Customer-message uniqueness belongs to the parcel ledger.

The schedule must withstand overlapping executions, delayed occurrences and duplicate delivery. Bound each invocation’s work and persist its progress.

Official skill: `~/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/vercel-schedules/SKILL.md:120-130,135-164,291-315,321-326`. [Vercel Schedules](https://vercel.com/docs/schedules).

**PATCH:** adding another loop inside the existing daily return cron, scanning only a rolling creation-date window, or treating the schedule execution ID as the customer-message identity.

## 5. Parcel identity and Shopify binding — FOUNDATION

This is a prerequisite for both outbound email and delivery writes.

### Stable identities

| Entity | Identity |
|---|---|
| Store | Shopify Shop GID |
| Order | Shopify Order GID and verified legacy resource ID |
| Amphora order | Tenant ID plus Amphora order ID |
| Amphora fulfillment | Tenant ID plus fulfillment ID |
| Physical parcel | Immutable parcel ID assigned by the shipment producer, bound to an internal UUID |
| Carrier leg | Parcel ID plus explicit carrier shipment or consignment ID |
| Carrier event | Provider identity plus documented immutable event ID, where available |
| Shopify fulfillment | Shopify Fulfillment GID |
| Notification | Store ID, parcel ID, notification purpose |
| Delivery operation | Store ID, fulfillment GID, delivery operation kind |

The internal parcel UUID must be bound to a unique producer-side parcel identity. Minting a fresh UUID on each observation would merely move the duplication problem.

A tracking number is a carrier reference. Multiple references can belong to one physical parcel, and a fulfillment can cover multiple parcels.

### Order linkage

The existing repo has the correct standard-order relationship.

`lib/server/amphora.ts:143-150` constructs the Amphora order ID from the Shopify legacy order ID using the established `SHP ` namespace.

All four captures support this relationship. For example, Ana has Amphora order `SHP 13646432895302` and Shopify Order GID ending in `13646432895302`.

Evidence: `amphora_orders_4cases.json:146-147`, `shopify_314503.json:6`.

### Fulfillment linkage

The order relationship alone does not establish which fulfillment contains the physical parcel.

Ana demonstrates why tracking-number manipulation is unsafe.

| Field | Observed reference |
|---|---|
| Amphora carrier number | `0082800082809774578167001` |
| Shopify tracking number | `0082800082809774578167` |
| CTT Portugal object reference | `DS265609414PT` |

Evidence: `amphora_orders_4cases.json:195-198`, `shopify_314503.json:27-31`.

The Amphora tracking reference also appears in the Shopify tracking URL’s `t` parameter. That is valuable evidence for investigating the integration contract. It becomes an acceptable structured reference only if the producer confirms its semantics and uniqueness.

**Root fix:** have the integration that creates the Shopify fulfillment persist the explicit relationship between Amphora fulfillment, physical parcel, carrier legs, and Shopify fulfillment GID. Use producer-supplied metadata or a durable integration mapping.

For historical records, accept a uniquely verified common identifier under a documented contract or an audited human binding with evidence.

**PATCH:** stripping trailing digits, prefix matching, selecting the first fulfillment, assuming a single fulfillment always identifies the parcel, or joining on order display names.

The available Amphora schema exposes a fulfillment ID and tracking fields. It does not establish the required Shopify fulfillment cross-reference. `company-api.yaml:4708-4714,4805-4840`.

## 6. Persistence and concurrency — FOUNDATION

Add dedicated outbound tables through the existing SQL migration and Drizzle mechanism.

| Table | Responsibility |
|---|---|
| `outbound_parcels` | Immutable parcel identity, current custody state and state version |
| `outbound_carrier_legs` | Explicit carrier shipment references and final-mile ownership |
| `outbound_fulfillment_bindings` | Verified parcel-to-Shopify fulfillment relationships |
| `outbound_observations` | Source evidence, event identity, chronology and classification version |
| `outbound_notifications` | Initial and reminder operations, dispatch ownership and provider evidence |
| `outbound_delivery_operations` | Shopify delivery operations and reconciliation |
| `outbound_review_cases` | Missing identity, conflicts, uncertain external outcomes and recorded decisions |

Enforce database uniqueness for producer identities and notification purposes.

The email uniqueness constraint is **`(shop_id, parcel_id, purpose)`**, with purposes `INITIAL` and `REMINDER`.

The brief’s proposed `(order_id, carrier_event_id)` is **PATCH** for this requirement. An order may contain several parcels. One waiting parcel may emit several carrier events. 17TRACK’s documented event shape does not even expose an immutable event ID.

Evidence: `brief.md:13-15,26,29-30`, `17track_docs_summary.md:6`.

### Transaction protocol

Reuse the settlement ledger’s concurrency model.

1. Lock the parcel row in a fixed Neon transaction.
2. Validate the new observation against the recorded provider state.
3. Update the state version and invalidate obsolete pending work atomically.
4. Insert the eligible notification under the unique constraint.
5. Claim it using an atomic conditional update with an owner UUID and lease generation.
6. Immediately before dispatch, read fresh authoritative carrier evidence. Recheck the parcel version, eligibility, recipient, deadline and ownership.
7. Persist the transition to `DISPATCHED` before crossing the network boundary.
8. Record the external result under the same ownership fence.

A worker takeover can reclaim pre-dispatch work. It cannot turn a possibly executed external operation back into an unsent operation.

Official primitives are PostgreSQL unique constraints, row locks, conditional updates and the existing Neon batched transaction API.

Evidence: `db/drizzle.ts:76-103`, `db/schema.ts:377-398`, `drizzle/0007_settlement_operations.sql:13-18,50-85`, `drizzle/0008_settlement_lease_generation.sql:1-17`.

## 7. Email delivery and exactly-once semantics — FOUNDATION with a provider limitation

Returns-web already sends customer email directly through Postmark.

Reuse:

- Sender `hello@shamelesscollective.com`.
- Postmark transactional stream `outbound`.
- Existing HTML and text template conventions.
- Existing ES/EN email locale type.
- Server-only credentials.

Evidence: `lib/emails.ts:1-16,378-388`, `app/api/cron/tracking-sync/route.ts:48-75,241-249`, `lib/server/serviceEnv.ts:155-159`, `lib/i18n/index.ts:19-27,61-68`.

Use the verified Shopify order’s contact and checkout locale. Ana’s `customerLocale` is `en-PT`, so she receives English. Persist the actual recipient and locale used for each authorized operation. `shopify_314503.json:6-14`.

### The important limitation

[Postmark explicitly states that it does not support idempotency keys](https://postmarkapp.com/support/article/what-is-an-idempotency-key).

Consequently:

- Database uniqueness can guarantee one logical notification per parcel and purpose.
- Fenced dispatch can prevent concurrent workers from sending the same operation.
- Postmark cannot guarantee exactly one accepted message across an ambiguous network failure.

If Postmark accepts the message and the process dies before recording the response, the application cannot safely decide to send again.

Use immutable notification IDs in Postmark metadata, retain the returned `MessageID`, and reconcile uncertain outcomes using provider evidence. Require HTTP success and `ErrorCode: 0`. An unresolved outcome stays unresolved and generates an operational review case.

Evidence: `lib/server/opsAlert.ts:52-59,90-96`, [Postmark Email API](https://postmarkapp.com/developer/api/email-api).

**PATCH:** copying the existing ops-alert outbox’s send-again behavior for customer email. It explicitly leaves failed dispatches pending. `lib/server/opsAlertOutbox.ts:64-85`.

**PATCH:** copying the tracking cron’s write-before-send mechanism. It can permanently lose a notification and does not establish exclusive concurrent dispatch ownership. `app/api/cron/tracking-sync/route.ts:235-260`.

My recommendation is to retain Postmark with **at-most-once automatic dispatch and explicit reconciliation**. If guaranteed exactly-once provider acceptance is a hard requirement, procure a transport with contractual idempotency and durable result lookup. That is a larger requirement than implementing an outbox.

## 8. Collection deadline and reminder — FOUNDATION

Accept a deadline from either of these sources.

1. An explicit parcel-specific carrier collection deadline.
2. A documented carrier service retention policy with all necessary inputs, including service ID, point type, starting event, local timezone, working-day calendar, holidays and extensions.

A carrier-provided deadline takes precedence when the contract defines it as the current authoritative value.

Persist its source, policy version, timezone, effective instant and any later revision.

**PATCH:** inferring Ana’s deadline from the eleven days between her pickup-point event and the return event. The latter establishes when the return was observed. It does not establish the collection cutoff.

Her capture provides the location and availability timestamp, but no deadline. `track17_gettrackinfo_4cases_before.json:706-724`, `shopify_314503.json:24-26`.

Similarly, identification requirements, collection codes, locker instructions and opening hours must come from the applicable carrier service or point record.

### Reminder policy

I recommend one reminder 24 hours before the confirmed deadline, as an explicit merchant policy subject to approval.

At dispatch, require:

- Initial notification accepted.
- Current authoritative state still awaiting collection.
- Current confirmed deadline still in the future.
- Reminder due under its current deadline revision.
- No existing reminder dispatch.

A deadline extension reschedules the pending reminder without creating another reminder entitlement.

If the deadline is unavailable, do not invent one or schedule a guessed reminder. Open an operational case. An initial email without a deadline would require an explicit change to the brief’s success criteria.

A carrier update can occur between the final read and email acceptance. No polling design can eliminate that external race. Require a contractual freshness standard and suppress sends whenever current state cannot be established.

## 9. Shopify `fulfillmentEventCreate DELIVERED` — FOUNDATION under strict evidence

**I would not authorize automatic delivery writes using any of the four supplied captures alone.**

Automatic writes are appropriate once the following evidence is available.

1. Verified store, order, physical parcel, final-mile carrier leg and Shopify fulfillment binding.
2. Carrier-native evidence explicitly establishing recipient collection or final recipient delivery.
3. An authoritative occurrence timestamp.
4. Complete parcel coverage for that fulfillment.
5. No unresolved contradictory evidence.
6. A fresh Shopify read confirming a live fulfillment without an existing qualifying delivery.
7. Verified API permissions and understood notification behavior.

For a multi-parcel fulfillment, record delivery only after all its physical parcels are confirmed received. Use the actual last receipt time.

Reuse the existing pinned Admin GraphQL transport, `2026-04`, and the existing distinction between answered and unanswered requests. `lib/settlement/shopify.ts:1-25,27-60`.

The official [fulfillmentEventCreate mutation](https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/fulfillmentEventCreate) requires `write_fulfillments` and `fulfill_and_ship_orders`. Its [input](https://shopify.dev/docs/api/admin-graphql/2026-04/input-objects/FulfillmentEventInput) supports `fulfillmentId`, status and `happenedAt`.

The installed Shopify skill requires documentation lookup and operation validation. `~/.claude/plugins/cache/shopify-ai-toolkit/shopify-plugin/1.0.0/skills/shopify-admin/SKILL.md:10-21,43-62`.

### Side effects

A delivered event can:

- Add a persistent fulfillment history event.
- Change fulfillment display status and delivery date.
- Affect customer-facing tracking and order status.
- Trigger shipment notifications depending on Shopify configuration.
- Trigger downstream integrations and qualifying Shopify Flow workflows.
- Open or alter the returns window.

The mutation input has no `notifyCustomer` suppression parameter. Verify the actual store behavior with a controlled test fulfillment before production authorization.

See [Shopify order tracking](https://help.shopify.com/en/manual/fulfillment/setup/order-status-page/order-tracking), [store notifications](https://help.shopify.com/en/manual/fulfillment/setup/notifications), and [Fulfillment event created](https://help.shopify.com/en/manual/shopify-flow/reference/triggers/fulfillment-event-created).

Luna proves the date projection matters. Her event was created December 19 with `happenedAt` December 11, and `deliveredAt` reflects December 11. `shopify_313865.json:21-24,249-254`.

Use a separate delivery-operation ledger. Record the returned Shopify event GID and verify the resulting fulfillment. An unanswered mutation remains dispatched pending reconciliation. Never blindly repeat it.

## 10. Return-window authority — the larger root fix

**PATCH:** adding only missing `DELIVERED` events while leaving false-positive delivery dates trusted.

`receivedOn()` currently accepts the latest `deliveredAt` among all non-cancelled fulfillments once every such fulfillment has a date. Its aggregation rule is coherent. Its evidence source is demonstrably unreliable.

`lib/returnWindow.ts:70-80,91-106`.

Ana already has a Shopify delivery timestamp for a parcel she never received. Creating more delivery events cannot repair that failure.

**FOUNDATION:** introduce an authoritative recipient-receipt record at the parcel level, aggregate it over complete fulfillment membership, and use that verified projection to establish the return window.

Preserve the existing Madrid calendar and campaign calculations. Change the delivery evidence supplied to them.

The Shopify projection and the portal must agree with the same receipt record. Existing Shopify delivery timestamps that conflict with carrier custody must enter an audited correction process. The integration emitting premature delivery events must also be corrected at its source.

That requires investigating Amphora’s delivery publishing behavior and obtaining ownership of the upstream mapping. It exceeds the original notification feature, but it is necessary to meet goal 3 correctly.

## 11. Agent architecture — FOUNDATION

No autonomous agent, LLM classifier, Deep Agent, or LangChain memory mechanism belongs in the production decision path.

This is deterministic business routing with durable database state, explicit authorities, and external side effects.

LangGraph supports deterministic workflows, but the existing PostgreSQL operation ledger already supplies the required ownership, transaction and reconciliation boundaries. Introducing another persistence authority would complicate those guarantees. LangSmith evaluators can assess agent behavior, but there is no model behavior to evaluate here.

Official guidance: `~/.codex/skills/langchain-build-agent/SKILL.md:8-16,49-53,65-78,102-122,124-135`, [LangChain custom workflows](https://docs.langchain.com/oss/javascript/langchain/multi-agent/custom-workflow).

## 12. Acceptance tests and release gates — FOUNDATION

Use real PostgreSQL concurrency tests through `tests/support/pg16.ts:1-6,25-62`, followed by an isolated Neon preview branch.

| Test | Required result |
|---|---|
| Ana replayed as of Dec 4 with authoritative pickup and deadline evidence | One initial email naming the correct point and deadline |
| Ana replayed with the complete Dec 20 history | Zero emails, zero delivery writes, false-delivery discrepancy recorded |
| Inés returned | Zero emails and zero delivery writes |
| Hungary DHL address delivery | Zero pickup emails, delivery write held absent sufficient evidence |
| Luna’s existing correction | Zero duplicate delivery events |
| Multiple waiting scans for one parcel | One initial notification |
| Two parcels in one order | Independent notification entitlements |
| Two parcels in one Shopify fulfillment | Delivery waits for both receipts |
| Concurrent scheduled runs | One dispatch owner per operation |
| Crash before external dispatch | Recoverable ownership |
| Crash after possible provider acceptance | No automatic duplicate |
| Deadline extension | Pending reminder rescheduled |
| Collection before reminder | Reminder cancelled |
| Unknown code, conflicting chronology, missing binding | No customer effect, recorded review case |
| Invalid webhook secret or cross-tenant identity | Rejected |
| Missing carrier feed or incomplete discovery | Visible coverage failure |

Preview must use isolated transport credentials and controlled recipients, with no production Shopify write capability. Render both languages at desktop and 390px. Complete the HEAVY-tier implementation review before release.

`brief.md:28-39`, `tests/support/pg16.ts:36-62`, `vercel-schedules/SKILL.md:298-305`.

### Decisions required before approval

1. Obtain contracted carrier access and authoritative pickup, collection, return and deadline semantics.
2. Establish producer-owned parcel-to-fulfillment bindings.
3. Decide whether Postmark’s at-most-once automatic dispatch satisfies the business requirement.
4. Approve the reminder lead time and missing-deadline policy.
5. Verify Shopify permissions, notification effects and upstream false-delivery correction ownership.

The current evidence supports the architecture. It does not support claiming all three goals are production-ready.

---

# Files opened

All explicitly requested local input paths were accessible. I also located the memory note referenced by the brief.

For precision, the larger files were inspected through targeted line extraction and filtering. I did not complete a verbatim line-by-line review of every unrelated schema definition, email template, migration statement or raw tracking payload field.

### Scratchpad

Root: `/private/tmp/claude-501/s/125242507538/scratchpad/`

- `codex/brief.md`
- `claims.md`
- `codex/17track_docs_summary.md`
- `live/amphora_orders_4cases.json`
- `live/amphora_45d_summary.json`
- `live/shopify_314503.json`
- `live/shopify_314421.json`
- `live/shopify_313779.json`
- `live/shopify_313865.json`
- `live/track17_gettrackinfo_4cases_before.json`
- `live/shopify_314503.err`
- `live/shopify_314421.err`
- `live/shopify_313779.err`
- `live/shopify_313865.err`

### Returns-web worktree

Root: `/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-pickup-alert/`

- `lib/returnWindow.ts`
- `lib/emails.ts`
- `app/api/cron/tracking-sync/route.ts`
- `lib/trackingUpdate.ts`
- `lib/trackingStatus.ts`
- `lib/server/opsAlertOutbox.ts`
- `lib/server/opsAlert.ts`
- `db/schema.ts`
- `db/drizzle.ts`
- `lib/server/amphoraListing.ts`
- `lib/server/amphora.ts`
- `lib/settlement/shopify.ts`
- `lib/server/serviceEnv.ts`
- `lib/server/identity.ts`
- `lib/i18n/index.ts`
- `vercel.json`
- `tests/support/pg16.ts`

### Migrations

- `drizzle/0001_return_tracking_state.sql`
- `drizzle/0002_delivery_address.sql`
- `drizzle/0003_exchange_of.sql`
- `drizzle/0004_ops_alerts.sql`
- `drizzle/0005_receipt_shortfalls.sql`
- `drizzle/0006_return_submissions.sql`
- `drizzle/0007_settlement_operations.sql`
- `drizzle/0008_settlement_lease_generation.sql`
- `drizzle/0009_settlement_reconciliation.sql`
- `drizzle/0010_settlement_approvals.sql`
- `drizzle/0011_reconciliation_identity.sql`
- `drizzle/0012_reconciliation_void.sql`
- `drizzle/0013_tracking_verification.sql`
- `drizzle/0014_settlement_holds.sql`
- `drizzle/0015_no_exchange_reservation.sql`
- `drizzle/0016_operator_hold.sql`
- `drizzle/0016a_submission_cancel_audit.sql`
- `drizzle/0016b_legacy_terms_approvals.sql`

### Related repository

Root: `/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/`

- `docs/amphora/company-api.yaml`
- `tools/track.py`
- `docs/agent-gateway/GLS-TRACKING-PLAN.md`
- `docs/agent-gateway/CARRIER-PAGES-PLAN.md`

### Skills and memory

- `~/.codex/skills/langchain-build-agent/SKILL.md`
- `~/.claude/plugins/cache/shopify-ai-toolkit/shopify-plugin/1.0.0/skills/shopify-admin/SKILL.md`
- `~/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/vercel-schedules/SKILL.md`
- `~/.claude/projects/-Users-santiagogerickeparga-Proyectos-1-Shameless-shameless-agent/memory/project_self_tracking_17track_verifier.md`

### Precisely what remained unreadable or unverified

- `.claude/skills/` does not exist in this worktree.
- The Shopify skill’s `scripts/search_docs.mjs` failed on network access. Its escalation request was rejected. I consulted Shopify’s official public reference directly. No GraphQL operation was generated or validated.
- The deployed Shopify token’s scopes, merchant notification configuration and downstream automation configuration.
- Contracted carrier APIs, native code dictionaries, parcel-specific deadlines, collection instructions and commercial pricing.
- The actual producer-side parcel-to-Shopify fulfillment mapping.
- A verified GLS registration result using the correct carrier and postcode for these two shipments.
- A verified CTT Portugal native collection event code and Ana’s actual collection deadline.

The brief requests project-record updates before delivery. I left those untouched because this review was explicitly read-only.
exit 0
