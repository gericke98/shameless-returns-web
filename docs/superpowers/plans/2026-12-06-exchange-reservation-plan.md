# Hold an exchange's replacement at Amphora from acceptance until settlement (HEAVY: orders)

Status: PLAN, 2026-12-06. Santi's decisions:
- build on the F4 branch;
- plan now, Codex plan review on 9 Dec, then build, then one Codex code review.
Base: feat/change-method @ 4b59004. Code facts come from a read-only mapping at that sha (file:line below). The Amphora facts come from the live test in `2026-12-06-amphora-reserve-stock-test.md` and from company-api.yaml.

## Foundation rules (verbatim)
1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently.
2. Before designing anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding. State in the design which official primitive you use, or why none fits.
4. Identity, state and ownership are explicit data with stable ids.

The reviewer judges FOUNDATION vs PATCH per mechanism.

Official primitives:
- Amphora Company API: POST /orders with `preparation_type:"B2B"`, `flags:["reserve_stock"]` and `unblock_time`; POST /orders/{id}/cancel; GET /orders?order_names=.
- The F4 lifecycle effect engine (`lib/lifecycle/effects.ts`: one `shipment_effects` row per external call, claim before send, unknown → reconcile, never re-send).
- The LangChain skills don't apply: this is a deterministic ledger, not an agent.

## Root cause
- Today the stock check runs when a line is saved and when the customer submits (`stockGate.ts` lineCoverage, acceptCoverage), but nothing holds the unit while the return travels. Amphora's `available` keeps selling it. Result: the sold-out holds #312807 and #312888, plus 7 more at the FX rollout.
- FX rev 2 said nothing on our side could close this. The live test on 6 Dec shows Amphora can: available −1 / committed +1 about 7 minutes after the POST, released within about 1 minute of cancel.

## Amphora facts the design depends on
- **Reserving works** (tested above).
- **Amphora picks the order id.** It assigns `API <hex>-<our id>`, so GET ?ids=<our id> finds nothing and the order is found by `order_names`. We therefore send a unique `name` (`#RSV-<reservation id>`) and store Amphora's id once we read it back.
- **A reservation can't be changed or converted.** `unblock_time`, `preparation_type` and the items are not in UpdateOrderInput, and a live PATCH of `unblock_time` returned 422 "Invalid properties" (test 2, 6 Dec). It can't be extended or turned into the customer's shipment.
- **The real exchange order is a Shopify orderCreate** (`lib/settlement/effects.ts:58-65,124`). Amphora imports it through its connector, and an imported NEW order holds nothing until it is prepared (foundation-plan:92-93).

## Design
**D1. Data (migration 0029, additive).** A new table `exchange_reservations`:
- columns: `id` uuid, `submission_id`, `sku`, `units`, `amphora_name` (unique), `amphora_order_id` (null until read back), `state`, `unblock_at`, `created_at`, `confirmed_at`, `released_at`, `release_reason`;
- `state` is one of `requested` | `reserved` | `short` | `released`;
- one live row per (submission, sku), enforced by a partial unique index where state ≠ released;
- `shipment_effects` kind CHECK widened with `amphora_reserve` and `amphora_reserve_release` (last widened in 0025:210-212).

**D2. Reserve at acceptance.**
- The `shopify_return` onConfirmed statements, which are the only writer of `accepted_at` (`providers/shopifyReturn.ts:418-423`), also insert one reservation row and one unplanned `amphora_reserve` effect per CAMBIO SKU. This is the same pattern `finishCancellation` uses for its notices (`submissionScope.ts:865-872`).
- The provider is modelled on `providers/amphoraCreate.ts`:
  - It freezes the body: ships to Amphora's own warehouse (Calle Pelaya 25, 28110 Algete), price 0, `warehouse_remark` "RESERVA de cambio <order>, NO PREPARAR", `unblock_time` = accepted_at + 90 days.
  - Dispatch: POST /orders.
  - Reconcile: GET ?order_names=`#RSV-<id>`, store `amphora_order_id`.
  - Confirm: when the status is PROCESSING_RESERVED_STOCK, the row becomes `reserved`.
  - If Amphora refuses or the order lands in an EXCEPTION status, the row becomes `short` and an ops alert is sent. That is the sold-out case surfacing at acceptance instead of weeks later.

**D3. Coverage stops double-counting** (`lib/stockCoverage.ts`, `ledger.ts:605-649`).
- A unit held by a `reserved` row has already left Amphora's `available`. So:
  - the demand that `acceptCoverage`, `lineCoverage` and `exchangeCoverage` subtract is open demand MINUS units in `reserved` rows;
  - `exchangeCoverage` for a submission whose own rows are all `reserved` is covered by definition.
- Rows in `requested` still count as demand. The ~7 minutes before Amphora allocates is exactly the window in which subtracting them is correct.

**D4. Settlement swap** (`lib/settlement/run.ts:118-138`).
1. Before the exchange order's claim, the precondition is that every reservation of the submission is `released` with reason `settled`. A new unplanned `amphora_reserve_release` effect does the release. It is confirmed by a GET showing CANCELLED and by the inventory read showing the unit back.
2. Only then does the existing coverage re-check and `orderCreate` run, unchanged.
3. The ledger stays Shopify-only: the release is a lifecycle effect and a precondition, not a ledger operation.

**D5. Every other end releases.**
- `finishCancellation` (`submissionScope.ts:800-875`) inserts the release effects, which covers customer cancel and registration cancel.
- Hold `--done` (`holdResolution.ts:104-146`) releases them too.
- Warehouse reject or Amphora CANCELLED only opens an investigation (`receipt.ts:183,190`), so the reservation stays until a human ends it.

**D6. Expiry.**
- `unblock_at` is accepted + 90 days, longer than any open return so far (open-return age is checked at cutover).
- A daily sweep (inside auto-approve) alerts at 75 days and never renews automatically. Renewing would mean cancel and re-create, which reopens the gap.

**D7. Backfill at cutover.** An operator command reserves units for every open accepted CAMBIO line, in `accepted_at` order. It runs as a dry run first, then for real inside the cutover pause. Lines it can't reserve go to the existing stock-short hold path.

## Decisions taken in this plan (veto any)
1. **Reserve at acceptance, not at line save or payment.** Lines in `awaiting_payment`/`processing` stay unprotected for minutes. That gap already exists today (the mapping found it); it is not new.
2. **The swap gap at settlement is the stated residual.** The order is cancelled, then the Shopify order is created, then Amphora prepares it. The gap is minutes against today's days to weeks. A web sale has to land in exactly that window for the exchange to be short, and when it does, the existing hold path catches it. Closing it fully needs Amphora to convert a reservation into the shipment (question Q2 below).
3. **One reservation order per SKU line**, not per submission, so a partial release stays simple.

## Questions for Amphora (none of them block the build)
- Q1: What happens at `unblock_time`?
- Q2: Can a reserve_stock order be linked to or replaced by the Shopify order without a gap?
- Q3 (cost): answered by Santi on 6 Dec, there is no cost.

## Tests
- Fake Amphora `/orders` in `tests/support/fakeProviders.ts`.
- Extend:
  - `lifecycleProviders.test.ts` (reserve and release providers: classify, reconcile, adopt);
  - `submissionStockRefusal.test.ts` and `orderScopeDb.test.ts` (no double count: a submission holding the last unit is covered; others are refused);
  - `settlementLedgerDb.test.ts` and `settlementConcurrency.test.ts` (orderCreate never claims before the release is confirmed);
  - `cancelCommands.test.ts` and `settlementOperatorHold.test.ts` (every end releases).
- Revert-and-fail checks:
  - removing the D3 subtraction makes the last-unit test fail;
  - removing the D4 precondition makes the swap test fail.
- Neon-branch preview: one real exchange to completion, with Amphora stock read at each step.

## Cutover gates added
- 0029 applied.
- D7 backfill run.
