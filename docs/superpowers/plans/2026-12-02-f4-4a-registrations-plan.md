# F4-4a — Parcel registrations (built before F4-3 rev 3) — plan rev 1, 2026-12-02

Base: `feat/f4-1-lifecycle` @ `0b7fa3c`. Tier: HEAVY (migration of existing data, receipt → money).
Inputs read: F4 plan rev 3 §C + R7 (approved, Santi D4), Codex F4-3 r2 (R2-1, R2-3, R2-4, R2-9), 0017, `legacy.ts`,
`receiptObservation.ts`, `receiptShortfall.ts:70-100`, 0001/0005/0013, `db/schema.ts` (orders, return_labels,
return_submissions), `scripts/reconcile-legacy.ts` header, F4-3 rev 2 §3/§7/§8, prod backlog counts (12-02).

Foundations (verbatim, Santi 17 Oct 2026): *1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag,
retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger
than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently. 2. Before designing
anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.*
Primitives reused: PostgreSQL constraints / composite-FK `ON UPDATE CASCADE` (the 0017 `submission_lines` pattern),
row locks + CAS, the ops-alert outbox, the S3 reconciliation (`reconcile-legacy.ts`) for paid-by-hand lines, the F4-1
effect engine. No Workflow change in this phase.

## 1. Weakness
F4-1 stores the physical facts of a return (Amphora record, locator, carrier, status, tracking milestones) on
`return_shipments`, which is per SUBMISSION (`submission_id UNIQUE`). A physical parcel is not per submission: before
the lifecycle, one Amphora record / Correos label could carry lines of several submissions (and already-refunded
siblings), and the warehouse counts that parcel once. Forcing legacy parcels into per-submission shipments either
duplicates the Amphora id (UNIQUE refuses) or splits one receipt pool in two (double-counting supply). Root fix:
the physical parcel is its own entity.

## 2. Model (decision K1: physical facts move from the shipment to the registration)
- **`parcel_registrations`** — one row per physical parcel. `id`, `order_id`, `origin` (`lifecycle`|`legacy`),
  `state` (`live`|`cancelled`), `amphora_return_id UNIQUE`, `amphora_external_id UNIQUE`, `locator`, `carrier`,
  `carrier_url`, `status`, `cancelled_at`, `created_at`; UNIQUE `(id, state)` (target of the cascades below).
  These columns are REMOVED from `return_shipments`; field authority (§D) is unchanged, only the row moves.
- **`return_shipments.registration_id NOT NULL`** — the submission's claim on a parcel. Lifecycle: intent inserts the
  registration and the shipment in one statement (1:1). Legacy: N shipments → 1 registration. Effects stay per
  shipment (they are the submission's commands); their outcomes write the registration row, under the SHIPMENT lock
  then the registration lock (fixed order, documented next to `claimGuard`).
- **`registration_links (registration_id, submission_id, shopify_return_id, decided_by, evidence jsonb, decided_at)`**,
  UNIQUE `(registration_id, submission_id)` — WHY a legacy submission is on that parcel (R7). `decided_by` =
  `lifecycle` for intent-created ones, `cutover-proposal` when every evidence piece agrees (§4), an operator name
  otherwise. A shipment's `registration_id` must equal a link's (FK `(registration_id, submission_id)`).
- **`parcel_lines (registration_id, registration_state, productsorder_id, submission_id NULL, sku NOT NULL,
  quantity > 0, source)`**, PK `(registration_id, productsorder_id)`; FK `(registration_id, registration_state)` →
  registrations `(id, state)` `ON UPDATE CASCADE`; partial UNIQUE `(productsorder_id) WHERE registration_state='live'`
  (R2-9: a garment travels in at most one live parcel, enforced locally). `submission_id NULL` = a line that travels
  but is owed nothing (already refunded / reconciled): it consumes supply first. `source` =
  `checked_request` | `legacy_evidence`.
  Lifecycle writer (R2-3): the Shopify-confirmation transaction (`shopifyReturn.onConfirmed`, incl. adoption) inserts
  every line of the frozen checked request; before confirmation a registration has no lines and nothing reads a pool.
- **`order_return_snapshots (order_id PK, order_columns jsonb, labels jsonb, taken_at)`** — immutable copy at
  cutover; a trigger refuses UPDATE/DELETE. History is read from here, never re-derived.
- **`parcel_milestones (registration_id, milestone, locator, origin, created_at)`** UNIQUE `(registration_id,
  milestone, locator)`; `origin` `historical` (seeded at cutover, never sent) | `observed`. F4-3 adds the dispatcher
  columns/effects; this phase only creates the table and seeds history (Santi D2 2026-12-02).
- **`tracking_attempts`** gains `source` (`portal`|`legacy`); legacy SELF numbers become attempts whose `id` =
  `orders.tracking_submission_id`, so admin review keeps acting on the identity it showed.
- **`receipt_shortfalls.registration_id`** (FK, nullable until cutover step 6, then NOT NULL via 0018-style
  follow-up inside the same pause).
- Migration home (K2): 0017 is edited only if `information_schema` on prod AND every live preview Neon branch shows
  no `return_shipments`; else `0018_parcel_registrations.sql`. The builder checks and records it.

## 3. The receipt pool (consumer contract for gate, sweep, F4-3)
`receiptPool(registrationId)` → pure function over: supply = items of the registration's Amphora record (read by id);
demand = `parcel_lines`. Per SKU: unclaimed lines (`submission_id NULL` or a settled line) consume first; then a
submission is `covered` only if its own lines' units fit in what remains, else `short` (with SKUs) or `unknown`
(unreadable count / not counted — today's `receiptShortfall.ts` rules, unchanged). Replaces the per-order pooling in
`receiptShortfall.ts:70-93` and `receiptObservation.ts`; a CLOSED/CANCELED Shopify return is no longer "case over"
by itself (R2-5): it resolves a shortfall only when every payable line of the registration is settled or has an S3
reconciliation record.

## 4. Cutover — `scripts/cutover-registrations.ts` (dry run default, `--write`, idempotent; inside the pause, after DDL)
1. **Snapshot** every order with any shipment state (`locator`, `return_method`, `return_status`, tracking columns)
   plus its `return_labels`.
2. **Legacy submissions** for unowned confirmed unrefunded rows (`recordLegacySubmissionFor`). Every refusal is a
   typed item with ONE disposition (table below); the script never decides one.
3. **Evidence per order**: Shopify returns of its rows (by id), Amphora records (by `order_names`, all pages, then each
   by id — `?ids=` is authoritative), Correos labels (`return_labels` + `orders.locator`), SELF tracking.
   **Proposal rule** (only this; anything else → unresolved list): the order has exactly one Amphora record whose
   `external_id` is the order id or null-shadow-free, its item SKUs ⊆ the SKUs of the confirmed rows of the Shopify
   returns it would carry, and each live submission's Shopify return appears in exactly one candidate parcel.
   Unresolved live returns BLOCK cutover; Santi decides with `registration-ops link` (below).
4. **Write**: registration (origin legacy, physical facts from the snapshot/Amphora), links, shipment per live
   submission, parcel lines = every confirmed row of the linked Shopify returns (refunded ones with
   `submission_id NULL`), SKU from one Shopify variant read (`variantSkus.ts`, complete answer or the order stays
   unresolved), quantity from the row.
5. **Active state**: per-order `return_status` → registration `status`; `last_tracking_key/locator` → historical
   milestones (`accepted`→`accepted`, …, each lower milestone of the same locator seeded too); SELF tracking → attempt
   (`verified` iff `tracking_verified_at`, else `submitted`); `tracking_nudge_stage ≥1` → a historical, already-sent
   reminder `notify` effect on the shipment (state `resolved`, `resolution='confirmed'`, `resolved_by='cutover'`).
6. Open shortfalls get `registration_id` (by `amphora_return_id`); unmatched → item.
7. **Postconditions** (SQL, all 0 rows, else exit 1):
   a. confirmed unrefunded row with no live submission and no S3 reconciliation record;
   b. live submission with an unsettled line and no shipment, or a shipment with no link;
   c. **membership**: for each live registration, `{parcel_lines}` ≠ `{confirmed rows of its linked Shopify returns}`;
   d. a parcel line whose `submission_id` is not the submission holding that row (or non-null for a settled row);
   e. AMPHORA / SELF-with-ticket / pre-registered CORREOS registration with NULL `amphora_return_id` and no
      `awaiting-registration` disposition;
   f. open shortfall with NULL `registration_id`;
   g. snapshot count ≠ orders with shipment state; SELF order with a locator and no attempt of that id; order with
      `last_tracking_key` and no historical milestone.

| Refusal class (step 2/3/6) | Disposition (audited, one command) |
|---|---|
| `not-confirmed` / missing `return_line_item_id` | S3 `reconcile-legacy` classify → paid / approve / needs-human |
| `already-refunded`, `reconciliation-*` | none needed: excluded by postcondition (a) via the S3 record |
| `line-held-by-another-submission` | `resolve-operation` / `resolve-hold` (existing) |
| the 59 ancient no-method orders | S3 `reconcile-legacy` (paid-by-hand → `reconciled`), never a new table |
| unresolved parcel evidence | `registration-ops link --order --amphora <id> --returns <gids> --rows <ids>` (reads by id, refuses rows of another order or in a live parcel) |
| registered nowhere yet (pre-registration off) | `registration-ops awaiting-registration --registration <id>` |
| unmatched shortfall | `registration-ops resolve-shortfall --id --reason` |

## 5. Code moved in this phase (writers of the moved columns)
`intent.ts` (registration + shipment), `effects.ts`/`steps.ts`/`resolveEffect.ts` (outcome writes),
providers `amphoraCreate`, `amphoraApprove`, `correosLabel`, `notify`, `shopifyReturn` (parcel lines),
`amphoraReturnOf.ts`, webhook `shipmentOfAmphoraReturn` → `registrationOfAmphoraReturn` (+ its shipments),
`backfillAmphoraReturnIds.ts` (writes registrations; H1 ownership rule unchanged), cancel (a registration is
`cancelled` only when no live shipment remains on it; one statement), `agreementCheck.ts`, `lanes.ts`, `recovery.ts`,
`submissionScope.ts`, `shipping.ts`. Readers (dashboard, success page, admin SELF review, label resend by shipment,
`returnOutcome`) are F4-2's per §9 contract, now naming the registration as the physical source.

## 6. Tests (each revert-proved) and gates
Schema on real pg16: second live parcel for a row refused; cancelling a registration cascades to its lines and frees
the row; shipment with a registration it has no link to refused; snapshot UPDATE refused. Pool: shared legacy parcel
(two submissions + one refunded sibling) — supply consumed by the sibling first, each submission's verdict separate;
subset parcel (#310828 shape); NaN/uncounted → unknown. Lifecycle: parcel lines appear exactly in the confirmation
transaction (incl. adoption); crash before confirmation → no lines. Cutover on a PGlite fixture of each prod shape
(CORREOS, AMPHORA, SELF verified/unverified, null-method ancient, two Shopify returns one Amphora record, unresolved
evidence): dry run lists, `--write` twice = same rows, each postcondition fails on a seeded violation. Whole F4-1
suite still green; build "26 steps, 1 workflow".

## 7. Calls (Codex to judge; open ones go to Santi)
- **K1** physical facts live on `parcel_registrations`, shipments keep the submission's commands. (Alternative: keep
  them on shipments and give legacy a separate table — two sources for every reader; rejected.)
- **K2** 0017 edit vs 0018 (decided by the check in §2, not by preference).
- **K3** paid-by-hand and ancient lines are dispositioned only through the existing S3 reconciliation.
- **K4** proposal rule in §4.3 is the only automatic link; everything else is a human decision recorded with evidence.
