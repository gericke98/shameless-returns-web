# Amphora listing: read every page, or refuse (P0, HEAVY tier) — plan rev 4 (approved for build), 15 Dec 2026

Base: origin/main `24b509e`. Branch `fix/amphora-listing-pages`. History of this plan:
- rev 1 was written before Codex Phase A (`/private/tmp/claude-501/s/682004537387/scratchpad/codex_phaseA.out`);
- rev 2 took Phase A's findings;
- rev 3 answers Codex Phase B, round 1 (`.../codex_phaseB.out`), and Santi's decisions of 14 Dec.

Codex round 2 is the last round. Whatever is still open after it goes to Santi as A/B.

Santi's decisions, 14 Dec 2026:
- **S1: narrow P0.** This PR ships the complete reader for every caller, the three crons, a dry run that is truly dry and
  uses the real admission decisions, and a read-only reconciliation run before the deploy. The larger foundations
  Codex named become separate PRs, listed below with their order.
- **S2:** the historical-email question (D3) is decided AFTER the reconciliation gives the count.

## Rev 4 — APPROVED FOR BUILD (15 Dec 2026). These changes override the items they name.

Codex round 2 (`/private/tmp/claude-501/s/682004537387/scratchpad/codex_round2.out`) was the last plan-review round. It
asked for the engineering corrections below, which are adopted as written, and raised two deploy-order questions.
Santi decided both on 15 Dec:

- **S3 — booking is out of PR 1.** `getAmphoraReturnsByOrderName` and `lib/server/amphoraReturn.ts` are NOT touched. R
  goes into booking together with F-B, in the F4 lifecycle. (This overrides C3.)
- **S4 — amphora-sync is out of PR 1.** amphora-sync keeps its current reader until F-D wires R in with durable,
  conditional status writes and notification intents. Until then it stays blind to page 2; the Amphora webhook keeps
  statuses and emails current. This means:
  - C1 covers auto-approve and receipt-shortfalls only.
  - Section S (the batched read) moves to F-D.
  - D3 (historical emails) moves to F-D and no longer gates PR 1.
  - `getAmphoraReturns` is NOT deleted in PR 1. Its doc comment says, verbatim: "Reads ONE page. Only amphora-sync uses
    it, until F-D (plan 2026-12-14) replaces it with readAmphoraReturns." F-D deletes it.
  - C5's test-double migration applies to auto-approve and shortfalls only.

Engineering corrections (Codex round 2, adopted):

- **R1. Filters.**
  - Rejected with a throw: an invalid Date; a mixed filter; duplicate, blank or whitespace-padded values; a value that
    contains a comma; more than 50 values.
  - An empty list returns `{ok:true, records:[], pages:0, rawCount:0, duplicates:0}`.
- **R2.** The configured base itself must be `https:`. The base's path prefix is kept when a `/`-path link is resolved.
- **R4. Deadlines.** Crons, CLI and reconciliation use a 25 s listing budget.
- **R5.** A network failure without a status is `http` with `status: null` and a sanitized `code` (e.g. `ECONNRESET`).
  Every failure carries `tenant` and `caller`.
- **R6. Timestamps.** Only the fields decisions read are validated: `time`, `time_approved`, `time_received`,
  `time_processed` and `time_carrier_delivered`.
  - Accepted forms: `YYYY-MM-DDTHH:mm`, `YYYY-MM-DDTHH:mm:ss`, or `YYYY-MM-DDTHH:mm:ss.f{1,6}`, optionally followed by
    `Z` or `±HH:MM`. Each must be a real calendar instant; a bare stamp is read as UTC, as in `parseAmphoraStamp`.
  - Every other `time*` field (e.g. `time_travelling`) passes through raw.
  - A synthetic fixture holds every form seen in the captures, including `2025-04-15T09:24` and
    `2026-07-28T15:16:32.009000+00:00`.
- **R6. Counts.** A digit string must be at most 15 digits and convert to `Number.isSafeInteger`.
- **R9. Receipt evidence.** When count evidence is needed, an empty `items` array, or any item with a null or blank sku,
  makes the observation `unknown`, never `short`. The settled and Shopify-closed outcomes (`lib/receiptObservation.ts:40-50`)
  are unchanged.
- **R8. Types.** `ListedReturn` is used throughout the listing consumers and their matcher results, and the
  listing-related `as any` casts are removed.
- **Configuration.** One immutable config is resolved per traversal and passed to the transport. The scripts keep their
  current credential source.
- **Scripts.** Each runs with `npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/<x>.ts`, as
  `scripts/resolve-hold.ts:10-11` does, and each entry point gets a smoke test. Script output is diagnostic only.
- **C1. Alerts.**
  - receipt-shortfalls: a listing failure goes through the route's existing catch with key
    `amphora-listing:receipt-shortfalls:<kind>:<UTC day>`; other failures keep `receipt-shortfalls-failing:<day>`.
  - auto-approve: key `amphora-listing:auto-approve:<kind>:<UTC day>`.
  - Both return the failed-enqueue count from `enqueueOpsAlerts`, and `manual-dry` queues nothing.
- **D3. Admission preparation.** `prepareAdmission` takes an `AgreementSource`: either `{kind:"persisted", submissionId}`
  or `{kind:"prospective-legacy", orderId, rowIds}`.
  - The prospective-legacy source builds `legacyTerms` in memory, running the eligibility and basket checks of
    `lib/settlement/legacy.ts:85-118` without inserting anything. Exchange stock for it uses the acceptance-time semantics
    of `lib/settlement/stockGate.ts:20-49`, and the report states that a prospective stock check is a simulation.
  - It returns a discriminated result: `held` (with reason), `stock-short` (the hold that would be proposed), or `plan`
    (ops plus the fence inputs).
  - `admit()` keeps the writes, the fence and the contention handling, and its behaviour is identical.
- **D4. The dry output, per submission:**
  - EXISTING operations, from the ledger: id, kind, members, amount, currency, state, dispatch evidence;
  - NEW planned operations;
  - requested vs expanded membership;
  - a second grouping simulated under the configured cap, labelled "capped forecast" next to the uncapped one.
  The DTO is sanitized: no gift-card codes, no raw Shopify request bodies, no customer details. Existing operations are
  listed even when the gate or admission refuses the order.
- **Reconciliation.**
  - Page-1-only and full match sets come from ONE successful traversal, by marking each record with the page it came
    from. Conflicts added and withdrawn are listed.
  - Every source is listed with its read time: DB, Shopify, Amphora listing, and Amphora stock (`amphoraStock.ts`).
    Legacy terms and fees are read uncached.
  - An incomplete source or an order not accounted for marks the report INCOMPLETE, and it cannot approve a deploy.
  - Report item 3 (sync) becomes informational sizing for F-D: the same international, orphan and ownership checks as
    `amphora-sync/route.ts:140-205`, then `decideWebhookActions`, counted by return id, milestone and kind.
  - Report item 4 simulates shortfall stage progression too.
  - Settlement notification intent is derived from the planned and existing requests.
  - Output: `.reconcile/amphora-listing-<UTC stamp>.json`, under a new `.gitignore` line `/.reconcile/`, file mode 0600.
- **T. Tests added to T:**
  - the timestamp forms above; empty items; a blank sku; an unsafe digit string; `"0"` vs `0` kept distinct;
  - every filter-validation case;
  - both scripts get page-2 evidence and refuse an incomplete read, and pickup has no write path;
  - a listing failure on receipt-shortfalls produces exactly one correctly keyed alert, and the enqueue-failure count is
    visible;
  - legacy prospective preparation;
  - a stock shortfall with no hold inserted;
  - existing runnable operations reported even though no new plan is made;
  - credit grouping that changes with the cap;
  - preview redaction;
  - preview vs armed parity: on identical evidence, `prepareAdmission` returns what `admit` would write, stopping before
    the writes;
  - the report refuses to mark itself complete when a source is missing.

Rollout (replaces the Rollout section's steps 1–4):

1. Run the reconciliation. Santi reviews it. No line already paid by hand may show as admitted, and no existing
   operation may be unexplained. Every hand-settled submission must show `resolved-by-hand:<hold>`:
   - Eduardo 448ab590 / 6ddd1d44
   - Javier 52bf2921 / bc5d6ce6
   - Elena df638f60 / d44764a4
   - Rafa 4178bfc5 / 22aba751
   - Carla c0ac5de1 / fa5ba4e8
   - Nacho 14d52efc / 4f808eee
   - Jessica 6fb5aa4c / hold id to come from the support session; Santi chose to settle her by hand. Re-arming is
     BLOCKED until her hold reads back as done.
2. Read back the effective `AUTO_APPROVE_ENABLED` of the RUNNING production deployment. Set it to `false` **and deploy
   PR 1 with it**, because an env change only takes effect on a new deployment. Confirm the flag on the new deployment.
   Check the settlement ledger for operations still in flight, which recovery owns.
3. After the deploy, check the first receipt-shortfalls run against report (4) by stable ids, explaining any state that
   changed in between. Run `?dry=1` and diff it against a FRESH reconciliation.
4. Re-arm only with Santi's go: set the env var and redeploy, then confirm. Afterwards, verify the first armed run from
   the LEDGER: the operation ids, members and outcomes must match the capped forecast. Emergency stop: set the env var to
   `false` and redeploy (about 2 min); operations already admitted stay with recovery.

## Rev 5 — code review fixes (15 Dec 2026). These override the Rev 4 items they name.

Codex's code review (`/private/tmp/claude-501/s/682004537387/scratchpad/codex_code_fix.out`) found mechanisms judged
PATCH. Each is fixed at its source, on this branch, one commit each:

- **Evidence gaps are typed (P0-1).** Every admission outcome carries `gaps: EvidenceGap[]` —
  `{source: shopify-return | shopify-paying-order | db-payment-root, id, gap: missing | unreadable}` or an
  `amphora-stock` failure. An absent Shopify return, an absent paying order and a failed database read of the payment
  root are gaps, so the reconciliation is INCOMPLETE. A PROVEN invalid root (an `exchange_of` cycle) is a decision
  (held, no gap). The armed refusals are unchanged (`root-unresolvable` stays the armed reason for both).
- **Protected roster (P0-2, Santi's decision).** The authoritative roster is every operator hold (cause `operator`,
  the kind `scripts/resolve-hold.ts` creates) opened at or after `2026-11-25T17:39:24Z`, read from the database by its
  own query. `--protected` must equal it exactly, by full submission id. Missing, unexpected and unresolved (a roster
  hold that is not done by hand) ids are reported, and any difference makes the report INCOMPLETE. No identity is
  inferred from names or prefixes. Rollout step 1's list above is therefore checked against the roster, not trusted.
- **Capped forecast (P1; coordinator decision 1 after Codex's second code review).** The forecast reports only the
  baseline armed traversal: the orders and rows the run reaches when every effect succeeds, using the armed run's
  own capacity rules (`lib/autoApproveCap.ts`, shared with the route). Rows past it are listed in `notReached`, and
  no outcome is predicted for them. The contingent forecast is removed entirely: its code, its fields and its tests.
  Why: a rejected effect frees capacity, but which later rows that lets in depends on the outcome of every
  intervening operation. Those outcomes include unresolved operations that count anyway, refunds blocked behind an
  existing exchange, and prospective exchanges whose recorded demand refuses later ones. None of them is known before
  the run. Codex showed two counterexamples where the contingent rows were unreachable or mis-stocked. Rollout step 4
  already checks the first armed run from the ledger by correlation key, so nothing about reachability needs
  predicting.
- **Existing operations (P1; coordinator decision 2).** The ledger read gives each operation its execution
  eligibility as structured data: the submission's blocking holds (open, or resolved by hand), its holder, and
  whether the frozen request has a legacy shape. These are read with `claim`'s own SQL predicates. The preview
  combines that data with settlement's dependency readiness (`lib/settlement/readiness.ts`; production's
  predicate is unchanged) in `lib/settlement/execution.ts`. That module follows the run's claim order: the first
  legacy-shape claim opens a `legacy-plan` hold, which refuses every later claim. An operation's own `state`, its
  dependency `readiness` and this run's `execution` (with any `refusal`) are reported separately.
- **Prospective stock (P1).** A preview simulates the demand that would-be legacy submissions add once recorded, in
  acceptance order. The uncapped walk and the capped baseline walk each keep their own copy. Each outcome discloses
  `simulatedEarlier`. A prospective outcome held because its stock read failed still reports `stockSimulated: true`.
- **Stock failures (F9).** These are structured where they arise: kind, variant or SKU id, and status only. The error
  text goes only to the log, never to a preview, a report or an identity.
- **Source timings (P2; coordinator decision 3).** Each source reports `required`, `attempted`, its real call
  windows (null when not attempted) and the calls made. Protected reads have their own phase. Every evidence call
  carries an explicit `callId`, minted when it starts, and its outcome (`answered` or `threw`). The call is recorded
  in the preview's `evidenceCalls` journal when it ends, whether or not the preparation that made it succeeds.
  The reconciliation aggregates by `callId`, never by object identity, so a serialized preview reports the same
  calls. How a call ended (`outcome`) is kept apart from whether it obtained its evidence (`evidence`). Each source
  classifies its own answer, and source completeness comes from that classification. The payment-root reader
  (`readPaymentRoot`) returns resolved, proven-invalid (an `exchange_of` cycle, which is complete evidence) or
  unreadable (a failed DB read, which is not). The armed refusal stays `root-unresolvable` in both cases.
- **Shortfall simulation (P2).** Cases are keyed by (return, SKU) in a nested map, the table's conflict target. A case
  seen short again moves to the order that saw it, as the upsert does.
- **Fee parity.** The armed legacy recording (`recordLegacySubmissionFor`) reads `readFeeTable`, uncached, as the
  preview and the reconciliation do.

## What is wrong (verified by both reviews)

- `getAmphoraReturns()` (`lib/server/amphora.ts:314-320`) makes one `GET /returns` call. Page 1 = 380 records (to
  2026-11-25T17:39:24Z), page 2 = 178, then `next_url: null`. That is 558 rows and 557 unique records.
- Running the real matcher on the pages: page 1 alone gives 354 matches and 3 conflicts; both pages reconciled by id give
  529 and 3; both pages simply concatenated give 528 and 4. The extra conflict is the cursor's inclusive boundary record,
  SHP 13598211932486.
- Order #313168 has an SHP shadow record on page 1 and its RET return on page 2. Both must survive the read.
- The crons auto-approve, amphora-sync and receipt-shortfalls have seen no return created since 25 Nov.
- Lucas #314242 and Miguel #313890 are APROVED with `time_carrier_delivered` NULL in Amphora (checked against p2.json).
  "Delivered" comes from Correos tracking, not Amphora.

## Rules 1, 2 and 4 (verbatim, foundations.md)

1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, "until phase N"
   stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix
   (or stop and ask) — never ship the patch silently.
2. Before designing anything, read the official skills and docs for what already exists, and reuse it instead of
   rebuilding. [...] State in the design which official primitive you use, or why none fits.
4. Identity, state and ownership are explicit data with stable ids — never derived from content, position, object
   identity, names, lineage or quote text.

Primitive: the Company API pagination contract (`../shameless-agent/docs/amphora/company-api.yaml:59-75,754-792`), using
axios (timeout and `signal`), zod, `URL` and `node:util.isDeepStrictEqual`. No agent primitive applies; both reviews
agree.

## PR 1 — the complete reader (this PR)

### R. Reader contract: `lib/server/amphoraListing.ts` (server-only)

1. **Query and filters.** `type ReturnsQuery = {kind:"all"} | {kind:"since", at: Date} | {kind:"ids", ids} |
   {kind:"orderNames", names}`.
   - A list filter has 1–50 values, which are non-blank and unique. An empty list returns `{ok:true, records:[]}` without
     an HTTP call. Over 50, or a blank value, is a programming error and throws.
   - `since` keeps today's UTC-seconds format (`amphoraStamp`).
   - Filters go on the first request only. Every later page uses the `next_url` the provider supplied, verbatim.
2. **The next-page link.** Accepted only if it is an absolute `https:` URL, or a `/`-path resolved under the base. The
   resolved URL must:
   - have the same origin as `AMPHORA_COMPANY_API_URL`;
   - have a pathname exactly `<base path>/<encodeURIComponent(tenant)>/returns`;
   - carry no username, password or hash.
   Anything else is unreadable.
3. **Repeats.** The first request's effective URL, with its serialized params, is recorded as visited. A next-page link
   that repeats a visited URL is unreadable.
4. **Transport.** It uses the existing `amphoraCall`, extended with `maxRedirects: 0`, `timeout` and an `AbortSignal`.
   - The caller passes an absolute `deadline` (ms epoch). Before each request: if `deadline − now < 1 s`, the read is
     unreadable (`deadline`). The timeout is `deadline − now`, and the signal aborts at the deadline.
   - After parsing, the deadline is checked again. A page that arrives after the deadline makes the read unreadable.
5. **Result.** `{ok:true, records, pages, rawCount, duplicates}`, or
   `{ok:false, failure: {kind:"config"|"http"|"shape"|"cursor"|"deadline"|"inconsistent", page, detail}}`.
   - `detail` never holds a record body. An http failure carries status and path; a shape failure carries zod paths only;
     an inconsistency carries the return id, both page numbers and the differing JSON paths.
   - The read never returns some records alongside a failure.
6. **Record schema.** Strict where decisions read a field; `.passthrough()` at EVERY level, so unknown fields survive,
   nested ones included.
   - `id` and `order_id` match `/^\S(.*\S)?$/`: non-blank, no surrounding whitespace. Today's matcher trims; a record
     whose id needs trimming is refused instead.
   - `external_id` is `string | null`, with the same no-surrounding-whitespace rule. `internal_status` is non-blank.
     `name` is `string | null`.
   - The `time*` fields are `null` or a timestamp: bare `YYYY-MM-DDTHH:mm:ss(.fff)?`, or that with `Z` or `±HH:MM`, and it
     must be a real calendar instant. Every form in the captures is covered.
   - `carrier`, `carrier_number` and `carrier_url` are `string | null`.
   - `items` is REQUIRED and is an array. Each item has `sku` (`string | null`), `product_id` (`string | null`) and
     `quantity` and `quantity_received` (REQUIRED, each a non-negative safe integer or a string of digits). The original
     representation is KEPT on the record; the counts are read through `amphoraCount`, as today.
   - A record that fails the schema makes the whole read unreadable (`shape`).
7. **Dedupe** by exact `id`, across pages and within a page. A copy that is `isDeepStrictEqual` to the kept copy, on the
   raw validated record with every field, counts in `duplicates`. A copy that differs is an `inconsistent` failure. No
   copy is chosen over another (D1, now an engineering invariant: both reviews agree).
8. **Types.** `ListedReturn` is the inferred type. The write-response type `AmphoraReturn`, used by create, approve and
   cancel, stays as it is.
9. **Receipt evidence.** In `lib/receiptShortfall.ts:82-95`, a received item whose `sku` is null or blank no longer
   disappears from the pool. Its presence makes the observation `unknown`, which already means hold and no shortfall,
   rather than turning missing supply into zero.

### C. Callers

1. **auto-approve, amphora-sync, receipt-shortfalls** read `{kind:"all"}` with deadline `start + 25 s`.
   - The 25 s is measured in the reconciliation; today two pages take about 2 s.
   - When the read is unreadable, the run does NO listing-dependent work and returns 502 with `failure.kind`. It queues
     one alert with dedupe key `amphora-listing:<caller>:<failure.kind>:<UTC day>`.
   - The shortfall route keeps its existing alert and does not add a second one.
   - amphora-sync still runs its submission expiry (today it runs before the read) and its SELF sweep (made independent
     of the read).
   - If queuing the alert fails, the route's JSON says `alertsNotQueued`.
2. **cancel-stray**: `readAmphoraReturnsSince` becomes an adapter over R with its result contract unchanged
   (`createdAfter`, the three stable bindings). A record that fails the schema now refuses cancellation, and the fixtures
   are updated.
3. **`getAmphoraReturnsByOrderName`** reads `{kind:"orderNames"}`; when the read is unreadable it throws. Its selection
   defects are follow-up F-B, and this PR does not change its selection.
4. **The scripts** `watch-amphora-carriers` and `amphora-request-pickup` read through R and exit 1 when the read is
   unreadable. Their identity defects are follow-up F-C. Until F-C ships, `amphora-request-pickup` refuses to run any
   step that writes a ticket and prints why (it stays read-only). This is not a flag: the write path is removed until it
   targets by stable id.
5. **`getAmphoraReturns` is deleted.** The test doubles that mocked it (`tests/autoApproveRoute.test.ts:41`,
   `tests/amphoraSyncRoute.test.ts:193`, `tests/receiptShortfallSweep.test.ts:55`) mock the HTTP layer under R instead.

### S. amphora-sync reads in one batch

One uncached query for the union of match and conflict order ids, with products, using the same projection as
`getOrderByIdFresh` (`db/queries.ts:61-68`). A failed read fails the run; a row that is not there means "no order", as
today. The writes and emails are unchanged in this PR (follow-up F-D). The race with the webhook is pre-existing and also
in F-D.

### D. Execution modes for auto-approve

1. There are three explicit modes. `manual-dry` is `?dry=1`. `unarmed` is the schedule while `AUTO_APPROVE_ENABLED` is
   not `"true"`. `armed` is the schedule with it `"true"`.
2. **`manual-dry` writes nothing and sends nothing:**
   - no conflict outbox entry;
   - no `alertOps` in the catch;
   - no legacy submission recorded;
   - no hold inserted.
   `unarmed` keeps today's behaviour plus the listing-failure alert, so a broken schedule is still heard.
3. **Real admission decisions without writes.** The read part of `admit()` (`lib/settlement/admission.ts:71-176`) is
   extracted into `prepareAdmission(submissionId, requested)`. It returns the would-be outcome: `held:<reason>`, or the
   admitted ids with their planned operations (kind, amount, currency, and the exchange siblings that `expandAdmission`
   adds). `admit()` = `prepareAdmission` + `insertHold`/`insertAdmission`, with identical behaviour; the existing
   admission tests prove that.
   - A legacy row with no submission is previewed by the read-only grouping of `lib/settlement/legacy.ts:85-110`, and
     nothing is written.
4. **The `manual-dry` JSON**, per order: the gate verdict, the matched Amphora return id, and, when the gate says yes,
   the `prepareAdmission` outcome per submission (submission id, line ids, ops with amounts and currencies, or the held
   reason).
   - Every outstanding order is evaluated: the cap and the budget do not cut a dry run short.
   - At the end: totals, the conflicts it would have alerted, and the run's measured times.

### T. Tests

Fixtures are synthetic, built from the shapes of the captured pages, with no customer data.

**Reader**
- Two- and three-page reads, in both link forms; filters sent only on the first request.
- An explicit `null` is the only end. A missing or empty link, an HTTP 5xx, a bad shape, a timeout or a deadline on
  page 2 or later gives `ok:false` and zero records.
- These are all refused:
  - a link to another origin;
  - a wrong tenant or path;
  - a link with credentials or a hash;
  - a redirect (3xx);
  - a link that repeats the first URL;
  - a deadline that expires during parsing.
- Duplicates:
  - an identical copy collapses, even with its JSON keys in another order;
  - a differing status, count, stamp, binding, or nested unknown field fails the read;
  - an inconsistency inside one page fails the read;
  - the failure detail holds no record body.
- Records:
  - ids with whitespace, invalid stamps, missing counts and a missing `items` fail the read;
  - `"0"` counts survive;
  - the #313168 shadow-and-RET pair across pages both survive.

**Matcher and receipt**
- A record on page 2 that contradicts makes an otherwise eligible order from page 1 NOT settle.
- A received item with a null sku → `unknown`, never `short`.

**Wiring** (real reader and matcher, mocked HTTP, DB, Shopify and settlement)
- The revert-to-prove test: an eligible order that exists only on page 2 reaches `settleSubmission` exactly once.
  Reverting the wiring to one page fails it; reverting the dedupe fails the boundary fixture; reverting the schema fails
  the receipt fixture.
- Each of the three routes does zero listing-dependent mutations when page 2 fails.
- `manual-dry` performs zero writes and zero sends on a conflict, on a throw, and on a listing failure.
- `prepareAdmission` reports each of these:
  - an existing manual hold;
  - a standing reconciliation;
  - an existing operation;
  - an added exchange sibling.
- cancel-stray finds a binding on page 2 and refuses on an unreadable read.

### Reconciliation (read-only, before deploy): `scripts/reconcile-amphora-listing.ts`

It runs through the same `next` runtime path as the hold scripts, and reads only:
- prod DB via SELECT;
- Shopify through the existing read helpers;
- Amphora through R.

It writes one report under `docs/ops/` (not committed: it is gitignored, because it holds order ids), stamped with the
commit, the time and the source coverage. The report contains:
1. old (page 1 only) vs new match sets: added, changed, withdrawn;
2. the auto-approve preview, exactly as in D.4, for every outstanding order;
3. amphora-sync: per matched order, `decideWebhookActions`' would-be status change, the emails by kind
   (`collectionScheduled`, `returnReceived`, `trackingInTransit`, `trackingProblem`), the ops incidents and the SELF
   tracking changes;
4. shortfalls: the cases that would open, the cases that would resolve, and the alerts;
5. Shopify notifications that settlement would cause (refund or exchange emails), as a separate column;
6. the measured times for the full read, the batched DB read and the decisions.

## Follow-ups (separate PRs, named and ordered; not patched here)

- **F-A: silent holds** (old Phase 2).
  - Structured gate reasons; every outstanding obligation evaluated every run; durable hold episodes keyed by an
    obligation id (submission id, or a legacy row id), carrying Shopify return ids and a nullable Amphora id.
  - Run coverage is recorded. An episode resolves only on positive evidence. Alerts go per episode and stage, plus a daily
    digest.
  - Policy is D2. Lucas and Miguel start as "awaiting receipt, no delivery evidence in Amphora".
- **F-B: booking identity.** An operation id persisted before the POST; afterwards, the provider's return id. No `.find`
  among several candidates and no `back[0]`. This is folded into F4's lifecycle (feat/change-method), not built twice.
- **F-C: script identity.** Pickup tickets name the Amphora order id (`company-api.yaml:3345-3351`); a return is chosen by
  its id; an ambiguous open ticket is refused. The watcher keeps sets of return ids. F-C restores the pickup write path.
- **F-D: durable sync work.** Each status change is written with a per-return condition and an atomic notification intent
  (unique per return, milestone and kind), dispatch is bounded, and an interrupted run resumes. This also carries D3
  option B if Santi picks it.
- **F4 rebase.** `getAllReturnPages` and its `ids`/`orderNames` readers are replaced by R, keeping the 50-value limits
  and the timeout callback. A whole-branch review confirms the weaker reader did not return.

## Rollout

1. Run the reconciliation. Santi reviews:
   - D3, on the real email counts;
   - the admission preview: no line already paid by hand may show `admitted`.
   Deploy is BLOCKED if D3 is open while (3) is not empty, because amphora-sync runs every 15 min and the auto-approve
   setting does not contain it. It is also BLOCKED if a line paid by hand previews as admitted.
2. Read back the CURRENT `AUTO_APPROVE_ENABLED` in production and set it to `false`. Operator holds go on Nacho #314404
   and Jessica #312683, only after Santi authorizes them against submission ids and current evidence read back from the
   DB and Shopify (`resolve-hold`, without `--dry`, then read the hold ids back).
3. Deploy. Within 15 min, check the first amphora-sync and shortfall runs against the reconciliation: same emails, same
   cases. Then run `?dry=1` and diff its output against report (2).
4. Re-arm, after Santi's go. **Stop condition:** any admitted line outside report (2), or an alert of a kind the report
   did not predict, → set the flag back to `false`.

## Decisions

- D1: an engineering invariant (R.7). Not for Santi.
- D2 (Santi, for F-A): A = a deadline per reason with a named owner and staged escalation; B = one daily review owner
  with an overdue threshold per reason. He also supplies the numbers and the recipients.
- D3 (Santi, after the reconciliation): A = send the reviewed historical emails, with bounded dispatch; B = record the
  historical milestones per return, milestone and kind without emailing them, so future milestones still email
  (needs F-D first). If the reconciliation shows zero historical emails, D3 is moot.

## Done when (PR 1)

- The single-fork suite is green and `next build` passes.
- The three revert-to-prove checks are shown failing and then passing.
- Santi has reviewed the reconciliation report and decided D3 (if needed).
- Production steps 2–3 match the report.
- Codex code review, against this spec, judges every mechanism FOUNDATION.
