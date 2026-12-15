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
