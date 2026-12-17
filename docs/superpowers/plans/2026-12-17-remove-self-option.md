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
2. **The server refuses, fail closed.** `resolveReturnMethod(claimed, country, amphoraEnabled)` returns
   `{ ok: true, method: NewReturnMethod } | { ok: false, reason: "self-booking-withdrawn" }`. A `"SELF"` claim
   (a stale tab, a crafted POST) is refused before anything is written, booked or charged; it is not silently
   swapped for a Correos/Amphora booking, because a label is a real uncancellable parcel the customer did not ask
   for. `submitReturn` returns the typed refusal, the existing `alertSubmitRefused` tells ops, and the portal
   shows `t.action.selfBookingWithdrawn` in all six locales. `decideMethod` no longer loads the basket or fee
   table (that was only to arbitrate SELF).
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

## Interaction with change-method (feat/change-method, unmerged, 160 commits ahead)

It also edits `submitReturn.ts`, `portalWizard.ts`, `wizardContext.tsx`, `asyncButton.tsx`, `payments.ts` and the
locales, so merging the two will conflict in those files. Its SELF→collection change moves returns away from SELF
and does not need SELF to be offered; whoever merges second keeps both (its `commandId`, this branch's removal of
`method`).

## Done when

Suite, `tsc --noEmit` and `next build` green; screenshots of the address step before/after at desktop and 390px;
one Codex code review with its implementation findings fixed.
