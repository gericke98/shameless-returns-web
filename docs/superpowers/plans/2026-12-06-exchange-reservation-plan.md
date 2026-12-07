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

---
# REV 2 (2026-12-07). Supersedes rev 1 where it differs.
Santi, 7 Dec: "we need to build now". Codex is unavailable until 9 Dec, so a fresh Claude reviewer did the plan review (REVISE: 4 P1, 8 P2, 2 P3; D1–D7 all PATCH as written, approach FOUNDATION). Codex still does the one code review on 9 Dec. Coordinator re-checked F1 (legacyTerms.ts:180-183 writes `accepted_at = now()`; callers legacyParcel.ts:238, legacy.ts:168) and the shipment_effects shape (0017:138; `resolution` already has `redispatch`).

## R2-1 One rule for a reservation's life [F2, F3, F12]
A reservation is live exactly while its line is open exchange demand of its submission (the same predicate coverage uses, ledger.ts:606-616: not voided, not refunded, holder ≠ cancellation, submission not ended). This is explicit state, not inferred.
- **Start:** one statement builder `reservationStatements(submissionId)` (lib/reservations/) is included by EVERY writer of an accepted submission: shopifyReturn onConfirmed (418-423), legacyParcel.ts:238 and legacy.ts:168. `reconcileLedger.ts:254` writes `reconciled` (already settled): nothing to hold.
- **End, everywhere except settlement:** one observer in lifecycle-recovery (*/15) inserts and dispatches an `amphora_reserve_release` effect for every live reservation whose line is no longer open demand, with reason taken from the line's state (`cancelled`, `voided`, `refunded`, `disposition`, `transferred`). This covers customer cancel, registration cancel, hold --take/--done, refunded, and every resolve-investigation outcome without touching each writer. Rev 1 D5 is replaced by this.
- **End at settlement:** see R2-5 (ordering matters there, so it is explicit, not the observer).
- **End at expiry:** the same observer releases (reason `expired`) any reservation at `unblock_at − 7 days` and alerts ops. Never renewed. `unblock_time` stays at accepted + 90 days only as Amphora's backstop; we always release first, so Q1 no longer decides anything.

## R2-2 Data [F2, F8, F10] (replaces D1)
Migration 0029 (additive; applied strictly after 0025–0028; its kind CHECK is 0025's list plus the two new kinds):
- `exchange_reservations`: `id` uuid, `submission_id` FK, `productsorder_id` FK, `replacement_variant_id`, `replacement_sku`, `units`, `amphora_name` UNIQUE (`#RSV-<id>`), `amphora_order_id`, `state`, `unblock_at`, timestamps, `release_reason`.
- One live row per (submission_id, productsorder_id): partial unique index where state ≠ released. Two lines on the same SKU are two rows.
- `replacement_sku` is the SKU acceptCoverage checked (stockGate.ts, resolved from `new_variant_id` via variantSkus.ts), frozen by the start statement, never `submission_lines.sku` (that is the RETURNED item, shopifyReturn.ts:381-383).
- `shipment_effects.reservation_id uuid REFERENCES exchange_reservations`: effect ownership is data, as 0025 did with `method_change_id`.

## R2-3 States and observation [F4, F7] (replaces D2's confirm rule)
- The `amphora_reserve` effect confirms on the 201 or on adoption by `order_names` (identity = our `#RSV-<id>`, Amphora's id stored once read). Effect confirmation ≠ allocation.
- The R2-1 observer also reads every `requested` row (GET ?order_names=) and moves it: PROCESSING_RESERVED_STOCK → `reserved`; EXCEPTION* or a refusal → `short` (alert) and immediately a release effect (an EXCEPTION order is live work for Amphora staff and must not linger); still NEW 30 min after the create → `unknown` (alert, ops decides; never inferred as short).
- `short → released` and `unknown → released` exist, so settlement's precondition can always be met.
- Between allocation and the next observation a unit counts twice (still `requested` demand, already gone from `available`). This fails closed: a wrong refusal for ≤15 min, never an oversell. Stated, accepted.

## R2-4 Coverage [F2] (replaces D3)
Coverage keeps subtracting open demand line by line, but excludes a demand line whose OWN reservation (joined on productsorder_id) is `reserved`, and treats that line as covered. Reservation rows never subtract on their own. A reserved row whose line left open demand subtracts nothing and gets released by R2-1.

## R2-5 Settlement swap [F5, F6, F9] (replaces D4)
- Admission to settlement (run.ts:118-138, the same transaction that admits it) inserts the `amphora_reserve_release` effects (reason `settled`) and dispatches them straight after commit via effectDispatch, as finishCancellation does.
- The release confirms ONLY on the order's status CANCELLED read by GET (never on inventory counts).
- orderCreate's claim precondition: every reservation of the submission is `released`. Settlement resumes on its next pass.
- Unknown cancel and GET still shows the reservation: operator/engine `redispatch` (a cancel that did not land is safe to re-send). Amphora refuses the cancel (order moved past reservation): settlement hold + P1 alert.
- **Real gap:** cancel (seconds) + Amphora release (~1 min) + next settlement pass (settlement-recovery */15) = worst case ~16 min, not "minutes". If the unit sells in that window, the existing coverage re-check refuses and the stock-short hold catches it, as today.

## R2-6 Backfill [F11] (replaces D7)
Operator command, dry run then write, inside the cutover pause, through the effect engine only. Per SKU, in `accepted_at` order, it creates reservations only for lines that Amphora's `available` covers. Uncovered lines get a `short` row + alert, with no settlement hold before the parcel arrives. Legacy accepted submissions are included.

## R2-7 Live checks before the provider code is final (Santi's OK needed: real Amphora orders, cancelled at once)
- **L1, out of stock:** reserve 1 unit of a SKU with 0 available; read status every 2 min for 20 min; cancel. Decides what `short` looks like (NEW forever vs EXCEPTION vs refusal).
- **L2, release timing:** reserve 1 in-stock unit, wait for PROCESSING_RESERVED_STOCK, cancel, read status AND inventory every 15 s. Confirms that CANCELLED and the stock coming back happen together (R2-5 relies on it).
- In the Neon-branch E2E: check that a reserved unit lowers Shopify's sellable stock, and that it allocates at location "10" (the one readAvailable reads) [F13].

## Tests added (beyond rev 1)
A voided/refunded line keeps no subtraction and gets released; two lines on one SKU; both legacy acceptance writers reserve; EXCEPTION → short → released; NEW for 30 min → unknown; expiry at unblock_at − 7d; unknown cancel → redispatch; refused cancel → hold; orderCreate never claims before CANCELLED. Revert proofs: drop the per-line join (last-unit test fails); drop the precondition (swap test fails); drop the legacy include (legacy test fails).

## Cutover gates (replaces rev 1's)
0029 after 0028; L1 and L2 done and recorded; R2-6 backfill run; open-return age measured (no open accepted return older than 83 days, or it gets released and alerted at cutover).

---
# REV 3 (2026-12-07): round-2 fixes. Review cap (2 rounds) reached; these close round 2's open items. Coordinator verified finding 1 (cancellation/commands.ts:103-107 hands `holder` back on failure) and ledger.ts:606-616.

## R3-1 One shared predicate: the reservation's end is TERMINAL state, never a lock [r2 #1, #2, #4]
- New named predicate in ledger.ts: `exchangeLineEnded(sl, s, p)`. It is true when any of these holds:
  - submission state ≠ `accepted` (e.g. `cancelled` written by finishCancellation, submissionScope.ts:839-844);
  - `sl.settled_at` is set;
  - `p.refunded`;
  - a settlement_approval exists for the line;
  - the exchange_order op is `done` or `void`;
  - a `manual` hold;
  - a row in `line_dispositions` for the line.
  It deliberately does NOT read `holder`: the cancellation holder is a lock that is handed back on failure.
- `openDemandWhere` = CAMBIO ∧ settlementEligible ∧ NOT exchangeLineEnded ∧ `holder IS DISTINCT FROM 'cancellation'`. Coverage keeps the holder exclusion it has today. The predicate is not redefined.
- **Start builder (R2-1):** reserves only the CAMBIO lines where NOT exchangeLineEnded at the moment the statement runs. A money-only legacy approval (legacy.ts:93/168) therefore reserves nothing.
- **Observer (R2-1):** releases exactly the live reservations whose line satisfies exchangeLineEnded. The reason is the first clause that matched (`cancelled`, `settled`, `refunded`, `approved`, `voided`, `manual`, `disposition`). Transfers are a disposition.
- **Intended change from rev 1:** hold `--take` voids the op, so the reservation is released at --take (the operator is handling it by hand), not at --done.
- Tests: one per clause (each one releases), and a failed cancel (the holder is handed back) keeps the reservation.

## R3-2 Settlement release lives in the admission transaction [r2 #3] (corrects R2-5's citation)
- The release effects (reason `settled`) are inserted by a CTE inside `insertAdmission` (ledger.ts:386-475). It runs in the same `transact([...admissionLocks, statement])`, with the submission and its shipments already locked.
- admission.ts:268 dispatches them through effectDispatch after the commit. run.ts:118-138 only gains the claim precondition (every reservation `released`).
- **Real gap:** it runs from admission to the orderCreate claim, so it includes the exchange op's `after` chain and any stock-short hold in between. That is still far shorter than today's acceptance-to-settlement exposure. If a unit sells inside it, the existing coverage re-check refuses and the hold catches it.

## R3-3 Name [r2 #5]
The table is `amphora_stock_holds`, not `exchange_reservations`, which would be too close to the existing `receipt_reservations` (ledger.ts:436-442). Every "reservation" table, column and effect name in rev 2 reads accordingly; the effect kinds stay `amphora_reserve` and `amphora_reserve_release`.

Per-mechanism after rev 3 (reviewer's round-2 table plus these fixes): every mechanism is FOUNDATION. Build waits only on live checks L1/L2 (Santi's OK) for the R2-3 status classification. Everything else can be built now.

---
## Build record + decision (2026-12-07)
- Built on feat/amphora-stock-holds (9941eed..3ecc97a, 8 commits, 61 new tests). Whole-branch review (fresh Claude): FIX FIRST. 2 P1 (refused release / id-less unknown hold block the exchange with no operator exit), 6 P2, 6 P3. Fix round in progress: resolve-stock-hold operator script, 6 h blocked-claim alert, unknown holds classified, taken-hold terminal clause, backfill reuses assess and adds an 83-day age guard, awaiting_confirmation_at column instead of an evidence flag, pg16 race test.
- **Santi decision (P2-6):** at the settlement re-check, the customer whose unit was held keeps it. A line whose own hold was released `settled` for this admission is covered by its returned unit; earlier unheld demand does not take it. This supersedes rev 1–3's "re-check unchanged".
- Cutover: 0029 before the deploy (recovery reads stock_hold_id). Add a Neon E2E of the `#RSV-` order_names read-back.
