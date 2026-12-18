# Remove SELF from new returns (2026-12-17)

Tier: LIGHT (UI and eligibility; no change to how an existing agreement is priced or settled).

## Decision

Santi, 17 Dec 2026: the portal stops offering "Lo envío yo" (SELF, the customer ships with their own carrier)
for new returns. SELF caused the most trouble: of 69 SELF submissions, 21 were cancelled and 7 held. About 60
SELF returns are in progress and must keep working end to end: tracking entry, verification, the ops
Confirm/Reject panel, nudges, receipt and settlement.

## What exists today (origin/main 0e671df)

- SELF is the only lane a customer could ever choose. Every other lane comes from the address
  (`defaultMethodFor`). `lib/returnMethods.ts` `resolveReturnMethod` honoured a `"SELF"` claim when the return leg
  cost something (`selfBookingOffered`), and ignored any other claim.
- The portal offered it in `ReturnMethodChoice` on the address step (`secondWindow.tsx`), held it in the wizard
  (`portalWizard.ts` `method` / `methodChanged`, `wizardContext.tsx` `chooseMethod`), priced it client-side
  (`selectionTerms(..., method)`, `summary.tsx`) and sent it as `method` to `submitReturn`.
- Server: `submitReturn` → `decideMethod` → `persistReturnMethod` → `createStripeUrl(method)` →
  `proposeCurrentSelection` / `selectionTerms(method)`; the free lane calls `createReturnShipment(method)`, the paid
  lane comes back through the Stripe webhook, which reads `orders.return_method`.
- `createStripeUrl` has one caller: `submitReturn`. So these paths only ever build NEW agreements.

## Design

1. **The lanes a new return may use are explicit data.** `lib/returnMethods.ts` adds
   `type NewReturnMethod = Exclude<ReturnMethod, "SELF">`. `ReturnMethod` keeps `"SELF"`: stored rows
   (`orders.return_method`, `return_submissions.return_method`) and every follow-up path still read it.
   `defaultMethodFor` returns `NewReturnMethod`. `selfBookingOffered` is deleted.
2. **The server refuses, fail closed.** `admitLaneClaims(claimed, shownTerms)` (was `methodClaimRefusal`, see
   "Merged with #63") returns `"self-booking-withdrawn"` for SELF in either place a request names a lane; the lane of a new return is `defaultMethodFor` its address (any other claim is
   ignored, as before). `submitReturn` applies the refusal FIRST, before reading the window or the order and before
   anything is written, booked or charged (the durable ops alert is the only write). It is not silently swapped for
   a Correos/Amphora booking, because a label is a real uncancellable parcel the customer did not ask for. The
   existing `alertSubmitRefused` tells ops, and the portal shows `t.action.selfBookingWithdrawn` in all six
   locales. The lane is then resolved after the locale write, as before (`getOrderById` is request-cached);
   `decideMethod`, which loaded the basket and fee table only to arbitrate SELF, is gone. `createReturnShipment`
   and `persistReturnMethod` take `NewReturnMethod`; the Stripe webhook books an in-flight SELF checkout from the
   stored submission (`createSelfBookedReturn`, unchanged).
3. **The wire contract stays compatible.** `submitReturnInput.method` becomes optional (same enum): a new portal
   sends no claim, a stale tab that sends `CORREOS`/`AMPHORA` still submits, a stale `SELF` gets the clear refusal
   above rather than a generic `invalid-input`.
4. **New-agreement code takes `NewReturnMethod`.** `createStripeUrl`, `proposeCurrentSelection` and
   `selectionTerms` can no longer be handed SELF (compile error). `selectionTerms` drops its `method` parameter
   (it only fed `selfBooked`, now always false for a new agreement). `buildAgreement` keeps `selfBooked`: legacy
   terms (`lib/settlement/legacyTerms.ts`) price existing SELF returns with it.
5. **The portal stops offering it.** Delete `ReturnMethodChoice` and its render test; remove `method`,
   `methodChanged` and `chooseMethod` from the wizard (no state for a choice that does not exist); `summary.tsx`
   loses its `method` prop and the self-booked display branch; `AsyncButton` stops sending `method`.
6. **Copy.** Remove the `method` block (`title`, `ourLabel`, `selfLabel`, `selfHint`, `free`) from es/en/de/it/nl/fr:
   only the deleted component read it. Keep every string existing SELF customers still see: `tracking.*`, the
   self-return instruction/nudge/tracking emails (`lib/emails.ts`), and the portal's tracking capture
   (`TrackingCapture`, gated in `clientOrder.tsx` on the stored return, not on the choice).

## Unchanged on purpose

`createSelfBookedReturn` (the Stripe webhook still books a SELF checkout opened before the deploy),
`submitTracking`, `pinSelfTracking`, `selfTrackingReview` (ops panel), `selfReturnSweep`, `selfReturnNudges`,
`cancelEligibility`, `legacyTerms`, `amphoraWebhook`, the crons, the DB schema and its CHECK constraints.

## Tests (TDD)

- `returnMethods.test.ts`: SELF claim → `self-booking-withdrawn` for any country and fee; other claims → address lane.
- `selfBookedRouting.test.ts` (rewritten as the submit-boundary test): a SELF submit is refused, writes no
  `return_method`, opens no checkout, books nothing, also on a free return leg and before the window is read; a
  CORREOS/absent claim still books the address lane; the Stripe webhook path for an existing SELF row is untouched
  (existing webhook tests).
- `selfBookedFee.test.ts` / `selectionTerms.test.ts` / `portalWizard.test.ts`: the SELF-pricing and method-choice
  cases go (that path no longer exists for a new return; it would not compile); our-lane controls stay.
- `portalWizard.render.test.tsx`: no "Lo envío yo" option is rendered; submit sends no `method`; a
  `self-booking-withdrawn` refusal shows the message.
- Existing SELF follow-up suites (tracking, review panel, sweep, nudges, cancel, legacy terms, webhook) pass unchanged.

## Known limits (Codex review, 17 Dec)

- **A tab already open on the OLD bundle** sends `method: "SELF"`, gets the refusal, but its old JavaScript does
  not know `self-booking-withdrawn` and shows the generic `t.action.failed`. It fails closed (nothing booked or
  charged, ops alerted); a reload loads the new bundle. JavaScript already running cannot be retrofitted. If Vercel
  Skew Protection is on, such a tab is routed to the OLD deployment, which still accepts SELF until the skew window
  ends: check the project setting before deploying.
- **Pre-existing, not introduced here:** `persistReturnMethod` writes the new return's lane onto
  `orders.return_method` before the proposal is accepted. On an order with an existing SELF return, starting a
  second return overwrites `SELF`, and order-scoped SELF readers (nudges, ops review, Amphora reconciliation,
  cancel, legacy terms) stop seeing it. The root fix is lane ownership on the submission (F4 on feat/change-method),
  larger than this change.
- DECIDED (Santi, 17 Dec 2026): the address step subtitle no longer asks the customer to choose. EN "This is how
  you'll return the selected items", ES "Así es como devolverás los productos seleccionados", and direct
  translations in de/fr/it/nl.

## Interaction with change-method (feat/change-method, unmerged, 160 commits ahead)

It also edits `submitReturn.ts`, `portalWizard.ts`, `wizardContext.tsx`, `asyncButton.tsx`, `payments.ts` and the
locales, so merging the two will conflict in those files. Its SELF→collection change moves returns away from SELF
and does not need SELF to be offered; whoever merges second keeps both (its `commandId`, this branch's removal of
`method`).

## Done when

Suite, `tsc --noEmit` and `next build` green; screenshots of the address step before/after at desktop and 390px;
one Codex code review with its implementation findings fixed.

## Merged with #63 (18 Dec 2026)

PR #63 (original-variant facts, migration 0016b) was merged and deployed to production first (main 36d2844).
This branch then merged main. Rule for the 12 conflicted files: #63's code is kept as it is (one valuation per
submit via `loadBasket`, `shownTerms` / `terms-changed`, `unpriceable` / `facts-unreadable`, the exact-money
refusals, `carried_cents`), and only the SELF withdrawal is re-applied on top.

- `selectionTerms(basket, legs, payout)`: no method parameter; `selfBooked: false`. No non-SELF amount changes.
- `submitReturn`: a request names a lane in two places, the legacy `method` claim and `shownTerms.method`. Both
  are judged FIRST, in one decision (`admitLaneClaims`, lib/returnMethods.ts), before the window, the order,
  Shopify or the fee table are read and before the locale write; the durable refusal alert is the only write. The
  admitted shown terms come back narrowed to `NewReturnMethod`. #63's `decideMethod` / `resolveReturnMethod` path is
  gone: the lane is `defaultMethodFor(country, amphoraEnabled)`.
- `ShownTerms.method`, the wizard's `method` and the page's `defaultMethod` are `NewReturnMethod`. The wizard has no
  `methodChanged` and no separate `lane`: its method is the server's lane, followed on `laneResolved` and adopted on
  `terms-changed`.
- The screens describe that lane, never one re-derived from the country: the address step reads `wizard.method`
  (it used `isInternationalOrder`, which ignored the Amphora switch), and the final step shows the lane being
  confirmed ("Return method: …", existing strings), so a lane the server changed is visible before reconfirming.
- The client sends `shownTerms` and no `method`.
- Tests. Removed, because the behaviour is gone: SELF makes a payout necessary (render), SELF could not be
  persisted (submitValuation), the method-choice reducer events and `returnMethodChoice.render`. Rewritten: SELF
  claimed / shown / both → refused with no read, no locale or lane write, no submission, checkout or booking, one
  refusal alert, and the same refusal when the window is closed or Shopify is down; a lane changed by the server at
  equal money is shown and confirmed; the address step follows the wizard's lane (AMPHORA on a Spanish order,
  CORREOS on a French one). submitValuation's fixtures now send schema-valid shown terms (each call parses
  `submitReturnInput`) instead of null.
- Not fixed here (pre-existing, Codex P1-3): the lane is also written to the order (`orders.return_method`), so a
  second return on an order with an open SELF return moves order-scoped readers (SELF tracking review, cancel) off
  SELF. The root fix is submission-owned lane state (F4); see "Existing SELF returns" above.

Codex code review of the merge (3528cb7): REJECT, money equivalent to #63; P1 late shown-SELF check, P1 lane not
shown, P2 tests blind to the premature write, P2 lost visible-change assertion. All four fixed as above.

Checks: tsc 0; suite 188 files, 2401 passed, 2 skipped; `next build --webpack` 0.
