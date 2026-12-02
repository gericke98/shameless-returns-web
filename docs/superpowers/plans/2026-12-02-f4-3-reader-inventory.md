# H2 inventory: readers of Amphora return records, at `0b7fa3c`

`feat/f4-1-lifecycle` @ `0b7fa3c`. Read-only, facts only, no proposals. Every file listed below was opened at this
sha. Nothing was left unopened. One limit: there is no prod database access, so no counts are given.

Method: a grep at `0b7fa3c` over `lib app actions scripts db workflows` for
`getAmphoraReturns(`, `getAmphoraReturnsByOrderName(`, `getAmphoraReturnsByOrderNames`, `getAmphoraReturnsByIds`,
`orderIdFromWebhook`, `amphoraOrderIdFromShopifyId` and `matchReturnsToOrderIds`, plus every file that names Amphora
(`grep -rli amphora`). Each hit was then opened.

---

## 1. Readers of Amphora return records

### 1.0 The shared pieces

- **`lib/server/amphora.ts:227` `getAmphoraReturns(createdAfter?)`**
  - Calls `GET /{tenant}/returns` ONCE through `amphoraRequest`.
  - It does NOT follow `next_url`. Contrast `getAllReturnPages` at :79, which does.
  - So the three crons see only the first page Amphora returns.
  - No `ids` or `order_names` filter; `created_after` only when passed. No caller passes it.
- **`lib/server/amphora.ts:238` `getAmphoraReturnsByOrderName(name)`** — `getAllReturnPages({order_names})`, all pages.
- **`:243` `getAmphoraReturnsByOrderNames(names)`** — max 50 names, all pages.
- **`:250` `getAmphoraReturnsByIds(ids)`** — max 50 ids, all pages.
- **`:185` `amphoraOrderIdFromShopifyId(id)`** returns `` `SHP ${id}` ``.
  - Its doc says it is an order reference only.
  - Its only caller is `lib/lifecycle/providers/amphoraCreate.ts:103`, which sets the `orderId` field of the create body.
- **`lib/amphoraWebhook.ts:74` `orderIdFromWebhook({id})`** strips a leading `"SHP "` from `id`, else returns null.
  - Callers at 0b7fa3c: only `lib/amphoraReturnMatch.ts:66`, plus the test `tests/amphoraWebhook.test.ts:11-21`.
  - The webhook route stopped using it at f3e9048.
- **`lib/amphoraReturnMatch.ts:72` `matchReturnsToOrderIds(returns)`** (pure).
  - Iterates: Amphora records.
  - Join key: `orderIdOf(ret)` = `orderIdFromWebhook({ id: ret.order_id })`, i.e. Amphora's `order_id` field with
    `"SHP "` stripped. The return's own `id` is never parsed.
  - It groups records by that order id. Per order:
    - exactly one record with `external_id === orderId` → match (`viaExternalId: true`);
    - zero such records and exactly one record in the group → match (`viaExternalId: false`);
    - otherwise → `ambiguous-order` conflict, with `amphoraId: "SHP <orderId>"`.
  - A record whose `external_id` is set and differs from its order id, or that has no order id, → an
    `external-id-mismatch` conflict. Every order it names (the order id AND the external_id) is refused.
  - A record with no order id and no `external_id` is dropped silently.
  - Reads from the record: `id`, `order_id`, `external_id`. It returns the whole record as `ret`.
  - Writes nothing. Output: `matches[] {amphoraReturnId, orderId, ret, viaExternalId}`, `conflicts[]`.
  - Also exports `unknownOrderAlert` (:166, dedupe `match-no-order:<id>`) and `matchConflictAlert` (:186, dedupe
    `match-conflict:<amphoraId>`).
- **FACT, lifecycle `external_id`:** the lifecycle's `amphora_create` sends `external_id = submissionId`
  (`amphoraCreate.ts:105`; the 0017 comment on `amphora_external_id` agrees). The matcher therefore classes every
  lifecycle-created record as an `external-id-mismatch` (`amphoraReturnMatch.ts:78-93`): the submission uuid is not
  the order id. Pinned behaviour: `tests/amphoraReturnMatch.test.ts:70` "refuses and reports a record whose
  external_id disagrees with its order_id".

### 1.1 amphora-sync — `app/api/cron/amphora-sync/route.ts`

- **Iterates:** Amphora records → `matches` from the matcher (:131), one per order (:147).
- **Join:** the matcher (`order_id` minus `SHP`), then `getOrderByIdFresh(match.orderId)` at :152. No name fallback.
- **Filters before acting:**
  - no order row → skip; if `viaExternalId`, alert `unknownOrderAlert` (:154-161);
  - `!isInternationalOrder(order.shippingCountry)` → skip (:183);
  - `!viaExternalId && !hasConfirmedReturn(order)` → skip (:215). `hasConfirmedReturn` (:57) means any
    `productsorder.confirmed = true` on the order.
- **Reads from the record:** `id`, `name`, `internal_status`, `carrier`, `carrier_number`, `carrier_url` (:224-231).
  The stranded check (:265-270) also reads `carrier` and `internal_status`.
- **Writes:**
  - `applyReturnStatus` (see 1.2): the `orders` row, plus customer emails and an ops alert.
  - Ops alerts: `matchConflictAlert` (via `conflictsOnOurOrders` :67, which for a non-ours conflict reads the
    order's confirmed lines), `unknownOrderAlert`, both durable through `enqueueOpsAlerts` (:344).
  - `alertOps` on total failure (:301) and on a sweep failure (:330).
  - Also runs `settleStaleProposals` (:101, Stripe reads; `return_submissions` writes) and `sweepSelfReturns`
    (:319). Neither reads Amphora returns.
- **Money path:** no Shopify or Stripe money calls from the Amphora part. Customer emails: yes. The stale-proposal
  step does accept or release submissions (Stripe evidence); it is unrelated to Amphora records.

### 1.2 `lib/server/amphoraStatusSync.ts:91` `applyReturnStatus(id, order, payload)`

- Called by amphora-sync (:224) and by the webhook route (`app/api/webhooks/amphora/route.ts`, after it resolves a
  stored id).
- **Iterates:** one order.
- **Join:** none of its own; it receives the order.
- **Reads from the payload:** `internal_status`, `carrier`, `carrier_number`, `carrier_url`. From the order:
  `returnStatus`, `locator`, `lastTrackingKey`, `lastTrackingLocator`, `returnMethod`, `products`, `email`,
  `shippingName`, `locale`, `orderNumber`.
- **Decision:** `lib/amphoraWebhook.ts:91` `decideWebhookActions`. It is a no-op when
  `order.returnStatus === status`.
- **Writes:**
  - `UPDATE orders SET …` (:103) with the subset of: `return_status`, `locator`, `carrier`, `carrier_url`,
    `last_tracking_key`, `last_tracking_locator`, `tracking_submission_id` (set to NULL), `tracking_verified_at`,
    `tracking_verified_by` (= `'amphora'`, SELF only, when `carrier_number` differs from `order.locator`).
  - Postmark emails: `collectionScheduled`, `returnReceived` (on `RECEIVED`), `trackingInTransit`,
    `trackingProblem`.
  - `alertOps` "TRACKING INCIDENT" (:167) when `opsIncident`.
- **Money path:** no.

### 1.3 auto-approve — `app/api/cron/auto-approve/route.ts` (+ `lib/autoApproveGate.ts`, `lib/settlement/*`)

- **Iterates:** orders from `getOrdersWithUnsettledReturns()` (`db/queries.ts:147`), oldest id first.
- **Join:** `matchReturnsToOrderIds(getAmphoraReturns())` (:75, :83). Then
  `amphoraByOrderId = Map(orderId → match.ret)` (:84), looked up by `String(order.id)` (:165). One record per order.
- **Conflict alerts:** for `createdByUs`, or for an order in the owed set (:89-93).
- **Reads from the record:** via `decideAutoApprove` (`lib/autoApproveGate.ts:70`): `internal_status` (allowlist
  `WAREHOUSE_STATUSES` = RECEIVED, PROCESSING_WAREHOUSE, FINISHED, :22), `time_received` (grace), and `items[]`
  (`sku`, `quantity`, `quantity_received`) through `shortfallsBySku` (`lib/receiptShortfall.ts`). The SKU pool runs
  over ALL of the order's confirmed lines against that one record's items.
- **Also reads:** Shopify return status per `productsorder.return_id` (`getReturnStatusesByIds`, :97-108) and variant
  SKUs (`getVariantSkusByIds`).
- **Writes:**
  - `submissionForRow` (`lib/settlement/legacy.ts:92`) — for an unowned row it RECORDS a legacy submission
    (`legacySubmissionCtes`, `lib/settlement/legacyTerms.ts:153`: INSERT `return_submissions` with
    `provenance='legacy'`, `return_method = orders.return_method ?? 'LEGACY'`, plus `submission_lines`).
  - `settleSubmission` (`lib/settlement/settle.ts:57`): settlement ledger (`settlement_operations`), Shopify refunds /
    gift cards / `orderCreate`, and Stripe refunds per the plan.
  - `alertOps` (`alertNotSettled` :297, and throw alerts :238). Conflict alerts go through `enqueueOpsAlerts`.
- **Money path:** YES. Armed only when `AUTO_APPROVE_ENABLED === "true"` and not `?dry=1` (:68-69).
- **Not found:** neither `settleSubmission` nor admission (`lib/settlement/admission.ts`, `plan.ts`) reads Amphora
  return records. A grep of `lib/settlement` finds only stock reads (`stockGate.ts` → `amphoraStock.readAvailable`).
  The only "received" decision for settlement is the gate above, in this route.

### 1.4 Receipt-shortfall sweep — `lib/server/receiptShortfallSweep.ts:54` (route `app/api/cron/receipt-shortfalls/route.ts`)

- **Iterates:** orders: `getOrdersWithUnsettledReturns()` plus any order with an open shortfall row (:67-80).
- **Join:** `matchReturnsToOrderIds(getAmphoraReturns())` (:64). Then `matchByOrderId = Map(orderId → match)` (:65),
  looked up by `String(order.id)` (:103).
- **Reads from the record:** via `observeReturnReceipt` (`lib/receiptObservation.ts:33`): `internal_status`
  (`WAREHOUSE_STATUSES`), `time_processed`, `items[]` (`sku`, `quantity_received`). Plus Shopify return statuses and
  SKUs.
- **Writes:** `receipt_shortfalls` (`db/receiptShortfalls.ts`):
  - `recordShortfall` UPSERT on (`amphora_return_id`, `sku`) with `order_id`, `shopify_return_ids`, `declared_qty`,
    `received_qty`, `last_seen_at`, `reopen_count`, `alert_stage`, `first_alert_accepted_at`, `resolved_at`;
  - `resolveShortfallsForReturn(amphora_return_id)`;
  - `resolveShortfallsForOrder(order_id)`;
  - `advanceShortfallStages`.
  - Ops alerts via `enqueueOpsAlerts` (stage 1 and 2).
- **Money path:** no money moves. Its observation is the same receipt rule the auto-approve gate holds on.

### 1.5 `scripts/watch-amphora-carriers.ts`

- **Iterates:** Amphora records from its own `fetch` of `/returns` (:150-153, its own `amphora()` helper at :74, one
  call, no `next_url`).
- **Join:** `matchReturnsToOrderIds(all)` (:160). Then `ordersById` (:121) — a raw neon query on `orders` by id
  (`shipping_country`, `locator`).
- **Reads from the record:** `id`, `name`, `external_id`, `internal_status`, `carrier`, `carrier_number`,
  `carrier_url`, `time`. Also tickets (`tickets/get` POST).
- **Writes:** none (console only). **Money path:** no.

### 1.6 `scripts/amphora-request-pickup.ts`

- **Iterates:** order NAMES given on argv.
- **Join:** `all.find((x) => x.name === order)` (:229) over one `GET /returns` (:216-218, own helper :82, no
  `next_url`). The FIRST record with that `name`.
- **Reads from the record:** `id`, `name`, `external_id` (stranded count :221-223), `internal_status`, `carrier`,
  `time`, `shipping_address*`, `customer_phone`.
- **Writes:** Amphora `tickets/add_message` or `tickets/create` (one-way). No DB. **Money path:** no.

### 1.7 Other readers and actors on Amphora return records (opened for completeness)

| file:line | iterates | join key | reads | writes |
|---|---|---|---|---|
| `lib/lifecycle/providers/amphoraCreate.ts:130` (reconcile) | one submission | `getAmphoraReturnsByOrderName(request.orderName)` then `external_id === submissionId` | `id`, `carrier*`, `internal_status` (evidence) | via `onConfirmed` :147-160: `return_shipments.amphora_return_id`, `amphora_external_id` (= submission id), and for AMPHORA `locator`, `carrier`, `carrier_url` |
| `amphoraCreate.ts:136` (adopt) | one submission | `getAmphoraReturnsByIds([returnId])`, checks `external_id === submissionId` | same | same |
| `lib/lifecycle/providers/amphoraApprove.ts:28` | one submission | `getAmphoraReturnsByIds([request.returnId])` (stored id) | `internal_status`, `carrier_number` | Amphora approve (`approveAmphoraReturn`) |
| `lib/server/backfillAmphoraReturnIds.ts:107,115` | submissions (accepted, no shipment, no settlement op) | by order NAME, then `external_id === orderId` (H1), confirmed by id | `id`, `external_id`, `internal_status` | INSERT `return_shipments` (`submission_id`, `order_id`, `method`, `amphora_return_id`) |
| `app/api/webhooks/amphora/route.ts:68` | one webhook payload | stored `return_shipments.amphora_return_id` (`shipmentOfAmphoraReturn`); for an unstored id, `getAmphoraReturnsByIds([id])` | `external_id` | `applyReturnStatus` (1.2); ops alert `amphora-webhook-orphan:<id>` |
| `lib/server/handlers/customer/cancelReturn.ts` | one order's submissions | stored id (`storedAmphoraReturns`, `lib/server/amphoraReturnOf.ts`) | — | `cancelAmphoraReturn(id)` |
| `lib/pinSelfTracking.ts` | one SELF submission | stored id | — | `approveAmphoraReturn(id)` |

Not Amphora return readers, though they name Amphora:
- `lib/server/selfReturnSweep.ts` (reads `orders` via `getSelfReturnsAwaitingTracking`; runs inside amphora-sync);
- `scripts/amphora-tickets.ts` (`tickets/get` only);
- `lib/server/amphoraStock.ts` (inventory);
- `app/api/cron/tracking-sync/route.ts` (Correos; it leaves international parcels to amphora-sync, :168);
- `lib/server/amphora.ts:198` `resolveAmphoraOrderId` (no callers).

Dead code at 0b7fa3c: `db/queries.ts:88` `getOrderByNumberFresh` has no callers. Its doc at :70-75 still says the
webhook needs it.

---

## 2. Per-order state each writer updates, and its per-submission home on this branch

| writer | per-order column written today | per-submission home on this branch | written by anything for lifecycle submissions? |
|---|---|---|---|
| `applyReturnStatus` (sync + webhook) | `orders.return_status` | `return_shipments.status` | NO writer found (grep of `lib app workflows scripts`) |
| same | `orders.locator` | `return_shipments.locator` | yes: `amphoraCreate.onConfirmed` (AMPHORA, if a carrier is in the create answer), `correosLabel` (CORREOS) |
| same | `orders.carrier` | `return_shipments.carrier` | same as `locator` |
| same | `orders.carrier_url` | `return_shipments.carrier_url` | same as `locator` |
| same | `orders.last_tracking_key` | `return_shipments.last_tracking_key` | NO writer found |
| same | `orders.last_tracking_locator` | `return_shipments.last_tracking_locator` | NO writer found |
| same (SELF) | `orders.tracking_submission_id`, `tracking_verified_at`, `tracking_verified_by` | `tracking_attempts` rows (state `verified` etc.) and `shipment_effects` `amphora_approve` per attempt (`command_key` = attempt id) | lifecycle SELF path |
| `submitTracking` / `pinSelfTracking` (`lib/server/submissionScope.ts:612`) | `orders.locator`, `carrier`, `carrier_url`, `tracking_submitted_at`, `tracking_verified_*`, `tracking_submission_id` | `tracking_attempts`; `return_shipments.locator/carrier` | — |
| `recordShortfall` | `receipt_shortfalls.order_id` (+ keyed by `amphora_return_id`, `sku`) | none (no `submission_id` / `shipment_id` column) | — |
| auto-approve / settlement | `productsorder.refunded` etc. via the ledger, keyed by submission | `settlement_operations.submission_id` (already per submission) | — |
| cancellation reset (`submissionScope.ts:511`) | clears `orders.locator, carrier, carrier_url, return_status, …` | `return_shipments.cancelled_at` | NO writer found |

Lifecycle writes to `orders`: none found in `lib/lifecycle`. It writes `productsorder` (`confirmed`, `return_id`,
`return_line_item_id`, `transaction_id`, `transaction_amount`, `action`, `new_variant_id`, `credit`) through
`recordConfirmationStatement` (`submissionScope.ts:360-390`) in `shopify_return.onConfirmed`. So lifecycle submissions
DO appear in `getOrdersWithUnsettledReturns`.

---

## 3. "Received / settle-able" today, and what the lifecycle does on RECEIVED

- **`getOrdersWithUnsettledReturns`** (`db/queries.ts:147-162`): every `orders` row with its `productsorder` rows
  `confirmed = true`, kept when any is not `refunded`, ordered by `orders.id` ascending. It does not look at
  submissions.
- **Settle-able** = `decideAutoApprove` (`lib/autoApproveGate.ts:70-111`) on that order plus ONE Amphora record:
  - a pending line exists;
  - a record is matched;
  - `internal_status` is in {RECEIVED, PROCESSING_WAREHOUSE, FINISHED};
  - `time_received` is parseable and older than the grace (`AUTO_APPROVE_GRACE_DAYS`, default 2);
  - the SKU pool is not `unknown` or `short`;
  - every pending line has a `return_id` whose Shopify status reads `OPEN`.
- Then the route groups lines by `submissionForRow` (which records legacy submissions) and calls `settleSubmission`.
  Admission (`lib/settlement/admission.ts`) and the ledger do not read Amphora returns.
- **Lifecycle on RECEIVED:** nothing.
  - The lane plans (`lib/lifecycle/lanes.ts:23-43`) end at `notify:collection` (AMPHORA), `notify:instructions`
    (SELF), and `notify:label` / `amphora_create` / `amphora_approve:domestic` (CORREOS).
  - No effect, step or workflow code reads Amphora status after the create/approve evidence
    (`amphoraEvidence.status` is stored in the effect's `evidence` only).
  - No writer of `return_shipments.status`, `last_tracking_*` or `cancelled_at` exists.
  - Status after booking comes only from amphora-sync (polling, per order) and the webhook route (per stored id),
    and both write `orders.*` through `applyReturnStatus`.
  - Per 1.0, amphora-sync refuses lifecycle-created records as `external-id-mismatch`, so lifecycle submissions get
    status only via the webhook. The route comment (:21-24) says Amphora has not registered that webhook.

---

## 4. Places that assume one Amphora return per order

1. `lib/amphoraReturnMatch.ts:72-141` — groups by order (from `order_id`) and returns at most one match per order.
   Two of ours → conflict. Ownership test is `external_id === orderId` (:117).
2. `app/api/cron/auto-approve/route.ts:84` — `Map(orderId → ret)`. The gate pools all of the order's confirmed
   lines against that one record's `items`.
3. `lib/server/receiptShortfallSweep.ts:65` — `Map(orderId → match)`. `resolveShortfallsForOrder` (by `order_id`).
4. `app/api/cron/amphora-sync/route.ts:147-231` + `applyReturnStatus` — one `orders` row per order (`return_status`,
   `locator`, `carrier`, …). The no-op dedupe is `orders.return_status === status`.
5. `lib/amphoraWebhook.ts:91` `decideWebhookActions` — per-order `returnStatus`, `locator`, `lastTracking*`.
6. `orderIdFromWebhook` (`lib/amphoraWebhook.ts:74`) — the `SHP <id>` derivation, used only by the matcher.
7. `amphoraOrderIdFromShopifyId` (`lib/server/amphora.ts:185`) — `SHP <id>` as the order reference sent on create.
   It is not used to read.
8. `scripts/amphora-request-pickup.ts:229` — `find(x => x.name === order)`, the first record with that name.
9. `scripts/watch-amphora-carriers.ts:160` — the matcher (per order).
10. `lib/server/backfillAmphoraReturnIds.ts` — by order NAME, ownership `external_id === orderId`, and ≥2 of ours →
    ops. Scope is per submission, but the match is per order: two in-scope submissions of one order that would claim
    the same record → ops (`claimants`).
11. `external_id` as dedupe:
    - matcher (order id);
    - `amphoraCreate.reconcile` / `adopt` (submission id, per submission);
    - backfill (order id);
    - webhook orphan check (null vs set).
12. Legacy create path (pre-lifecycle, `db/queries.ts:717` comment, `createAmphoraReturn`) sent `external_id = order
    id`. Memory `second-return-same-order-reuses-finished-collection.md` records that this create deduped on bare
    `external_id` existence. `createAmphoraReturn` has no caller on this branch (grep: only the comment at
    `db/queries.ts:717`).
13. `receipt_shortfalls` is keyed (`amphora_return_id`, `sku`) with an `order_id` column. There is no submission
    column.

---

## 5. What 0017 and the backfill give each OPEN pre-lifecycle submission

- **0017** (`drizzle/0017_return_lifecycle.sql`) creates `return_shipments` and `shipment_effects`. It inserts NO
  shipment rows (`grep -n INSERT` finds none). Its only data UPDATE is `submission_lines.submission_state` (:85).
- **The backfill** (`lib/server/backfillAmphoraReturnIds.ts`, at 0b7fa3c with H1) inserts ONE row, with
  `submission_id`, `order_id`, `method = return_method` and `amphora_return_id`. Every other column is default or
  NULL: `locator`, `carrier`, `carrier_url`, `status`, `last_tracking_*`, `cancelled_at`, `booking`,
  `amphora_external_id`. It writes no `shipment_effects`.
- **Its scope:** `state = 'accepted'` (`cancellableAccepted`), no `settlement_operations` row, and no shipment. Of
  those, it writes only when exactly one live record carries `external_id = order id`, confirmed by id, and
  `return_method ∈ {CORREOS, AMPHORA, SELF}`.

Pre-lifecycle submissions with NO shipment row after cutover plus backfill (by `return_method` and state):

| state | `return_method` | shipment after backfill |
|---|---|---|
| `accepted`, no settlement op | AMPHORA / SELF / CORREOS, one live record of ours | row written |
| `accepted`, no settlement op | AMPHORA / SELF / CORREOS, zero live records of ours (no ticket; CORREOS without pre-registration; record FINISHED; or only Amphora's shadow) | none — ops list |
| `accepted`, no settlement op | any, two or more live records of ours | none — ops list |
| `accepted`, no settlement op | `'LEGACY'` (written when `orders.return_method` was NULL, `legacyTerms.ts:168`) or any other value | none — ops list |
| `accepted` WITH a `settlement_operations` row | any | none — out of scope |
| `awaiting_payment` | any | none at cutover. When paid after cutover, acceptance goes through the lifecycle intent (`lib/lifecycle/intent.ts:57-62`), which inserts the shipment |
| `superseded`, `abandoned`, `cancelled`, `reconciled`, `voided` | any | none — out of scope |

Not a submission at all: rows confirmed before S1 with no submission yet. Legacy submissions are recorded LAZILY:
- by auto-approve (`submissionForRow` → `recordLegacySubmissionFor`, `lib/settlement/legacy.ts:92-137`);
- by cancellation (`claimOrderForCancellation` → `submissionForRow`, `lib/submissionCancellation.ts`).

So an order whose confirmed rows have no submission at cutover is not in the backfill's scope. A legacy submission
recorded AFTER cutover by either path gets no shipment row: no code inserts one there (grep of `INSERT INTO
return_shipments`: `lib/lifecycle/intent.ts:59` and `lib/server/backfillAmphoraReturnIds.ts` only).

Counts per row of this table: NOT measured (no prod access in this task). A query that gives them on the Neon branch
of prod after 0017:
`SELECT s.state, s.return_method, s.provenance, EXISTS(SELECT 1 FROM settlement_operations o WHERE o.submission_id = s.id) AS settling, count(*) FROM return_submissions s WHERE NOT EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.submission_id = s.id) GROUP BY 1,2,3,4;`
plus, for rows with no submission:
`SELECT count(DISTINCT p.order_id) FROM productsorder p WHERE p.confirmed AND NOT p.refunded AND NOT EXISTS (SELECT 1 FROM submission_lines sl WHERE sl.productsorder_id = p.id);`

---

## 6. Tests that pin today's per-order behaviour

- **`tests/amphoraReturnMatch.test.ts`** — `describe("matchReturnsToOrderIds")`:
  - :21 matches our RET record by order_id and carries its own id;
  - :30 picks ours over the PENDING shadow;
  - :39 still matches the legacy shape, where the return id is the SHP order id;
  - :45 matches a lone Amphora-created record (no external_id) for its order;
  - :54 never reads the order from the return id;
  - :61 silently drops a record that names no Shopify order and that we did not create;
  - :70 refuses and reports a record whose external_id disagrees with its order_id;
  - :79 refuses and reports a record we created that names no Shopify order;
  - :93 a contradictory record refuses EVERY order it names;
  - :114 refuses an order with two records we created;
  - :125 refuses an order with several records and none of ours;
  - :136 refusing one order leaves the rest matched;
  - :145 treats whitespace as the same value;
  - :155-156 `matchConflictAlert` keys on the Amphora id.
- **`tests/amphoraSyncRoute.test.ts`:**
  - "scope and resilience" :314-:493 — acts on ours AND Amphora re-created; Spanish orphan; looked-up-only
    international; confirmed line item; no confirmed line needed for ours; Spanish even when ours; no order row;
    counts; no shippingCountry; stranded (:399, :420, :440, :454); 502 when unreachable; stale expiry.
  - Total-failure alerts :507-:592.
  - "identity is the Amphora return id" :594-:678 — never falls back to the order NUMBER; does not report an
    Amphora-created record with no order; applies OUR RET, not the SHP shadow; refuses two of ours with ONE alert;
    refuses an external_id mismatch; does not report a non-ours ambiguous order; clean listing.
- **`tests/autoApproveRoute.test.ts`:**
  - settling :187-:244 ("holds an order with no Amphora record at all" :226);
  - throttles, honest reporting, resilience, refused payouts :246-:505;
  - "which Amphora record the gate reads" :507 (two of ours → hold + conflict), :522 (reads OUR record, not the
    PENDING shadow, #311886).
- **`tests/autoApproveGate.test.ts`** — all `decideAutoApprove` cases :24-:233 (one record per order input; the SKU
  pool over the order's lines).
- **`tests/receiptShortfallSweep.test.ts`** — :99-:290, including :282 "never opens a case for a conflicted Amphora
  record" and :290 "counts from OUR record, not the PENDING SHP shadow".
- **`tests/receiptShortfallsRoute.test.ts`** :36-:50.
- **`tests/receiptShortfall.test.ts`** — `shortfallsBySku` :13-:115 (pool per Amphora return across the order's lines).
- **`tests/amphoraStatusSync.test.ts`** — `applyReturnStatus` :98-:342 (writes onto the ORDER; dedupe on
  `returnStatus`).
- **`tests/amphoraWebhook.test.ts`** — :11-:21 `orderIdFromWebhook` (SHP strip); `decideWebhookActions` :24-:228
  (per-order fields).
- **`tests/amphoraWebhookRoute.test.ts`** — webhook by stored id and orphans (G3/H3), :142 onward.
- `tests/dbErrorReporting.test.ts:72` mocks `receiptShortfallSweep` away (the cron route's error-reporting harness).
  `tests/exchangeFallbackAlert.test.ts:18` only cites `auto-approve/route.ts` in a comment. Neither pins matching.
- `tests/staleProposalBudget.test.ts` drives the amphora-sync route for the stale-proposal budget only (F2).
