# Value an exchange from the exact variants' own facts — plan rev 3, 15 Dec 2026

HEAVY tier (money). Base origin/main `24b509e`, branch `fix/original-variant-facts`. Santi, 15 Dec: "fix the portal
first, draft a plan and build it."

Rev 1 was written before Codex's independent Phase A review
(`/private/tmp/claude-501/s/682004537387/scratchpad/codex_price_A.out`). Rev 2 takes its findings; those parts are
marked [A].

## The case (verified)

Order #313055 (Álvaro) was placed 18 Nov with code BLACK5 (5 %). Source: Shopify read-only, and Gmail thread
`1a269ac815d17e6f`.

| Line | List price now | BF line price | Paid | Depth |
|---|---|---|---|---|
| Garnet Crewneck L (product now DRAFT) | €55 | €28.00 | €26.60 | 0.4836 |
| Block Grey Zipper Hoodie L | €72 | €51.00 | €48.45 | 0.6729 |

He exchanges the Garnet for the Orange Crewneck M (€55):
- The portal quotes €55 × 0.6729 = €37.01, borrowing the hoodie's depth through the order median. With shipping he is
  asked for €18.91.
- With the Garnet's own facts, the Orange costs €26.60, so he pays only the €8.50 shipping. That is €10.41 less.
- Codex reproduced both figures with the repository's own functions.

## Root cause

The portal uses the catalogue of what can be OFFERED (`getProducts()`, `db/queries.ts:772-810`: the first 250 ACTIVE
products, the first 50 variants each) as its source of FACTS about variants already bought or already chosen. Three
mechanisms built on that:

1. **Price falls back to the order median.** When the bought variant is missing from the offer list,
   `replacementPricing.ts:138-188` prices it from the order's median depth, or from the list price.
2. **An unknown replacement is priced as "paid".** It is silently treated as a free swap (`:169-179`), and it is not
   flagged as degraded.
3. **Weight falls back to 500 g.** `parcelGrams` (`basket.ts:47-65`) gives 500 g to anything it cannot find, which feeds
   the tariff band, the exchange-or-return tariff choice, SELF eligibility and Shopify's declared fee.

The same miss happens for DRAFT and ARCHIVED products, for products past number 250 and for variants past number 50.

## Rules 1, 2 and 4 (verbatim, foundations.md)

1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, "until phase N"
   stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix
   (or stop and ask) — never ship the patch silently.
2. Before designing anything, read the official skills and docs for what already exists, and reuse it instead of
   rebuilding.
4. Identity, state and ownership are explicit data with stable ids — never derived from content, position, object
   identity, names, lineage or quote text.

Primitive: Shopify Admin GraphQL `nodes(ids:)` with a `ProductVariant` fragment. This extracts the transport the repo
already uses in `getVariantsByIds` and the SKU reader (`db/queries.ts:623-743`), plus `toGrams` and `variantGid`. No
agent primitive applies. The submission ledger stays the owner of agreed money.

## PR — exact variant facts, one valuation

**V1. `readVariantFacts(ids)`** in `db/queries.ts`, a new projection on the shared `nodes` transport [A].
- It reads `id`, `price`, `product { id status }` and `inventoryItem.measurement.weight { unit value }`.
- Ids are made canonical with `variantGid` and deduplicated. Batches of 250 stay within Shopify's limits.
- Results are matched to requests by the returned GID, never by position in the response.
- The result per id is typed: `{ kind: "found", productGid, priceCents, grams | null, status }`, or `{ kind: "absent" }`
  for a null node.
- An HTTP or GraphQL failure throws; a partial map is never returned.

**V2. One pure valuation contract** in `lib/replacementPricing.ts` and `lib/basket.ts` [A]. It takes the order lines
(`productsorder.id`, `productId`, original variant, replacement variant, paid unit price, quantity) and the facts by
canonical GID. The rules:
1. The returned value is the stored paid line total, unchanged.
2. A same-product replacement costs exactly the returned line total. Ownership is proven by `facts[replacement].productGid`
   equalling the line's `productId`.
3. A different-product replacement costs its own current price × (paid unit ÷ the original variant's OWN current price),
   capped at 1 as today. This is the policy carried over unchanged; Santi's A/B on it is open and not part of this PR.
4. Parcel grams = Σ the original variant's grams × quantity.
5. One line's price never depends on another line. `orderRatio`, the `median` and `none` bases and `fallbackRatio` are
   DELETED.
6. A fact that is needed but missing gives an explicit `unpriceable` result for that line, with the reason (`original-absent`,
   `original-no-price`, `replacement-absent`, `replacement-not-offerable`, `ownership-mismatch`, `weight-absent`).
   - Only the facts the operation actually needs are required. A pure refund needs no list price.
   - A same-product swap needs no list price.
   - The parcel weight needs every selected original's grams.
   - The 500 g fallback is DELETED from money decisions.
7. Integer-cent sums and exact same-product line totals are kept.

**V3. Separate inputs.**
- The offer (`getProducts`, ACTIVE) feeds ONLY the picker: which products and sizes can be chosen.
- Every price and every weight comes from the facts.
- A replacement must be `found` with status ACTIVE (`replacement-not-offerable` otherwise).
- The picker prices each SIZE from that size's own variant, not `edges[0]` [A] (`dialogForm.tsx:245-248,389-409`).

**V4. Server: one valuation per proposal** [A].
- `loadBasket` loads the authorized order, reads the facts for the order's originals and the selected replacements,
  and values ONCE against one fee table.
- `decideMethod` (SELF eligibility) and `currentAgreement` / `buildAgreement` consume that single valuation, so the
  double read in `submitReturn.ts:65-78` and `submissionProposal.ts:47-61` is removed.
- Any `unpriceable` line refuses the proposal with a typed reason. No Stripe session and no submission are created.
- One durable ops alert is queued (dedupe `unpriceable:<order>:<line>:<reason>`). The customer sees "we can't price
  this exchange online, write to us" (es/en/de/it/nl/fr, the existing locale files).
- The existing alert that fired after the fact on degraded pricing (`payments.ts:46-89`) is removed, because a
  degraded checkout can no longer happen.

**V5. Client.**
- `app/[id]/page.tsx` reads the facts once, after the access check, and passes a serializable
  `Record<gid, VariantFact>`.
- `wizardContext` owns the valuation. These surfaces read it and do no maths of their own: `summary`, `firstWindow`,
  `lastWindow`, `productLineClient` ×2, `dialogForm`, `secondWindow`, `secondWindowForm` and `thirdWindow`.
- Confirmed rows show the amount stored in their submission line, not a fresh price [A].
- A deleted original no longer crashes the page (`getProduct` null-safe, `db/queries.ts:560,600`); its line shows as
  unpriceable [A].

## Out of this PR, named and ordered

- **P-A. Audit of agreements already accepted** (read-only, next).
  - It looks for accepted or settled submissions with a different-product exchange line whose agreed replacement price,
    recomputed with V2 against the original's facts, is higher than agreed. It also covers awaiting-payment Stripe
    sessions that are still open.
  - Output: customers owed a refund. Santi decides how to pay them, via operator holds. Álvaro has not paid, so he is
    not in this set.
- **P-B. Santi's policy A/B** for different-product exchanges, and discount stacking.
- **The Amphora P0 branch** (`fix/amphora-listing-pages`) also changes `legacyTerms` and the admission dependencies. It
  merges FIRST; this branch rebases onto it, and a whole-branch review checks both.

## In-flight money and deploy

- Agreements already accepted, admitted operations, and legacy rows already recorded are frozen. Nothing changes for
  them (`submissionScope.ts:53-133`, `ledger.ts:179-217`).
- **Legacy admission** (`legacy.ts:74-115` → `legacyTerms.ts:86-97`) values confirmed rows that have no submission at
  settlement time, so their terms can change after the deploy [A].
  - Before deploying, a read-only script lists that population by order, Shopify return and productsorder ids. For each
    it shows the old terms next to the V2 terms (weight, both fee legs, tender, payout).
  - Any that differ are put on an operator hold until Santi rules. Every line that cannot be priced is held anyway,
    because admission refuses it.
  - `approvedTerms` and `recordedTerms` are unchanged.
- **Stripe sessions still open** for affected awaiting submissions are listed by P-A. A new proposal supersedes them, as
  today.
- **The quote shown can go stale:** the server's terms are the only authority, and the existing checkout already
  re-proposes, so a quote the browser shows does not bind anything.
- **Scope and permissions:** an app-credential smoke test reads a DRAFT, an ARCHIVED and a deleted variant, checks the
  measurement field, and times a 250-id batch against the 60 s page budget.

## Tests

The existing tests that encode the defect are REWRITTEN to the new contract, not deleted silently:
- the median, list-price and missing-replacement-as-paid cases in `replacementPricing.test.ts`;
- the 500 g case in `basket.test.ts:184-209`;
- the borrowed-ratio parity test (`priceParitySummaryVsProductLine.render.test.tsx`);
- `exchangeFallbackAlert.test.ts`.

Added, using a GraphQL-aware fake that returns only the fields the query selects
(`freshExchangeSizes.render.test.tsx:24-38`):
- **#313055 end to end through the real reader, `loadBasket`, proposal and agreement:** Orange = 2660 cents, net 0, and
  Stripe line items return 500 + outbound 350 = 850, with no merchandise line. Funding persisted = 850.
- **Sibling independence:** remove, reorder, reprice or confirm the hoodie, and the Garnet's valuation stays identical.
- **Facts lookup:**
  - DRAFT and ARCHIVED originals resolve, and never appear in the picker;
  - an original beyond product 250 or variant 50 resolves;
  - bare ids and GIDs both resolve;
  - the same variant on two lines at different paid prices keeps two different prices;
  - an ownership mismatch is refused.
- **Pricing edge cases:**
  - #311749's same-product swaps stay exact;
  - fractional unit prices;
  - the picker prices each size from its own variant.
- **Weight:**
  - DRAFT 900 g × 2 = 1800 g, for refunds too;
  - unit conversions;
  - the 1000/1001 g tariff boundary;
  - split zones;
  - a fee-sign crossing;
  - SELF from the same snapshot.
- **Refusals:**
  - a missing original or replacement → `unpriceable`, no proposal, no Stripe call, one alert, and the other lines still
    valued;
  - a Shopify failure → a thrown error, never a fallback.
- **Frozen paths unchanged:** a frozen submission is untouched by changes in Shopify; legacy admission is held when its
  terms differ.
- **Revert-to-prove:**
  - put the order median back → the #313055 test fails with 3701;
  - put the 500 g fallback back → the weight test fails;
  - put the paid-for-unknown-replacement back → the refusal test fails.
- The single-fork suite is green, and `tsc` and `next build` pass.

## Rollout

1. Merge after the Amphora P0.
2. Run the legacy comparison and P-A read-only. Santi reviews, and the holds are placed.
3. Deploy. Open #313055's quote read-only (do not submit): it must show Orange M €26.60 and a total of €8.50.
4. Santi decides the reply to Álvaro.

## Decisions

- D1 (decided here, Codex to judge): a line we can't price refuses online self-service for that proposal and alerts
  ops. Nothing is guessed. The availability cost: a customer whose variant Shopify has DELETED must write in.
- D2 (Santi, already open): P-B policy.

## Rev 3 — Codex round 1 corrections (`codex_price_B.out`). Where rev 3 and the sections above differ, rev 3 wins.

**R1. V1 contract.**
- An id that is not a valid variant id is an `invalid` result, never dropped silently.
- A successful response must account for every requested id. A returned GID that was never requested, a duplicate GID
  or a malformed node makes the whole read `unreadable`, never a partial map.
- `priceCents` and `grams` are each nullable on their own. A missing price does not block a refund or a proven
  same-product swap.
- The valuation projection never requires a title, so it does not reuse `getVariantsByIds`' mapper (`db/queries.ts:674`).
- API version: the same pinned version as the existing reader. The smoke test records the query cost of a full 250-id
  batch, and the batch size is lowered if Shopify's cost limit requires it.

**R2. V2 contract.**
- Original ownership is proven explicitly: `facts[original].productGid === productGid(line.productId)`, otherwise
  `ownership-mismatch`. The same check applies to the replacement for rule 2.
- A paid unit or quantity that is invalid (not finite, negative, or a non-integer quantity) gives `invalid-input`. The
  current coercion to 0 or 1 (`basket.ts:162-163,187-188`, `replacementPricing.ts:167`) is deleted.
- Rounding is kept exactly as it is today:
  - returned cents = round(paid unit × quantity), rounded once;
  - a same-product swap reuses those cents;
  - a different-product replacement = round2(unit price × depth) × quantity.
- A different-product swap with an original list price of 0 or a paid unit of 0 gives `no-depth` (unpriceable). It is
  never made free silently.
- Grams must be finite and > 0, otherwise `weight-absent`.
- The result is either `complete` (with aggregate cents) or `incomplete` (each line's own value or its typed reason).
  An incomplete basket exposes NO aggregate money, so no fee, agreement or checkout can be built from it.

**R3. Facts for the size choices.**
- The offer query already selects each variant's id, price, product and weight (`db/queries.ts:524-553`). Its variants
  are projected through the SAME fact mapper.
- The facts read directly by id (originals, saved replacements, the replacement being submitted) override the offer's
  projection for the same id.
- On submit, every selected replacement is re-read directly, and must be ACTIVE and offerable (`isOfferedProduct`,
  `lib/replacementCatalogue.ts`).
- Until a size is chosen, the picker shows no price; `edges[0]` and first-variant pricing are removed.

**R4. Proposal guards are unchanged:**
- the return-window check (`submitReturn.ts:169-173`);
- the order in which the method is persisted (`:183-191`), so the agreement's method is the method actually booked;
- the payout requirement;
- fulfillment-line resolution and Amphora coverage;
- submission persistence and payment binding.

The unpriceable alert REPLACES the generic refusal alert for this case (`submitReturn.ts:197-206`). It goes through
the existing outbox, keyed `unpriceable:<order>:<productsorder id>:<variant gid>:<role>:<reason>`. Shopify unreadable
→ a temporary-failure message to the customer and no alert per line. The customer copy covers refunds too, not only
exchanges.

**R5. Terms the customer has not seen are never accepted.**
- The submit input gains `shownTerms`: per productsorder id, the returned and replacement cents, plus the return-leg,
  outbound-leg, fee, payout and net cents, and the method.
- The server compares them with its own valuation. Any difference → `409 terms-changed` carrying the server's terms.
  The wizard re-renders them and asks the customer to confirm again. No Stripe session is created and no free
  acceptance happens.
- What the browser sends can only BLOCK. The money always comes from the server's own valuation, which is what is
  persisted.
- This applies to both the paid path and the free path.

**R6. Confirmed rows and historical display.**
- A confirmed row shows its persisted amounts, joined by order, accepted submission, `productsorder_id` and Shopify
  return line (`submissionScope.ts:33-40`, `schema.ts:352-362`).
- A confirmed legacy row with no submission shows "amount on record unavailable"; it is never revalued live.
- `summaryLine.tsx:69-72` no longer falls back to `item.price`.
- A saved replacement outside the offer list is shown from its direct facts.

**R7. Legacy admission** (replaces "operator hold", which needs an accepted submission). Legacy admission
(`legacy.ts:74-118`) already refuses with typed `held:` outcomes, and the change keeps to that mechanism.
- Facts that cannot be priced → `held: unpriceable:<reason>`.
- That refusal covers all three entry points: settleRow, auto-approve and cancellation.
- Before the deploy, a read-only script counts the confirmed-without-submission population and shows each basket's
  terms under the old and the new code side by side.
- D4 (Santi) decides what happens to the baskets whose terms differ. The count comes first.

**R8. P-A corrected.**
- An overcharge = the agreed replacement cents are HIGHER than the V2 recomputation. #313055 would show 3701 agreed
  against 2660 recomputed.
- The population is every accepted or settled submission with at least one original that today's ACTIVE catalogue
  misses: refunds and same-product swaps too (weight), unknown replacements, fee-lane changes, and later returns of
  replacements.
- The output comes in three classes:
  1. detriment shown against actual Stripe and refund records;
  2. possible exposure that needs historical evidence (today's facts do not prove past prices);
  3. open and unpaid.
- Read-only, and it does not block this build.

**R9. Stripe sessions still open at cutover.** Superseding a submission does not stop Stripe from collecting on its
session (the webhook handles that as "paid without a confirmed return", `stripe/route.ts:149-170`).
- At cutover a read-only list is made: awaiting submissions created in the last 24 h whose quote changes under V2,
  with their Stripe session ids.
- D3 (Santi) decides what happens to them.

**R10. Tests corrected.**
- #313055: basket merchandise net 0; agreement net -850; Stripe 850 and funding 850. The €8.50 shipping total is only
  asserted with the fixture's measured grams and the tariff. The live check reads the real weight.
- Revert-to-prove:
  - (a) wire the originals back to the ACTIVE catalogue → #313055 shows 3701;
  - (b) with facts genuinely absent, put the median back → the refusal test fails;
  - (c) put the 500 g fallback back → the weight-absent test fails;
  - (d) put paid-for-unknown back → the replacement refusal test fails.
- Added:
  - ownership mismatch, invalid id, malformed quantity or amount;
  - reordered, null, incomplete or duplicate nodes, and a failure in a second batch;
  - a missing price with a valid weight: the refund and the same-product swap stay available;
  - a missing weight → no tariff, no agreement, no checkout;
  - a saved replacement beyond the catalogue limits;
  - a replacement that turns DRAFT after it was saved → reselection required;
  - a SELF persistence failure;
  - `terms-changed`, on the paid path and the free path;
  - a confirmed row reused after a cancellation;
  - legacy admission through all three callers;
  - a later return of the Orange is valued at €35.10 (`replacementLines.ts:159-160`);
  - rendered parity across the picker, preview, saved card, summary, address, payout and final steps.
- Also compiled and adjusted: `types/index.ts:192-203` and the scripts `verify-311749-fix.ts`, `reconcile-legacy.ts`
  and `audit-exchange-overcharges.ts`. The last keeps its own historical 500 g model, independent of live valuation.

**R11. Rollout.**
- Build approval is separate from the production go.
- Before production traffic: R7's count and D4, and R9's list and D3.
- At cutover, exposure is checked again.
- #313055 live check (read-only): the Orange is €26.60. The shipping amount is whatever the real weight and tariff say;
  it is not forced to €8.50.

**Decisions for Santi (before production, not before build):**
- **D3. Stripe sessions affected and still open at cutover.**
  - A (recommended): expire them, so the customer has to check out again at the corrected price.
  - B: honour them, and refund the difference later.
- **D4. Legacy baskets whose terms change.**
  - A (recommended): admit nothing without evidence or terms an operator has approved.
  - B: approve the new calculation as a business decision, recorded with its source.

## Rev 3.1 — Codex round 2 (final, `codex_price_B2.out`): APPROVED FOR BUILD with these amendments

Codex agrees R5 (browser terms can only block) and R7's mechanism are FOUNDATION. Where Rev 3.1 and the sections
above differ, Rev 3.1 wins.

1. **Quantity.** It must be an integer ≥ 1, otherwise `invalid-input`. A zero-unit line is never admitted.
2. **Confirmed rows from accounting records.**
   - Confirmed rows whose submission came from `approvedTerms` or `recordedTerms` (`legacyTerms.ts:251-282`) are labelled
     "settled by operator". Their replacement cents are NEVER shown as the customer's historical quote.
   - Only portal-accepted submissions show their agreed amounts.
3. **R5 also binds the selection.**
   - `shownTerms` carries, per productsorder id: the action, the quantity and the canonical replacement GID, as well as
     the money, the payout and the method.
   - Any difference → `409 terms-changed`, with the server's current selection and terms.
   - Regression test: a second tab switches Orange M to Orange L at the same price → 409.
4. **P-A population.**
   - Every accepted or settled submission with an exchange or a weight-dependent fee is a candidate, whatever
     today's catalogue looks like.
   - Today's misses and the recomputation only CLASSIFY a candidate; they never filter one out. (P-A remains a separate
     read-only workstream.)
5. **D4 scope** covers EVERY legacy basket that is still unresolved, including ones whose old and new calculations are
   equal. Equal calculations prove neither that the customer agreed nor that Stripe collected.
   - **Built in this PR:** the typed `held: unpriceable:<reason>` refusal, and the read-only count script.
   - **Not built in this PR:** the D4 enforcement itself. It changes which legacy baskets auto-approve pays today, so it
     waits for Santi's D4 choice. It goes in as a separate small commit at the same `submissionForRow` boundary, before
     the production go.
6. **D3 list.**
   - It is built from Stripe's actual open Checkout Sessions, enumerated with the
     `scripts/check-legacy-stripe-sessions.ts:23-33` primitive. Sessions are joined by session id and submission id,
     and superseded and unpriceable submissions are included.
   - Completions that race the cutover are reconciled through the webhook's existing unbound-payment path. (This is
     rollout work.)
7. **R10 revert-to-prove (a).** Restoring the ACTIVE-catalogue wiring AND the median together reproduces 3701.
   Restoring only the wiring must give `incomplete` for the Garnet line.

## Rev 3.2 — build notes (Codex code review 2, `codex_price_code2.out`)

These notes record decisions made while building. They do not change the design.

1. **Hold precedence: structural before valuation.** All legacy entry points (admission via `legacyTerms`,
   `approvedTerms`, `recordedTerms` and the D4 census) share `legacyEligibility`. Every structural check runs for the
   WHOLE basket before any line is valued:
   1. `empty-basket` → `legacy-not-one-return` → `legacy-incomplete-line` → `legacy-mixed-tender` (the rows alone);
   2. `shopify-unreadable:<return>` → the return's owner (the one read of the return);
   3. `return-line-missing:<id>` for every line;
   4. only then valuation: `shopify-unreadable:variant-facts` → `unpriceable:<reason>` (admission and census), or,
      per line in basket order, `invalid-input:<id>` → `not-approved:<id>` (explicit terms).

   So a basket that fails both ways is held for its structure, and the variant-facts reader is not called.
   `tests/legacyHoldPrecedence.test.ts` pins the four combined failures:
   - missing return line + unpriceable;
   - missing return line + unreadable facts;
   - invalid explicit amount + missing return line;
   - missing approval + missing return line.
2. **The displayed amount comes only from `LineAmountView`.**
   - Title, image and product membership describe the replacement; they never decide whether the money is shown.
   - A confirmed exchange with persisted replacement cents always shows them.
   - A same-product exchange is shown as one compact `<variant> - €x` line under the single product title.
3. **A confirmed line's owner is resolved, not ranked.**
   - The display projection keeps each submission's id.
   - A line resolves to its ONE accepted owner, using approval membership and reconciliation evidence.
   - Two accepted owners, or sources that disagree, give the explicit state `ambiguous`. It shows no amount and reuses
     the existing "amount unavailable" copy, so there is no new customer text.

## Rev 4 — Santi's decisions built before the production go (15 Dec 2026)

Santi decided (15 Dec): **P-B = A** ("use the discount applied"), **D3 = A** (expire), **D4 = A** (nothing admitted
without evidence or approved terms). D3 is rollout work at cutover (R9 list + Stripe expire, Santi's go). This
revision builds P-B A's no-stacking rule and D4 A's enforcement. HEAVY tier (money): this plan → Codex plan review
(≤2 rounds) → build → one Codex code review.

### W1. D4 = A: legacy admission never computes terms

Census (15 Dec, prod, read-only SQL): **76 rows, 72 baskets, 65 orders** are confirmed, unrefunded, mapped to a
Shopify return line, in no accepted submission and no standing reconciliation; submitted 9 Sep – 15 Oct 2026.
Today `submissionForRow` records an accepted `legacy` submission for them from `legacyTerms` (fresh arithmetic) and
the ledger pays it.

- `recordLegacySubmissionFor` (`lib/settlement/legacy.ts`) keeps `admissionBasketOf`'s DB-only holds (same
  precedence as today), then returns the typed refusal **`held: legacy-unapproved`**. It calls neither
  `legacyTerms` nor Shopify, and inserts nothing. `insertAccepted` and `appDeps` are deleted (no dead path).
- The only ways a legacy row gets a submission stay the two explicit ones: `recordApprovedLegacySubmission`
  (Santi's stated amount, `settlement_approvals`) and the reconciliation's `recordedTerms` (evidence). Both
  unchanged.
- Callers, unchanged code, new outcome:
  - settleRow → `not-settleable` (logged `held:legacy-unapproved`);
  - auto-approve armed → held + alert, as for any held reason; **dry run** logs `WOULD hold … legacy-unapproved`
    instead of "legacy submission to record", so `?dry=1` tells the truth;
  - cancellation → `needs-support` ("row N belongs to no submission (legacy-unapproved)"). The customer gets the
    existing support copy; no new text.
- `legacyTerms` stays for the census, `legacyTermsCompare` and `reconcileLedger`.
- Tests: admission through all three callers returns `legacy-unapproved` and writes no row; an approved legacy
  submission still settles; a reconciled row is still `reconciliation-*`. Revert-to-prove: put the
  `legacyTerms`+insert back → the "writes nothing" test fails.
- Rebase note: the Amphora branch's auto-approve forecast counts a row with no submission as "legacy to record";
  after rebase the forecast must say held `legacy-unapproved`. Checked in the whole-branch review.

### W2. P-B = A: the customer's own discount, never stacked on a new sale

Today (`lib/replacementPricing.ts`): depth = paid unit ÷ the original's CURRENT price; replacement = its CURRENT
price × depth. When the replacement is on a sale of its own today, both discounts apply; when the original is on a
sale today, the customer's depth is measured against the sale price and shrinks.

Rule (different product only; same product stays "exactly the returned line total"):
- **list(v) = max(price, compareAtPrice)**: compareAtPrice ignored when null, unparseable or ≤ price.
- **depth = min(1, paid unit ÷ list(original))**; refuse `no-depth` when list(original) is 0 or paid is 0 (as now).
- **unit = min(price(replacement), round2(list(replacement) × depth))**: your discount carried, or today's price if
  that is lower, never both. × quantity, as now.
- With no compareAtPrice on either side this equals today's formula exactly: #313055 stays €26.60.

Build:
- `VariantFact` (found) gains `compareAtCents: number | null` through the one mapper `toVariantFact`;
  `compareAtPrice` added to `VARIANT_FACTS_QUERY` and `PRODUCT_FIELDS` (a scalar: no extra cost points).
- `replacementCents` is the only caller-facing change; the client and server already share it
  (`lib/basket.ts:191`), so the picker, summary and agreement move together.
- Tests (pure): no sale anywhere = old result; replacement on sale today → min wins (no stacking); original on sale
  today → depth measured against list; compareAt ≤ price ignored; quantity 2; #313055 €26.60.
  Revert-to-prove: drop the `min` → the stacking test fails; measure depth against price → the original-on-sale
  test fails.
- Case 3 (an original's list price changed since purchase) cannot be fixed without price history; named, not
  built.

### Not in this revision
D3 expiry (cutover), P-A audit (read-only), credentialed Shopify smoke test (needs Santi's key), merge after Amphora.

## Rev 4.1 — Codex plan round 1 (`codex_plan_r4.out`): NOT READY; amendments taken, two questions for Santi

Codex: the D4 refusal is FOUNDATION and buildable alone; no second automatic legacy-payment path exists
(audit table in its output). Taken into the build:

1. **D4 structurally read-only.** `submissionForRow` = ownership → existing accepted submission (`submissionOfRow`) →
   `admissionBasketOf` DB holds in today's order (`already-refunded` before `reconciliation-*`, `not-in-basket` for a
   null action) → `held: legacy-unapproved`. Delete `insertAccepted`, `appDeps`, the recording body and any SQL helper
   left without a consumer. Split the write contract: `legacySubmissionCtes(…,"accepted")` accepts only
   `ApprovedLegacyTerms` (from `approvedTerms`); `recordedTerms` → `RecordedLegacyTerms` for `"reconciled"`;
   `legacyValuedTerms`/`legacyTerms` return `ValuedLegacyTerms`, diagnostic only, which no writer accepts (type-level).
   Correct consumer list: census (`legacyValuedTerms`), `legacyTermsCompare`, `reconcileLedger` (supplied terms),
   `scripts/reconcile-legacy.ts` (reference fee).
2. **Cron, both modes.** `submissionForRow` no longer writes, so dry and armed call the same lookup. A held row is
   classified before it consumes cap and is never counted `settled`. Armed: `legacy-unapproved` raises its own alert
   (order, return, rows; "no approved terms or evidence", never "the customer is still owed"), deduplicated with a
   stable key per Shopify return through the existing durable alert path; dry raises nothing.
3. **Exact arithmetic.** Rational integer maths from the paid unit's decimal string; round half-up once per unit, ×
   quantity (€2.01 × 50% → 101 c). No float, no epsilon.
4. **compareAtPrice tri-state** in `VariantFact`: none | cents | unreadable. Unreadable fails closed with a typed
   reason only for a different-product valuation; refunds and same-product swaps never read it. Threaded through
   `PRODUCT_FIELDS`, `Product` type, `VARIANT_FACTS_QUERY`, both `toVariantFact` call sites, `offerFacts`; a direct
   fact (incl. a direct null) overrides the offer fact whole. A different-product replacement priced €0 refuses
   `replacement-no-price` (a €0 garment is a catalogue error, never free goods). Original price 0 with a positive
   compare-at is valued against the list.
5. **Payable display = the real charge.** `shownTotalEuros` shows −`stripeChargeCents` when net < 0, so a waived
   1–49 c shortfall shows the free path the server will take (`lib/agreement.ts:85-87,131-134`). Accounting net
   unchanged. No new copy.
6. **Tests** as Codex's matrix (D4: priceable and unpriceable baskets refuse alike with zero Shopify/fee reads;
   approved legacy still pays; precedence; mixed cancellation takes no claims; dry = armed classification; a held
   first row cannot eat an accepted row's cap. P-B: sale on either/both/neither side, min each way, equality,
   compare-at null/equal/lower/unreadable, zero prices, €2.01, fractional units, real reader projections, stale offer
   overridden by direct null, rendered parity, a sale changing between show and submit → `terms-changed` (free and
   paid), payout-required transition, tariff sign crossing, 49/50 c boundary, later return of a replacement).
   Revert-to-prove split: drop `min` → "today's sale is cheaper" fails; depth on selling price → "carried discount
   wins with original on sale" fails.
7. **Inventory at cutover:** accepted `legacy` submissions with no approval and an unsettled line = **0** (prod
   read-only, 15 Dec: 19 legacy submissions, every line settled). Record the effective `X-Shopify-API-Version` and
   requested/actual query cost of both readers in the credentialed smoke test.

**Open, for Santi (Codex round 1 found them; round 2 waits for his answers):**
- **Q1. What the customer's discount is measured against.** Shopify keeps no history of a variant's regular
  (compare-at) price, so today's regular price is the only source. A later change to the original's regular price
  makes the carried discount wrong either way. A: today's regular price, as an explicit business rule (today's
  code already does this with the selling price). B: capture each garment's regular price at purchase going forward
  (new orders only; old orders stay on A).
- **Q2. How a held legacy basket gets resolved.** After D4 nothing pays the 76 rows (56 refunds, 21 exchanges; ~51
  never shipped back), and no operator path exists either: `reconcile-legacy --approve-file` only reaches lines
  already marked settled, approvals carry money but never a replacement order, and there is no "mark settled"
  button any more. A: build an operator command that records Santi's terms for one pending basket (refund amount,
  or exchange to be fulfilled by the ledger) as an accepted legacy submission with approval rows. B: settle by hand
  and record the evidence with a reconciliation command for pending lines.
- **Named, not built (W3):** a later exchange of a replacement carries a discount computed from its funded value,
  which includes shipping paid (`db/replacementLines.ts:157-176`). The discount basis and the refundable value need
  to be separate facts. Pre-existing since PR #43; a follow-up.

## Rev 4.2 — Santi's answers to Q1 and Q2 (15 Dec 2026), written for build

Where rev 4.2 and the sections above differ, rev 4.2 wins. Written from the code at `967e12b` and from origin/main
`0e671df` (the Amphora P0, PR #62, merged and deployed 16 Dec; this branch rebases onto it before the build:
main's `legacyBasketFor` and this branch's `admissionBasketOf` are the same function and become ONE, named
`admissionBasketOf`; main's `uncachedLegacyDeps` is what every script below passes).

Rules 1, 2 and 4 (foundations.md) apply to every mechanism below; each is marked FOUNDATION with its reason.

### Q1 = A: the discount is measured against TODAY's full price

Santi, 15 Dec: depth is measured against today's full price of the original. No capture at purchase.

Source (Shopify, read-only, 15 Dec, #313055): `LineItem.originalUnitPriceSet` is the SELLING price at the sale
(Garnet €28 in Black Friday), never the full price then; `ProductVariant.price` and `compareAtPrice` are today's only;
the `events` log has no price-change event (product events are publish/status only, variant events `create` only).
Shameless sets compareAt = price outside sales (Garnet 55/55, hoodie 72/72). So no stored fact can say what the full
price was at purchase; today's full price is the explicit business rule, not a fallback. FOUNDATION: it is a stated
policy on a fact we do read (today's variant), not a guess standing in for a missing one.

Exact rule (different product only; a same-product swap stays "exactly the returned line total"; a refund reads no
price at all). All values are integers in cents except the paid unit, which is an exact rational:
- `list(v) = max(priceCents(v), compareAtCents(v))` when compare-at is `cents`; `= priceCents(v)` when it is `none`;
  a compare-at ≤ price is the same as none (max). `unreadable` compare-at on either variant → `compare-at-unreadable`
  (role original or replacement), a new `UnpriceableReason`.
- `P / Pd` = the paid unit in cents as an exact fraction, parsed from `productsorder.price`'s decimal string
  (`"26.6"` → 2660/1; `"10.005"` → 10005/1000 → cents 1000.5 = 2001/2). Not a finite non-negative decimal →
  `invalid-input`. Parsed once, in a new pure `paidUnitFraction(price)` in `lib/basket.ts`; `paidUnitOf` and
  `lineTotalCents` stay as they are for the returned value.
- `L = list(original)`, `R = list(replacement)`, `S = priceCents(replacement)`.
- Refusals in this order: `replacement-no-price` (S null or S = 0), `original-no-price` (price null),
  `no-depth` (L = 0 or P = 0).
- `P ≥ L·Pd` (depth ≥ 1) → `unit = S`.
- Otherwise `unit = min(S, roundHalfUp(R·P / (L·Pd)))`, with
  `roundHalfUp(n/d) = floor((2n + d) / (2d))`, computed in `BigInt`. No float, no epsilon, no `round2`.
- `cents = unit × quantity`. `round2` is deleted from `replacementPricing.ts` (no consumer left).
- Worked: #313055 Garnet L = max(5500, 5500) = 5500, P = 2660, Orange R = S = 5500 → unit = min(5500,
  round(5500·2660/5500)) = 2660 → **€26.60**. €2.01 at depth ½ → round(201·1/2) = round(100.5) = **101**.
- Named consequence, not built: if the original's full price changes after purchase, the carried discount follows
  today's full price (Case 3 above). Santi accepted this with Q1 = A.

Tests added to W2's matrix: the `"10.005"` paid unit; 100.5 rounds up, 100.4999… (P/Pd exact) rounds down;
`compare-at-unreadable` refuses a different-product line and NOT a refund or a same-product swap of the same
basket line set; depth exactly 1 (P = L) gives S. Revert-to-prove: replace the BigInt half-up with
`Math.round(x*100)/100` on floats → the `"10.005"` test fails.

### W4 = Q2 A: an operator command that approves the terms of one held legacy basket

After W1 nothing pays the 76 rows D4 holds (`held: legacy-unapproved`). Santi, 15 Dec: W4, an operator approval
command, on the existing pattern (dry by default, `--write`, `--by`, `--evidence`, audited, refuses unknown ids and
duplicates), reusing `recordApprovedLegacySubmission` and `scripts/resolve-hold.ts`'s conventions.

**Why not an existing approval (`settlement_approvals`, basis `unpaid`/`swap`).** That row means "money only, for a
line the reconciliation found already settled" and the ledger acts on it that way: `plan.ts:135-185` skips the
replacement order and the OPEN gate and pays at once; `approvalsAwaitingAdmission` (`ledger.ts:1186-1205`) admits it
on the next recovery run without waiting for the goods; `openDemandWhere` (`ledger.ts:510-522`) drops its exchange
demand; `amount_cents > 0` (`drizzle/0010`) forbids an even swap. A held legacy basket is the opposite: the goods
have mostly NOT come back (~51 of 76 never shipped), the exchange must be fulfilled, and payment must wait for the
warehouse like any accepted submission. Reusing basis rows would need a `basis <> 'terms'` filter in five readers.
So W4 records what admission used to record — an accepted `legacy` submission — with terms Santi stated instead of
terms computed, and its authority in its own table. FOUNDATION: the approval of terms is its own explicit fact with
its own invariants; no existing reader changes meaning.

**Data: migration `drizzle/0017_legacy_terms_approvals.sql`** (next free number on main; additive; applied by hand
BEFORE the deploy, idempotent):
```sql
CREATE TABLE IF NOT EXISTS "legacy_terms_approvals" (
  "submission_id" uuid NOT NULL REFERENCES "return_submissions" ("id"),
  "productsorder_id" integer NOT NULL,
  "returned_cents" integer NOT NULL CHECK ("returned_cents" >= 0),
  "pay_cents" integer NOT NULL CHECK ("pay_cents" >= 0 AND "pay_cents" <= "returned_cents"),
  "stripe_funded_cents" integer NOT NULL DEFAULT 0 CHECK ("stripe_funded_cents" >= 0),
  "stripe_sessions" text[] NOT NULL DEFAULT '{}',
  "approved_by" text NOT NULL CHECK (length(trim("approved_by")) > 0),
  "evidence" text NOT NULL CHECK (length(trim("evidence")) > 0),
  "approved_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("submission_id", "productsorder_id")
);
CREATE INDEX IF NOT EXISTS "legacy_terms_approvals_line_idx" ON "legacy_terms_approvals" ("productsorder_id");
```
Drizzle `legacyTermsApprovals` in `db/schema.ts`.

**Command `scripts/approve-legacy-terms.ts`** (header in resolve-hold's style; capability
`systemTarget("approve-legacy-terms")`; `--by` defaults to `userInfo().username`):
```
npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/approve-legacy-terms.ts \
  --order <orders.id> --return <Shopify return id> \
  --pay <productsorder id>=<cents> [--pay …]            (one per row of the basket, every row) \
  [--funded <productsorder id>=<cents> … --stripe-session <cs_…> …]   (exchange rows only) \
  --evidence "<why these terms>" [--by <name>] [--write]
```
- `--pay` is what the customer receives for that row, in the basket's own tender, final: no fee is deducted and no
  ×1.15 is applied by code (as `approvedTerms`). Integer, 0 ≤ pay ≤ the row's returned cents
  (`lineTotalCents(price, quantity)`). A refund row with pay 0 is allowed (Santi's call, e.g. goods not resaleable);
  the goods are still processed.
- An exchange row (`action = 'CAMBIO'`) is fulfilled by the ledger with the row's stored `new_variant_id` and
  quantity; its `replacement_cents = returned − pay` (pay > 0 = a cheaper swap's difference). The action and the
  variant are never changed by W4.
- Dry run (default) prints, and writes nothing: order number, return, tender, each row (id, action, variant →
  replacement variant with its fact `status`, quantity, returned cents, stated pay, resulting replacement cents),
  the totals the submission would carry, the funding verdict per exchange row, and — as a REFERENCE only, never
  used — today's `legacyValuedTerms` for the basket or the hold it gives. Exit code 0 only if `--write` would
  succeed.

**Refusals** (each prints `NOT written: <reason>`, exit 1; the whole basket or nothing):
1. Arguments: missing `--order`/`--return`/`--evidence`, a non-integer id or cents, the same row twice in `--pay`
   or `--funded` → `duplicate-line:<id>`, `--funded` on a non-exchange row, `--stripe-session` without `--funded`.
2. Population = exactly what D4 holds: `admissionBasketOf(order, firstPayRow)` must answer `ok` (its holds verbatim:
   `no-such-line`, `not-confirmed`, `already-refunded`, `reconciliation-*`, `not-in-basket`, `no-order`), the basket's
   `return_id` must equal `--return`, and the set of `--pay` ids must EQUAL the basket's ids (`basket-mismatch:
   missing <ids> extra <ids>`). An id of another order is `no-such-line`.
3. Structure: `legacyEligibility(basket)` (one return, complete lines, one tender, the return is the order's, every
   return line present) — its holds verbatim. Nothing is valued.
4. Amounts: `invalid-input:<id>` (price or quantity unparseable), `pay-exceeds-returned:<id>`.
5. Exchange replacement: `readVariantFacts([new_variant_id…])` must give `found` for each
   (`replacement-absent:<id>`, `invalid-input:<id>`, unreadable → `shopify-unreadable:variant-facts`). Status is
   printed, not required: Santi approves explicitly and the stock gate still applies at admission.
6. Funding per exchange row, reusing `legacyFundingOf` (`lib/settlement/legacyFunding.ts`) over a complete Stripe
   checkout-session listing (the `reconcile-legacy.ts:386-401` reader, extracted to `lib/settlement/
   stripeSessions.ts` and shared by both scripts) and `effectDecisions()`:
   - `ok` (no paid legacy session for the order) → `stripe_funded_cents = 0`; `--funded` for that row is refused
     (`funding-not-paid:<id>`).
   - refused because paid sessions for THIS order exist (`forOrder` non-empty, no unattributed) → every exchange row
     needs `--funded`, and `--stripe-session` must name exactly that set of sessions (`funding-sessions-mismatch`);
     Σ funded ≤ Σ those sessions' `amount_total` (`funding-exceeds-paid`). The sessions are stored on each row.
     `legacyFundingOf` gains a typed result for this (`{ ok: false, kind: "paid-for-order", sessions: string[] }`,
     with `amount_total` read in the same listing) instead of only a reason string.
   - any other refusal (listing unreadable, unattributed paid sessions) → `funding-unresolved: <reason>`; resolved
     first with `scripts/decide-effect.ts`, as today.
7. Already approved: if `legacy_terms_approvals` rows exist for any of these ids under a STANDING submission
   (accepted), the identical approval (same pay, funded, sessions, by) resumes and prints that submission
   (`resumeApproval`'s rule); anything else → `approval-differs:<id>` / `already-in-submission:<id>`.

**Write** (`--write`), in `lib/settlement/legacy.ts`:
- `recordApprovedLegacySubmission`'s writer is split into one shared core, used by both:
  `recordLegacyAcceptance(cap, order, ids, terms: ApprovedLegacyTerms, guard, auditCte)` = `SELECT … FOR UPDATE` on
  the rows, then ONE statement: `legacySubmissionCtes(order, terms, "accepted", guard, submissionId)` + the caller's
  audit CTE + `SELECT count(ins), count(audit)`; then `submissionOfRow(ids[0]) === submissionId` or
  `legacy-not-recorded`. `recordApprovedLegacySubmission` keeps its preconditions and its `settlement_approvals`
  CTE unchanged; it only calls the core.
- New `recordApprovedLegacyTerms(cap, input)`: preconditions 2–7 above, then terms from a new
  `statedTerms(basket, pay, funded)` in `legacyTerms.ts` = `explicitTerms` with `valueOf = (r, returned) =>
  ({ replacement: returned − pay, pay })` and per-row `stripe_funded_cents` from funding (explicitTerms gains the
  funded value in `valueOf`'s result; `approvedTerms` and `recordedTerms` return 0 as today). Agreement: fee 0,
  `stripeChargeCents` 0 (the funding was a past charge, not this submission's), net = Σ pay, owed = net (no ×1.15),
  residual 0. It returns `ApprovedLegacyTerms` (rev 4.1 #1's write-only type), so the type system keeps
  `legacyValuedTerms` out of every writer.
- Guard, re-checked under the lock: `noAcceptedSubmission(ids) AND noStandingReconciliation(ids)` AND every row still
  equals the snapshot the command valued — `confirmed`, `refunded IS NOT TRUE`, `return_id`, `return_line_item_id`,
  `action`, `new_variant_id`, `quantity`, `price`, `credit` — compared column by column against a `jsonb` of the
  snapshot (`rowsUnchanged(snapshot)`, a new SQL helper). A change between read and write → 0 inserted →
  `legacy-not-recorded: rows changed, re-run the dry run`.
- Audit CTE: one `legacy_terms_approvals` row per line (returned, pay, funded, sessions, by, evidence), in the same
  statement as the submission. No `settlement_approvals` row is written.
- Output: the submission id, and "the ledger settles it on receipt via auto-approve, or when an operator settles
  it (dashboard settle), like any accepted submission" (S3 = A, 17 Dec).

**What the ledger then does — unchanged code:** `submissionForRow` finds the accepted submission
(`submissionOfRow`), so W1's `legacy-unapproved` no longer applies; auto-approve admits it on receipt through
`planAdmission`'s normal path (OPEN gate, goods, `process_refund` / card / one `exchange_order` with the stock gate);
its exchange rows are open demand (`openExchangeDemand`); an operator may also settle it from the dashboard (S3 = A).
A customer's cancellation answers "needs support" and the operator cancels (S2 = A, 17 Dec). No reader of
`settlement_approvals` changes.

**Two readers learn the new table:**
- `lib/server/confirmedAmounts.ts`: `approved` = EXISTS in `settlement_approvals` OR in `legacy_terms_approvals` for
  that submission and line → the row shows "settled by operator", never the stated amount as a customer quote
  (rev 3.1 #2).
- `lib/operator/strayEligibility.ts:115` "settlement-touched" also counts `legacy_terms_approvals` rows.

**The D4 alert** (rev 4.1 #2) prints the dry-run line to start from, with the order, return and row ids filled in:
`… scripts/approve-legacy-terms.ts --order <id> --return <id> --pay <row>=<cents> … --evidence "…"`.

**Tests** (DB tests on the existing test harness, the Stripe listing and Shopify reads faked):
- Refusals 1–7, each by its typed reason, each with zero rows written (submission, lines and audit counted before
  and after).
- A refund basket (refund tender) and a credit basket: the submission carries exactly the stated pay per line, fee 0,
  owed = Σ pay, residual 0; credit gets no ×1.15.
- An exchange basket: `replacement_cents = returned − pay`, `new_variant_id` unchanged; planAdmission (after
  receipt) plans ONE `exchange_order` with the stored variant and the line's `stripeFundedCents`, and goods with the
  OPEN gate — not the approval branch.
- Even swap (pay 0) is accepted; a refund with pay 0 plans goods and no money op.
- Funding: no paid session → 0; paid sessions for the order → `--funded` required, Σ ≤ paid, sessions exact;
  unattributed → refused.
- Race: the row's `new_variant_id` (or `refunded`) changes between the snapshot and the write → nothing written.
- Resume: the identical command twice → one submission, one set of audit rows; a different pay the second time →
  `approval-differs`.
- After `--write`: `submissionForRow` returns the submission (W1 no longer holds it); the confirmed row shows
  "operator-settled"; `approvalsAwaitingAdmission` does NOT list it; `openExchangeDemand` DOES.
- `recordApprovedLegacySubmission`'s existing tests stay green unchanged (the shared core is a refactor for it).
- Revert-to-prove: write a `settlement_approvals` row instead of the audit table → the "admitted only on receipt"
  and "open demand" tests fail; drop `rowsUnchanged` from the guard → the race test fails.

### Phases and success criteria (one PR, three commits, in this order)

1. **W1 (D4 = A)** as rev 4 + rev 4.1 #1–#2. Done when: all three callers return `legacy-unapproved` with zero
   writes and zero Shopify/fee reads; approved and reconciled rows behave as before; dry and armed classify alike;
   the forecast (main's `prepareAdmission`) reports `legacy-unapproved`; revert-to-prove passes.
2. **W2 (P-B = A) with Q1 = A** as rev 4 + rev 4.1 #3–#6 + Q1 above. Done when: the pricing matrix and the rendered
   parity tests pass, #313055 = 2660, both revert-to-prove checks fail as stated.
3. **W4** as above, with migration 0017. Done when: every W4 test passes, `recordApprovedLegacySubmission`'s tests
   are unchanged and green, both revert-to-prove checks fail as stated.

For every phase: the single-fork suite (`npx vitest run --pool=forks --poolOptions.forks.singleFork=true`) green,
`tsc --noEmit` and `next build` pass, then ONE Codex code review of the whole branch against this plan.

### Rollout additions

- Migration 0017 applied by hand to prod BEFORE the deploy (it is additive; the code reads the table).
- After the deploy: the census (`scripts/compare-legacy-terms.ts`) lists the 72 held baskets with the reference
  terms; Santi states the terms per basket; each is run dry, read, then `--write`, one basket at a time. The ledger
  settles each on receipt. Baskets Santi does not approve stay held and alerting.

### Closed by rev 4.2
Q1 (= A, today's full price) and Q2 (= W4) are decided and specified. Nothing in W1, W2 or W4 is left to the
implementer. Still named, not built: Case 3 (a full-price change after purchase), W3 (discount basis of a
replacement's later return), D3 expiry at cutover, P-A, the credentialed Shopify smoke test.

## Rev 4.3 — Codex plan round 2, FINAL (`codex_pricing_r2.md`): NOT READY; amendments taken, three A/B for Santi

Codex agrees FOUNDATION: Q1's rule (today's full price, capped depth, BigInt half-up), W1's D4 refusal, W4's
separate authority table (reusing `settlement_approvals` would bypass OPEN, skip the exchange order and admit on
recovery: `plan.ts:138,172-230`, `ledger.ts:518-519,1190-1208`), the shared acceptance writer, the command
conventions, reference-only valuation, the typed funding classification. The cap (2 rounds) is reached; the
implementation details below are taken, and what changes money policy is listed as A/B for Santi. Where rev 4.3 and
the sections above differ, rev 4.3 wins.

**Taken (implementation detail):**
1. **One exact money parser.** `paidUnitFraction` is the only parser for stored paid units; `lineTotalCents`
   (returned value) is rebuilt on it: `returned = halfUp(P·q, Pd)`, so `"1.005"` → 101 (today's float gives 100).
   Shopify money fields go through the same parser in `toVariantFact`: `compareAtPrice` JSON `null` → `none`, a
   valid non-negative decimal → `cents`, field omitted / malformed / negative / more than 2 decimals → `unreadable`;
   the same for `price` (unreadable → `original-no-price` / `replacement-no-price`). Frozen records are never
   recomputed. Full refusal order for a different-product line: `replacement-no-price` → `compare-at-unreadable`
   (replacement) → `original-no-price` → `compare-at-unreadable` (original) → `no-depth`. Results above
   2^31−1 cents → `invalid-input` before persistence. BigInt via the `BigInt()` constructor (no `123n` literals:
   `tsconfig.json` targets ES2017). The arithmetic revert-to-prove uses €2.01 at depth ½ (→101) and returned
   `"1.005"` (→101); `"10.005"` stays as a fractional-input test.
2. **Approval identity complete.** `legacy_terms_approvals` gains `return_id text NOT NULL` (the Shopify return the
   decision was for, frozen; `productsorder.return_id` is mutable) and a composite FK
   `(submission_id, productsorder_id) REFERENCES submission_lines (submission_id, productsorder_id)`. Arguments:
   duplicate session ids, a `--funded` id not in the basket, a missing `--funded` for a required row, out-of-range
   integers → refused by name. Ids compared in canonical form (variant GIDs via `variantGid`).
3. **Resume before eligibility.** Order: arguments → order ownership of every id → standing W4 approvals of these
   ids (accepted submission) → if any: exactly one submission, exact membership, every decision field equal
   (pay, funded allocations, sessions, by, evidence, return) → print it and exit 0; partial or different → refused
   (`approval-partly-recorded:<id>`, `approval-differs:<id>`). Only with no standing approval does refusal 2
   (population) run. A cancelled W4 submission's approval is history: it neither resumes nor blocks.
4. **The reviewed basket is what is written.**
   - The dry run prints a `--terms <digest>`: sha256 over the canonical JSON of the snapshot (every row of the
     basket with `id, order_id, lineItemId, return_id, return_line_item_id, action, variant_id, new_variant_id,
     quantity, price, credit, confirmed, refunded`; the order's `returnMethod`) plus the stated pay, funding and
     sessions. `--write` requires `--terms` and refuses `terms-changed: re-run the dry run` if the digest it
     recomputes differs. Santi approves the dry run he read, and only that.
   - The write is the existing transaction pattern (`writeDb(cap).transact`): `pg_advisory_xact_lock` on the order
     id, `SELECT … FOR UPDATE` on ALL of the order's rows in id order, then the guarded statement, whose guard
     re-establishes in SQL with null-safe `IS NOT DISTINCT FROM`: every snapshot column of every basket row, that
     the order has NO other row that would join the basket (same return, confirmed, unrefunded, with action and
     return line, in no accepted submission and no standing reconciliation), `noAcceptedSubmission`,
     `noStandingReconciliation`. Exact counts are checked after (lines = basket size, audit = basket size).
5. **Stripe funding is one shared session budget.** New table `legacy_terms_funding` (`submission_id`,
   `productsorder_id`, `stripe_session_id`, `session_amount_cents > 0`, `funded_cents > 0`, `by`, `evidence`,
   FK to the approval row; unique (`submission_id`,`productsorder_id`,`stripe_session_id`)). A session's budget is
   `amount_total − Σ replacement_funding_decisions.funded_cents − Σ legacy_terms_funding.funded_cents` (rows of
   cancelled W4 submissions included: the money was allocated). Both writers — W4 and `fundReplacementLine`
   (`lib/settlement/replacementFunding.ts`, whose budget CTE gains the second sum) — take
   `pg_advisory_xact_lock(hashtext('stripe-session:' || id))` per session in sorted order and re-check the budget
   in the write. W4 refuses a session bound by `effectDecisions()` to a different productsorder line
   (`funding-bound-elsewhere:<session>`) or excluded; `legacyFundingOf` returns the binding instead of folding it
   to its order. Currency must be EUR (`funding-currency`). An operator states 0 by giving no `--funded` only when
   the classification is "no paid session". A row's `stripe_funded_cents` = Σ its allocations. Tests:
   sequential and concurrent overspend across two W4 baskets and across W4 + `fundReplacementLine`.
6. **Exchange readiness at approval.** W4 reads the return once (`readReturnFacts`) and refuses, per row:
   `native-exchange` (return has exchange line items), `return-quantity:<id>`, `return-line-processed:<id>`
   (any processed quantity: W4 creates a new obligation only on an unprocessed line), duplicate return-line
   identities. A CAMBIO whose replacement variant is `absent` stays refused (rev 4.2 #5).
7. **Customer display has two states.** `ConfirmedAmount` gains `operator-approved` (W4 approval, submission not
   settled): it reuses the existing "amount on record unavailable" copy (no new text). `operator-settled` is
   shown for a W4 line only once its submission line is settled. `lib/valuationDisplay.ts` maps both.
8. **The rebase contract** (onto `0e671df`): one `admissionBasketOf` (main's `legacyBasketFor` deleted, callers
   moved). Main's prospective legacy valuation in `prepareAdmission` (`admission.ts:190-197,284-317`) is replaced
   by W1's DB-only classification: a D4 refusal returns no evidence reads, no gaps, no simulated or accepted
   demand. Evidence observation stays for persisted submissions. `uncachedLegacyDeps = { feeTable: readFeeTable,
   variantFacts: readVariantFacts }`; the catalogue stays only in the census's `CensusDeps`.
   `autoApprovePreview`, the protected-submissions read and `reconcile-legacy.ts` are updated to the signatures.
   `legacy-unapproved` rows are classified BEFORE the cap is applied in armed, unarmed and preview paths
   (`autoApprovePreview.ts:545-566` slices first today). "Zero Shopify reads and zero writes" is scoped to the D4
   lookup itself; armed mode still enqueues its durable alert.
9. **Migration `drizzle/0016b_legacy_terms_approvals.sql`** (not 0017: F4 reserves 0017-0027 and
   `tests/strayCancelMigration.test.ts` asserts the main sequence). It creates `legacy_terms_approvals` and
   `legacy_terms_funding`. Registered in `tests/support/settlementDb.ts`; the compatibility test applies it twice
   after 0016a and before the F4 fixtures and checks approval and funding rows survive.
10. **W4 completion criteria, added:** resume before eligibility and after settlement; concurrent identical,
    conflicting and overlapping approvals; a sibling row joining the basket between dry run and write; a changed
    digest; funding budget exhaustion across commands; `approvalsAwaitingAdmission` never lists W4; mixed
    refund+exchange and credit baskets through admission, exchange_order done and `replacement_lines`; a later
    return of a W4 replacement (per the Santi decision below); pending vs settled display; the migration
    compatibility test; the rebased forecast. The `settlement_approvals` substitution mutation uses a positive-pay
    exchange, so it reaches the behaviour (an even swap would fail 0010's `amount_cents > 0` first).
11. **Census is a dated baseline.** 76 rows / 72 baskets / 65 orders is the 15 Dec count; the rev 4.1 split
    "56 refunds, 21 exchanges" sums to 77 and is re-counted by the census at cutover. Baskets whose parcel never
    arrives never reach the cron's D4 alert, so the census (not the alert) is the operational list.

**Wording corrected:** a `settlement_approvals` row can also plan `process_goods` on an OPEN, unprocessed line
(`plan.ts:183-221`), and its admission is attempted, not guaranteed.

**Decided — Santi, 17 Dec 2026 (in chat): S1 = A, S2 = A, S3 = A.** W4 is built with these. Where they and the
W4 section above differ, these win.
- **S1 = A. A replacement's refundable value is recorded, not recomputed.** Problem (Codex): a later return of a
  replacement refunds `returned + funded` of the original line (`db/replacementLines.ts:144-161`) and never subtracts
  what the customer was already paid back, so a W4 exchange with pay > 0 (€55 back as €10 difference + a €45
  garment) would let a later return refund €55 again: €65 out for €55 in.
  Rule: the refundable value of a W4 replacement is `returned − pay + funded`, and later returns use it.
  Build (the one place each fact is stated):
  - `submission_lines` gains `carried_cents` (NOT NULL, `0 ≤ carried ≤ returned`, no default): the part of this
    line's returned value its replacement carries. Every writer states it: explicit terms (W4's `statedTerms`,
    `approvedTerms`, `recordedTerms`) write `returned − pay`, because there each line's pay is that line's OWN
    (`recordedTerms` pays 0, so `returned`); a portal agreement writes `returned`, because its pay is the basket's
    owed money shared by returned weight (`lib/agreement.ts` `allocateCents`) and is not the line's own
    difference — `returned − pay` would be wrong there (a refund line + an even swap would leave the swap's
    replacement only part of its value). Migration 0016b backfills existing rows with `returned_cents`, which is
    exactly what the reader computes today, so no persisted value changes.
  - `fundingFrom` (`db/replacementLines.ts`) values a replacement line as `sl.carried_cents +
    rl.stripe_funded_cents`, read from explicit data, never by provenance. For W4 that is `returned − pay + funded`.
  - Named, not built: a PORTAL cheaper different-product exchange has the same over-refund on a later return
    (returned carried, though the difference was owed back in the shared pay). Fixing it changes portal money and is
    the W3 follow-up's question (discount basis vs refundable value), not this build.
- **S2 = A. A customer cancelling a W4-approved basket answers "needs support".** `claimOrderForCancellation`
  (`lib/submissionCancellation.ts`) reads, per member submission, whether `legacy_terms_approvals` rows name it
  (explicit data); if any does, it refuses `needs-support` ("submission <id> carries operator-approved terms: an
  operator cancels it") BEFORE any claim or external call, so the legacy order-payment fallback is never reached for
  it. Existing copy; no new text. The operator cancels.
- **S3 = A. The manual settle stays the operator's authority for every submission, W4 included.** No receipt check is
  added. Wording corrected everywhere in this plan and in the command's output: a W4 submission "settles on receipt
  via auto-approve, or when an operator settles it (dashboard settle)".

## Rev 4.4 — build notes for the rebase, W1 and W2 (17 Dec 2026)

These record what building revealed. They do not change the design; where a choice was needed it follows the
sections above.

**Rebase onto `0e671df`.** One `admissionBasketOf` (main's `legacyBasketFor` renamed at its one caller,
`prepareAdmission`). `LegacyDeps` = `{ feeTable, variantFacts }` everywhere (main's `catalogue` is gone; the census's
`CensusDeps` keeps it). Main's evidence observation of the legacy return read was threaded through
`legacyEligibility` for the rebase commit only; W1 removes it again because the D4 refusal reads nothing. At the
rebase commit 9 of main's tests (prospective legacy planning, fixtures with variant `v` / product `p`) are red: the
merged valuation holds those fixtures `unpriceable`. W1 replaces that path.

**W1.**
1. `submissionForRow` = ownership → `submissionOfRow` → `legacyRefusalOf(order, row)` (new, `lib/settlement/
   legacy.ts`): `admissionBasketOf`'s holds verbatim, else `legacy-unapproved` with the basket's ids. The same function
   answers admission's preview (`prepareProspective`), so the cron, settleRow, cancellation and the forecast cannot
   drift. Deleted: `insertAccepted`, `appDeps`, `recordLegacySubmissionFor`, and `noStandingReconciliation` (no
   consumer left; W4's guard brings its own).
2. The write contract is a tagged union on explicit data: `LegacyTerms = ApprovedLegacyTerms | RecordedLegacyTerms |
   ValuedLegacyTerms` with `basis: "approved" | "recorded" | "valued"`. `legacySubmissionCtes` has two overloads:
   `(…, ApprovedLegacyTerms, "accepted", …)` and `(…, RecordedLegacyTerms, "reconciled", …)`; a `@ts-expect-error`
   test pins that valued terms type-check against neither.
3. `prepareAdmission(source, requested, options)` loses its `deps` parameter (no consumer once the prospective path
   reads nothing), and so do `previewAutoApprove`, `readProtectedEvidence` and `scripts/reconcile-amphora-listing.ts`.
   The simulation inputs that only fed a prospective PLAN are removed: `PrepareOptions.simulatedDemand`, the preview's
   `Scenario`, and `acceptCoverage`'s second parameter. The report fields `stockSimulated`, `acceptedDemand` and
   `simulatedEarlier` stay in the report's shape and are `false` / empty for a D4 refusal, as rev 4.3 #8 says.
4. Classification before the cap covers EVERY `submissionForRow` hold, not only `legacy-unapproved`: the lookup runs
   for every gate-eligible line before `admitUnderCap`, in both cron modes, so no held line takes a place. Non-D4
   holds keep today's `alertNotSettled` (armed only). In the preview's forecast, rows no accepted submission owns are
   asked first and listed in `admissions` with `countsLines: 0`; only owned rows are sliced by the cap.
5. The D4 alert's dedupe key is `legacy-unapproved:<Shopify return gid>`; one alert per return, naming order, return
   and rows. W4 (built after S1–S3 were decided, 17 Dec) adds the dry-run command line to it.

**W2.**
1. The one parser lives in a new pure module, `lib/exactMoney.ts` (`decimalCents`, `roundHalfUp`, `toCents`,
   `shopifyMoneyCents`, `MAX_CENTS`), not in `lib/basket.ts`: `lib/variantFacts.ts` needs it for Shopify's money
   fields and `lib/basket.ts` already imports `lib/variantFacts.ts`, so placing it in basket would make an import
   cycle. `paidUnitFraction` stays in `lib/basket.ts` as rev 4.2 says and is a thin wrapper over `decimalCents`.
   `paidUnitOf` is deleted (rev 4.3 #1 rebuilds `lineTotalCents` on `paidUnitFraction`; no consumer was left).
2. `VariantFact` (found) carries `compareAt: { kind: "none" } | { kind: "cents"; cents } | { kind: "unreadable" }`
   (rev 4.3's tri-state, in place of rev 4's `compareAtCents: number | null`), built by `toCompareAt` inside the one
   mapper. `ProductVariant` (types/index.ts) gains `compareAtPrice: string | null`, so `offerFacts` reads it from
   `PRODUCT_FIELDS`. A field omitted from a response (`undefined`) is `unreadable`, as rev 4.3 #1 says; test
   fixtures that build offer or reader nodes therefore state `compareAtPrice` explicitly (`null` or a price).
3. `shownTotalEuros` (rev 4.1 #5): net > 0 → what comes back, as before; otherwise `−stripeChargeCents / 100`, and
   exactly 0 when nothing is charged (a waived 1–49 c shortfall or an even swap), never `-0`.
4. A sale that turns a paid basket into money owed back answers `payout-required` before `terms-changed` (the
   server's existing order: the customer has to pick a payout first). Tested as its own case; nothing is charged or
   saved either way.
5. Revert-to-prove, run 17 Dec: drop `min` → "today's sale is cheaper" (and the quantity-2 sale case) fail; depth
   against the selling price → "carried discount wins with original on sale" (and "both on sale") fail; the old
   float `round2(list × depth)` → €2.01 at depth ½, `"10.005"` and the 100.5 / 100.4999 cases fail; float
   `lineTotalCents` → returned `"1.005"` fails.

## Rev 4.5 — Codex code review fixes (17 Dec 2026, `codex_pricing_code.md`: NOT READY, 2 × P1, 3 × P2, 1 existing money defect)

Codex judged the W1/W2 mechanisms FOUNDATION except the five findings below, and found one money defect that predates
this diff but that W2's sale repricing can now reach. Each fix is a root fix; none adds a flag, a special case or a
per-caller check. Where rev 4.5 and the sections above differ, rev 4.5 wins.

**F1 (P1) — classification before the cap, one path for the cron and the preview.**
`app/api/cron/auto-approve/route.ts:195-198` checks `capReached` at the top of the order loop, so with cap 1 an order
after the one that fills the cap is never classified: a legacy-unapproved basket there gets no durable alert that run
(armed), and no `WOULD hold` line (unarmed), though the preview reports its hold. Rev 4.3 #8 and rev 4.4 W1 #4 say
classification happens before the cap.
- One classifier, `classifyRows(orderId, rowIds)` (new, `lib/settlement/legacy.ts`, beside `submissionForRow`): each
  gate-eligible row is `owned` (its accepted submission's id) or `held` (the reason), by `submissionForRow` and
  nothing else. The cron and `previewAutoApprove` both call it; the preview's own `submissionOfRow` loop is deleted.
  A row two accepted submissions claim still throws (an order error), in both.
- The armed and unarmed run become two passes over the same order list. Pass 1 (classification, every order, neither
  capped nor budgeted, as the preview already is): the gate, then `classifyRows`; every hold is recorded, and the
  armed run queues its durable alert (`legacy-unapproved:<return>`) or `alertNotSettled`, the unarmed run logs
  `WOULD hold`. Pass 2 (settlement): only `owned` rows, in the same order, under the cap and the budget, with the
  existing `admitUnderCap` / `countsAgainstCap` rules. The unarmed run still queues nothing (rev 4.3 #8: "armed mode
  still enqueues its durable alert"; the manual and unarmed dry runs raise nothing).
- A throw while classifying an order is held `threw` with the "NO MONEY MOVED" alert, as today; a throw while
  settling keeps the "AUTO-APPROVE FAILED" alert.
- Test: cap 1, order 1 settles, order 2 legacy-unapproved → armed queues order 2's alert in that run and settles only
  order 1; unarmed logs `WOULD hold` for order 2; the preview, the armed and the unarmed run make the same lookups.
  Revert-to-prove: the cap check back at the top of the loop fails it.

**F2 (P1) — overflow is refused at the totals, in the exact-money layer.**
Line amounts were range-checked (`toCents`), sums and the credit total were not: two valid €12m lines sum to 2.4bn
cents, a €19m credit is 2.2bn — both reach the `integer` columns (`lib/server/submissionScope.ts:68-75`). Rev 4.3 #1
says results above 2^31−1 cents are `invalid-input` before persistence.
- `lib/exactMoney.ts` gains checked arithmetic, exact in BigInt, that answers null when a result leaves
  `[0, MAX_CENTS]`: `sumCents(values)`, `percentCents(cents, percent)` (half-up), and `allocateCents` (F6). Nothing
  above the exact-money layer adds, scales or splits cents itself.
- `valueSelection` (lib/basket.ts) sums returned and replacement cents with `sumCents`; a total that does not fit is
  `incomplete`, every line failing `{ reason: "invalid-input", role: "basket" }` (new role: the basket's total, not a
  fact of one line). Submit answers `unpriceable` (the existing customer refusal for an `invalid-input` line); legacy
  valuation holds `unpriceable:invalid-input`.
- `buildAgreement` (lib/agreement.ts) computes the charged fee, net, Stripe charge, owed (credit through
  `percentCents`) and the two allocations through the same layer, and returns
  `{ ok: true, agreement } | { ok: false, reason: "invalid-input" }` when any of them does not fit (the fee is not
  part of the basket, so the agreement is the first place the charge and the credit total exist).
  `selectionTerms` passes the refusal on as `{ kind: "invalid-input" }`; the portal shows no terms for it (as for an
  incomplete basket), the server refuses the submit `invalid-input` before anything is saved or charged, and legacy
  valuation holds `unpriceable:invalid-input`.
- Tests: two lines at €12m each → `invalid-input`, no row inserted; one €19m refund in credit → `invalid-input`;
  revert-to-prove: plain `reduce` sums / float credit let them through.

**F3 (P2) — one offer authority per variant.**
`wizardContext.tsx:107-112` projects `[...allProducts, ...newp]` through `offerFacts`, so a page-loaded `newp`
product overwrote the catalogue's product for the same variants in array order, while the picker
(`lib/exchangeSelection.ts resolveIntent`) shows the catalogue's product first. A sale changing between the two reads
gave an unsaved size a preview from a product the picker was not showing.
- One function, `offerProducts(catalogue, loaded)` (lib/exchangeSelection.ts): the product each product id resolves
  to — the catalogue's, else the page-loaded original's. `resolveIntent` looks products up through it, and the wizard
  projects exactly its result. Each variant then has one offer source, the product the picker shows; direct reads stay
  the authority on top (R3).
- Test: the catalogue and `newp` disagree on the same variant's sale; the preview prices from the catalogue's product.
  Revert-to-prove: the old concatenation fails it.

**F4 (P2) — rendered parity for a sale on a different product, through the real offer projection.**
A test renders the picker preview, the saved card and the summary for an exchange into a different product on sale,
with the catalogue read by `getProducts()` over the GraphQL-aware fake (it answers only the selected fields). It fails
if `compareAtPrice` is removed from `PRODUCT_FIELDS` (the compare-at becomes unreadable and every surface refuses).

**F5 (P2) — the later-return test exercises the real funding lookup.**
`tests/submitValuation.test.ts` records the exchange's `replacement_lines` from the persisted submission line, then
values the replacement order through `planReplacementOrder` → `replacementFundingOf` → `unitPriceOf`, and the later
return through `valueBasket` over the real facts reader. Revert-to-prove: dropping `stripe_funded_cents` from
`fundingFrom` fails it.

**F6 (existing money defect) — an exact allocation that gives out every cent.**
`splitProportionally` (lib/agreement.ts:66) floors each share and keeps the rest as the submission's residual. When
two positive lines share a 1-cent payout, each gets 0, the whole cent is residual, and admission holds
`residual-without-paying-line` (lib/settlement/plan.ts:378-380): a paid customer stuck by a cent. W2's sale repricing
makes small nets reachable. Its multiplication `total × weight` is also a float past 2^53.
- `allocateCents(total, lines)` (lib/exactMoney.ts): exact largest remainder (Hamilton) in BigInt over the lines'
  weights, each line keyed by its stable `productsorder.id`. Every line gets the floor of its exact quota; the cents
  left over (fewer than the number of lines) go one each to the lines with the largest remainders, ties by ascending
  line id. Never by array position. Σ shares = total whenever Σ weights > 0. With Σ weights = 0 nothing is a line's
  share (a Stripe charge on a basket with no replacement funds no replacement), as today.
- `buildAgreement` uses it for `payCents` and `stripeFundedCents`. `residualCents` is therefore 0 for every agreement
  built from now on (owed > 0 implies Σ returned > 0). The column, `plan.ts`'s residual operation and its hold stay:
  they settle submissions already persisted with a residual, whose stored amounts are never recomputed (frozen).
- Persisted amounts: none change. The allocation runs only when an agreement is built (portal and submit, before
  saving); settlement reads the stored `pay_cents`, `stripe_funded_cents` and `residual_cents`. Legacy valued terms are
  never written (W1). A persisted submission with residual > 0 and no paying line (if any exists) stays held as before;
  it is not repaired here (prod not read).
- The one rule chosen, and not a policy on amounts: the remainder order (largest remainder, then line id). Each line's
  share stays within one cent of its exact quota, as before.
- Tests: two lines 1 cent → one line gets it (the lower id on a tie), residual 0; allocation independent of array
  order; Σ shares = total on random cases; a 2^31-scale total exact. Revert-to-prove: the floor split fails them.

**Completion:** `npx tsc --noEmit` 0, `npx next build` passes, the full suite (single fork) green, each fix's
revert-to-prove recorded in the report.

**Rev 4.5 build notes (17 Dec 2026).**
- F1: `classifyRows` lives in its own module, `lib/settlement/classify.ts` (not `legacy.ts`), so it calls
  `submissionForRow` across a module boundary. `previewAutoApprove` takes `orderTarget` from its caller: F1 spec §11
  lets only cron routes and scripts mint `systemTarget` (`tests/actionBoundary.test.ts`), so the cron route and
  `scripts/reconcile-amphora-listing.ts` mint it. The route's summary field `scanned` now counts every classified
  order (pass 1); the budget log names how many orders pass 2 reached.
- F2: `selectionTerms` returns `SelectionTerms | { refused: "invalid-input" }` and gains `owedByTender`, which the
  payout step shows (it no longer calls `creditTotal` itself). A basket-total overflow reaches the customer as
  `unpriceable` (the incomplete-basket refusal, alert role `basket`); an agreement overflow as `invalid-input`.
- F3: the page reads each product once (`app/[id]/page.tsx`), so two lines of one garment share one `newp`.
- Results: tsc 0, `next build` passes, full suite 188 files / 2345 passed / 1 skipped (single fork).

## Rev 4.7 — W4 Codex code review (17 Dec 2026, `w4_codex_out.md`: NOT READY, 4 × P1, 1 × P1 test gap, 4 × P2)

Codex judged the design sound (migration, S1 carried value, stated terms, digest, ledger integration, S2, S3, alert:
FOUNDATION) and found implementation mistakes. All fixed on `fix/original-variant-facts`, each with a test that
fails when its guard is reverted:

- **P1-1 allocation.** Greedy-by-id could refuse a feasible split. `allocateFunding` now draws each row's
  exclusive (bound) capacity first, then checks the remaining demand against the shared capacity: feasible iff it
  fits, independent of session ids. The split it proposes is printed and digested (D2 = A below, as built).
- **P1-2 effect decisions.** The write re-reads, inside its guarded statement, every decision on a named session
  or binding a basket exchange row (`decisionsUnchanged`), and locks every named session. `decideEffect` takes
  the same session lock and the line's row lock, and refuses a decision that contradicts a W4 allocation
  (excludes an allocated session, binds it to another line, or binds a new session to an approved line).
- **P1-3 return method.** The write locks the `orders` row FOR UPDATE and compares `return_method` in the guard.
- **P1-4 return evidence.** `readReturnFacts` (shared with admission) answers unreadable, never zero, for a
  missing or malformed `quantity`/`processedQuantity`, processed > quantity, a return line id answered twice, or
  an absent exchange-line list.
- **P1-5 races.** pg16 tests race W4 against `fundReplacementLine` with both past their budget reads and both
  transactions held open before COMMIT; without the shared session lock both commit and overspend.
- **P2-1 resume** compares the exact `--funded` membership the write required and checks the stored allocations
  add up to each row's funding (`approval-inconsistent:<id>`).
- **P2-2** the Stripe client is acquired inside `listCheckoutSessions`' failure boundary (both scripts).
- **P2-3** the dry run prints every row's replacement and the reference per row; an action outside the
  submission_lines domain is `unknown-action:<id>` before a dry success.
- **P2-4** lifecycle tests through the real ledger: admit → claim/dispatch/recordDone → every line settled, the
  funding transferred by `recordDone`, the later return priced 4800; a credit basket books one gift card of Σ pay.

**Open — for Santi (A/B, design, not changed by the build):**

- **D1 deploy sequencing of 0016b — DECIDED A (Santi, 17 Dec 2026): short write pause; pause portal submission writes + crons, apply 0016b, deploy, verify, resume.** 0016b makes `submission_lines.carried_cents` NOT NULL with no default, and
  the code deployed today (portal `submissionScope.ts`) inserts without it: between applying the migration and
  the new deploy going live, every portal checkout's submission insert fails. The "apply DDL before deploy" rule
  (rollout above) does not hold for this migration as written.
  **A (recommended by Codex):** a short write pause — pause the portal's submission writes and the crons, apply
  0016b, deploy, verify, resume. **B:** two steps — apply 0016b with the column nullable (backfilled), deploy,
  then `SET NOT NULL` + the check in a second migration once no old writer runs.
  F4 (`feat/change-method`) writers of submission_lines must also state `carried_cents` once merged.
- **D2 who chooses a multi-session split — DECIDED A (Santi, 17 Dec 2026), the built behaviour. Checked live 17 Dec: 0 of the 19 open legacy orders have more than one paid Stripe session (8 have one), so the case does not occur today.** **A (built):** software proposes a feasible split under the explicit
  bindings and budgets; Santi approves that exact split through the digest. **B:** the operator states every
  (line, session) amount; changes the command's interface.

Not changed, named: `fundReplacementLine` (pre-existing) does not consult effect decisions for its session; it
shares W4's budget and lock, so it cannot overspend, but it can fund from a session a decision excludes.
