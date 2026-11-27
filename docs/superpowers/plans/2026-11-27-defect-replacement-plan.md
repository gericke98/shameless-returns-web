# DR — Defective garment: free return to another address + same-size replacement

Status: PLAN rev 1, 2026-11-27, written against `main` @ `76ee0a2`. Tier: **HEAVY** (orders, labels, emails,
migration). Codex plan review ≤ 2 rounds; whatever is still open goes to Santi as A/B.

Foundations (verbatim, Santi 17 Oct 2026): *1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag,
retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger
than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently. 2. Before designing
anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.* Reviewers
judge FOUNDATION vs PATCH per mechanism. Identity, state and ownership are explicit data with stable ids.

Official primitive (rule 2): no LangChain/agent work here, so no LangChain skill applies. Everything reuses this repo's
own primitives: the order session (`lib/orderAccess.ts`), the agreement/submission ledger (`lib/agreement.ts`,
`lib/server/submissionScope.ts`), `confirmSubmission`, settlement admission (`lib/settlement/admission.ts`) with the
FX stock gate, the operator-decision pattern (`line_action_decisions`, `scripts/set-line-action.ts`), the outbox
alerts and the Correos pre-registration.

## 1. Intent (Santi, 2026-11-26/27)

A customer receives a garment with a defect (a tear, a stain). Today they would have to use the normal portal and pay
an exchange. Instead:

- **Pre-approval.** The team sees the claim (email + photo) and approves *that garment* for *that order*. Without an
  approval nothing in this path opens — choosing "damaged" in the normal portal stays exactly as it is today.
- **Separate link** (`/defecto`): same login (order number + email), but it only lets in orders with an open approval,
  and only shows the approved garments. No choices: no fee, no payment, no payout step, replacement = same variant.
- **Free label to another address** (not Amphora).
- **Replacement ships at once**, through the FX stock gate. The photo at approval is the inspection (call made by
  Claude, Santi said "go": the replacement does not wait for the parcel).

Non-goals: changing the normal portal; a dashboard screen (CLI first, like every other operator decision); fixing
order-level labels for the *existing* lanes (see §8).
Anti-goals: a defect path reachable without an approval; one approval used twice; a replacement shipped without
stock (FX); a defect label that silently reuses an earlier return's label.

## 2. Pre-approval — the authority (new table, migration 0017)

`defect_approvals`
- `id uuid PK`, `order_id text NOT NULL` (Shopify order id), `line_item_id text NOT NULL` (Shopify line item gid —
  stable before the customer's first lookup; `productsorder.id` does not exist yet then), `quantity int > 0`,
  `approved_by text` non-empty, `evidence text` non-empty (e.g. "email 26/11 + photo"), `approved_at`,
  `revoked_by/revoked_at` (both or neither), `submission_id uuid NULL REFERENCES return_submissions` (set once, at
  use), `UNIQUE (order_id, line_item_id) WHERE revoked_at IS NULL`.
- Open = `revoked_at IS NULL AND submission_id IS NULL`.
- CLI `scripts/approve-defect.ts`, dry-run unless `--write`, verbs `--approve --order <name|id> --line <sku|gid>
  [--qty] --by --evidence`, `--revoke --id`, `--list --order`. It resolves the order and line from Shopify (read
  only) and prints the garment so the operator sees what they approve. Logic in `lib/defect/approval.ts`.

## 3. Entry and session

- `app/defecto/page.tsx` reuses the lookup form with `mode="defect"`. New handler `lookupDefectHandler`
  (`lib/server/handlers/lookup.ts`): the SAME credential check and `verifiedByLookup` as `lookupOrderHandler`
  (extract the shared part; no new identity mint, `actionBoundary.test.ts` unchanged except the new caller name), then:
  - skips the 60-day window (the approval is the authority; a defect can show after 60 days) — still requires
    `fulfillment_status !== null`;
  - requires ≥ 1 open approval for the order, else the same neutral "no defect approved for this order" message;
  - saves the order/rows exactly as lookup does, issues the same order session, redirects to `/<id>/defecto`.
- `app/[id]/defecto/page.tsx`: `hasOrderAccess` as `[id]/page.tsx`. Reads the open approvals server-side and shows
  them read-only, plus the collection address (reuses `SecondWindowForm` / `saveAddress`) and the delivery address for
  the replacement. One button: `submitDefectReturn`.

## 4. Submission (one statement, free by construction)

`submitDefectReturn` (customer action, order from session; input has NO lines — the approvals decide):
1. Load open approvals for the session's order; map each `line_item_id` → `productsorder` row of that order (exact
   match, quantity ≤ approval). Any mismatch → refuse, alert ops, nothing written.
2. Agreement: `buildDefectAgreement` (new, `lib/agreement.ts`): each line CAMBIO, `new_variant_id = variantGid(row
   variant_id)`, reason `DAMAGED`, returned = replacement value (basis "paid", as `basket.ts` same-variant swap),
   `charged_fee = return_leg = outbound_leg = 0`, `net = 0`, `stripe_charge = waived = 0`, tender `refund` (nothing
   is ever refunded: net 0). Satisfies both 0006 CHECKs.
3. `proposeDefectSubmission` (`submissionScope.ts`): ONE statement that writes the lines to `productsorder`
   (action/new_variant/reason, as `decideLineAction` does), inserts `return_submissions` with **provenance
   `defect`** (0017 widens the CHECK) and state `accepted` directly (no Stripe), the `submission_lines`, and stamps
   `defect_approvals.submission_id` guarded by `submission_id IS NULL AND revoked_at IS NULL` for every approval —
   all or nothing (CTE row-count check). Supersedes an awaiting normal submission like `proposeSubmission`.
   Refuses if any of those rows is already in an accepted submission.
4. `confirmSubmission` unchanged (Shopify `returnCreate`, reason DEFECTIVE, `returnShippingFee` 0).
5. Label (§5). 6. Settle (§6). 7. Email (§7). A failure after step 3 is never silent: outbox alert with the
   submission id; the recovery paths below pick it up.

## 5. Label — per submission, to the configured address

- `lib/server/shipping.ts`: `generateSoapBody(order, name, surname, destination)`; the Amphora block becomes the named
  constant `AMPHORA_DESTINATION` (pinned test unchanged); `DEFECT_DESTINATION` is a second named constant in
  `lib/defect/destination.ts`, pinned by its own test. **Santi must give the address before rollout** — until then the
  constant is absent and `submitDefectReturn` refuses (`defect-destination-unset`), the link shows "contact us".
- New table `submission_labels (submission_id PK, carrier 'CORREOS', locator, pdf bytea, created_at)` in 0017. The
  defect lane writes ONLY there, never `orders.locator/carrier/return_method`, so it can neither reuse nor clobber an
  earlier return's label. Idempotent on `submission_id`. No `preregisterDomesticReturn` (it does not go to Amphora).
- **Spain only** in v1: Correos is our only lane that can address a non-Amphora destination; Amphora collection
  always delivers to Amphora. An approval for a non-ES order is refused at `--approve` with that reason (A/B for Santi
  below).

## 6. Replacement — admitted at submit

- Right after `confirmSubmission`, `settleSubmission(cap, submissionId, lines)` (same call the admin button makes).
  `planAdmission` plans `exchange_order` (FX gate: short → `stock-short` hold + alert, already built) and the goods op.
- Goods op: `process_goods` is NOT planned at admission for provenance `defect` — the parcel never reaches Amphora, so
  the Shopify return is closed by the operator when the workshop confirms (`resolve-hold`-style CLI is out of scope;
  v1: the return stays OPEN, listed by a new `--list-open` on `approve-defect`). *Reviewer: judge whether planning it
  and running it at once is the cleaner foundation.*
- Auto-approve cron: candidates exclude `provenance = 'defect'` explicitly (they have no Amphora record; today they'd
  sit as silent `no-amphora-record`). Recovery runs their admitted ops as usual.

## 7. Email

`buildDefectEmail` (ES/EN, `lib/emails.ts`): label PDF attached, the address it goes to, "your replacement <garment,
size> ships now" (or "we're checking stock, we'll write" when held). Postmark MessageID looked back up as today.

## 8. Out of scope, said plainly

The existing lanes keep order-level label state (the known "second return reuses the finished collection" bug). DR
does not make that worse — its label is per submission — and moving the old lanes onto `submission_labels` is its own
job, worth doing next.

## 9. Tests + proof

PGlite (`tests/support/settlementDb.ts` + 0017, `reset()` adds both tables): approval one-use under a race (two
submits → one submission); revoked/used approval refused; normal portal unaffected by an approval; agreement CHECKs at
0; provenance `defect` admitted without Amphora; stock-short → hold; cron excludes defect; label written to
`submission_labels` not `orders`; destination pinned. Revert proofs for the one-use fence and the cron exclusion.
Then Neon-branch E2E (Correos real, Shopify real on a fresh order, prod snapshot first — the Amphora webhook writes
prod).

## 10. Rollout

0017 applied by Santi via `!` BEFORE deploy; deploy; first real approval on one customer.

## Open for Santi (A/B)

1. **The address** (name, street, CP, city, phone) — required before rollout.
2. Non-Spain defects: A) refused in v1, handled by hand (recommended); B) send them to Amphora like a normal return.
3. Closing the Shopify return: A) stays OPEN until the workshop confirms, closed by CLI (recommended); B) closed at once.

## Review status (Codex round 1, 2026-11-27) — NOT APPROVED

Record: `2026-11-27-defect-replacement-codex-review1.md`. 0 P0, 8 P1, 1 P2. Accepted as stated:
- P1-1 accepted row must set `accepted_at` (0014 CHECK) and `return_method`; P1-2 line ids are bare REST ids in
  `productsorder.line_item` and approvals must allocate a QUANTITY, not a whole row; fulfillment ids frozen with
  `resolveFulfillmentLineItems`; P1-3 lookup's note/title-derived "already returned" state must not seed this path;
  P1-4 recovery resumes nothing before admission — pending obligations (confirm, label, admit, email) must be
  persisted with acceptance and driven by recovery; P1-6 cancellation needs a defect contract; P1-7 one-use fence
  must roll back in SQL, and external effects (Correos pre-registration) need a durable claim before the call;
  P1-8 address form is wizard-bound, addresses must be frozen on the submission; P2-9 email must report recorded
  outcomes and keep a MessageID.
- §6 decided by review: `process_goods` (NOT_RESTOCKED) IS planned and runs after the replacement — the photo is the
  inspection. Open question 3 is withdrawn.
- **P1-5 changes scope:** label/tracking/method state is order-level and read by the dashboard, tracking sync and
  cancellation. A defect-only `submission_labels` keeps those readers wrong (PATCH). The root fix is shipments owned by
  the submission for ALL lanes — bigger than the ask, so it goes to Santi (rule 1).

## Santi's decisions (2026-11-27)

- Scope: **fix per-return shipments first** (job "RS": every lane's label/tracking/method owned by the submission; its
  readers — dashboard, tracking, cancellation, Amphora sync/webhook, sweeps — read it there). DR is built on top, as
  plan rev 2, after RS ships. Supersedes §5 `submission_labels` and §8.
- Non-Spain defects: **refused in v1** at `approve-defect`, handled by hand.
- Still needed before DR rollout: the defect destination address.
