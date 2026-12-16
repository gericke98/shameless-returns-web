# F4 cutover, step 1: merge main into the F4 stack (HEAVY: money, orders, emails)

Branch `feat/f4-cutover`, from `feat/amphora-stock-holds` @ 391379f (the whole F4 stack: 175 commits, migrations 0017–0029).
Main is `origin/main` @ 0e671df. The merge base is in `2026-12-16-f4-merge-main/`.
Santi chose this on 16 Dec ("go", option A): the reservations ship WITH the F4 cutover, not rebuilt on main.

## Rules (Santi's HARD RULES, verbatim)

1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, "until phase N"
   stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix
   (or stop and ask) — never ship the patch silently.
2. Before designing anything, read the official skills and docs for what already exists, and reuse it instead of
   rebuilding. State in the design which official primitive you use, or why none fits.

Every mechanism below is judged FOUNDATION or PATCH. No step ships while any mechanism is PATCH.

Official primitives used:
- Vercel Workflow 5.8.1, F4's existing runtime: unchanged by this merge.
- Next's `headers()` and `cookies()` for the request language, as #61 already uses them.
- No new primitive.

## Inputs

There are 39 conflicted files from 5 main PRs; the file-by-file mapping is in `conflict-map.txt`.

| PR | What it does | Conflicted files |
|---|---|---|
| #58 | cancel stray command | 2 |
| #59 | auto-approve every 6 h | 1 |
| #60 | 15-day window from delivery | 6 |
| #61 | portal in 6 languages | 16 |
| #62 | complete Amphora listing | 18 |

The read-only analyses (file:line evidence, per-file tables) are in `2026-12-16-f4-merge-main/g62.md`, `g61.md` and `g58-60.md`. This plan decides each item; the tables are the detail.

## Decisions

**M1. One Amphora reader (#62).**
- `lib/server/amphoraListing.ts` (#62's complete reader: next_url required until the end, dedupe by id, a record schema, https only, no redirects, budget) becomes the ONLY paged reader in F4.
- F4's `getAllReturnPages` (amphora.ts:79-100) and its second pager `getAmphoraOrdersByNames` (:459-476) are deleted. The by-id readers (`getAmphoraReturnsByIds`) and the `/orders` reader are rebuilt on the same reader: one typed paged-reader core, shared by /returns and /orders.
- Every reader throws a typed failure. Refresh maps a failed read to `unreadable`, never `absent`, so no false investigation and no false alert. The lifecycle create-reconcile maps a failed read to unknown, as today, but from a real failure and never from a short read.
- `/orders` is in scope: the stock-hold `#RSV-` read-back depends on it.
- `amphoraCall` uses main's exported version (timeout, signal, maxRedirects).
- FOUNDATION: one reader, explicit failure values.

**M2. Auto-approve has three explicit modes (#62 → F4).** `mode` is computed as in main route.ts:71-77 and passed into `runAutoApprove`:
- **manual-dry** (`?dry=1`) sends NOTHING: no `alertOps`, no `alertRefused`, no outbox entry;
- **unarmed** reports, and alerts only a refused or broken run;
- **armed** settles.

Knobs are read through main's `autoApproveConfig`, the one reader of the settings. FOUNDATION.

**M3. The dry run's admission (Santi S-A).** Main's `prepareAdmission` cannot be taken: it lacks every check F4's admission adds (method change, collection ask, dispositions, receipt coverage, budget, observation authority).
- A (recommended, FOUNDATION): split F4's own admission into a pure read-only `prepare` and a `commit`. Armed calls both; dry calls only `prepare` and reports the real decision. This is in this branch, with its own tests (dry and armed decide the same for the same facts).
- B: the dry report says "gate only, admission not evaluated". This is honest, but it leaves the dry run blind to F4's own refusals.

**M4. A pre-arm check of hand settlements.**
- main's reconciliation script and its modules depend on code F4 deleted, so they are dropped.
- Main's pure `judgeRoster`/`judgeProtection` are kept and run against F4's `holdOf` in a new read-only cutover script: every operator hold since 2026-11-25T17:39:24Z must block its submission.
- It runs before arming. FOUNDATION.

**M5. The money paths.**
- `legacy.ts`, `legacyTerms.ts` and `admission.ts`: take F4. F4 blocks hand-settled submissions with `holdOf` first, and main's preview-parity purpose has no object here except under M3-A.
- `settle.ts`: combine main's shared `readyNow` predicate with F4's budget loop.
- `amphoraStock.ts`: combine main's structured, redacted stock failures with F4's budget, adding the kind `budget-exhausted`.
- The silent breaks are fixed in the same commit:
  - `lib/stockHolds/backfill.ts:91,111` reads `.reason` and moves to `failure`;
  - the stock mocks in the settlementBudget, stockHoldBackfill, stockHoldsCoverage and stockHoldSettlement tests move to `failure`. The mock REFUSES unknown fields, so no test can pass on a default "plenty".

FOUNDATION.

**M6. Short receipts (#62 R9 → F4).** `observeCount` (lib/parcels/receipt.ts:147-160): an `items` list that is `[]` while the count is finished becomes `unreadable_count: "no-received-items"`, never "zero received". A missing `items` already fails M1's schema. FOUNDATION.

**M7. Main files with no object under F4 are deleted, with their tests:**
- `autoApprovePreview`, `amphoraReconciliation`, `scripts/reconcile-amphora-listing.ts`, `protectedSubmissionsRead`, `execution`, `autoApproveCap`;
- `amphoraReturnMatch.ts` and `watch-amphora-carriers.ts` (both deleted by F4 in 370e68a6);
- `getOrdersWithUnsettledReturns` and `tests/unsettledOrdersRowOrder.test.ts`;
- the `AmphoraListingUnreadable` branch of the receipt-shortfalls route.

`scripts/amphora-request-pickup.ts` stays, on M1's reader.

**M8. Email language (#61).**
- F4's two email senders (`lifecycle/providers/notify.ts:187`, `parcelNotify.ts:168`) use `readEmailLocale`.
- `persistOrderLocale` gets main's body, `emailLocale(await requestLocale())`, so a German customer with no cookie is stored as en, not es.
- All 13 F4 emails then follow the es/en rule. Email text stays es/en, so it needs no new approval.

FOUNDATION.

**M9. Portal language for F4's pages (#61).**
- `/success` uses the portal language end to end. `longDate` takes the portal locale, and the self-ship steps move into the dictionaries, which the emails also read (as F4's cancellation email already does, emails.ts:599).
- F4's 12 new dictionary keys, plus the moved self-ship steps, need de/it/nl/fr text. The type and the dictionary test force that.
- **The text needs Santi's approval (S-B).** I draft it; no English placeholders.

FOUNDATION.

**M10. The 15-day window (#60).**
- `submitReturn.ts` combines both sides: F4's replay first (a replay answers from what was stored), then main's window check, then `persistOrderLocale` and `createStripeUrl`.
- Lookup already merges cleanly.
- Cancel keeps no window check: a started return keeps access, per #60.
- Change-method is Santi's call (S-C): recommended no window check, for the same reason.

FOUNDATION.

**M11. Stray command (#58), option A.**
- Migration 0016a stays.
- F4's stray-cancellation code and tests are removed: F4's `failed` state, the `shopify-request-open` rejection and `releaseFailed` are the root fix.
- The command runs ONCE from main inside the cutover pause, before 0017.
- `tests/support/settlementDb.ts` lists 0016 → 0016a → 0017.

FOUNDATION; keeping two paths would be the PATCH.

**M12. Lockfile.** Take F4's lock, then run `npm install --package-lock-only --lockfile-version 2` and `npm ci`. The diff must add only main's 5 packages and change no F4 version.

**M13. Tests that break without a conflict:**
- `submitCommand` and `submitCommandRaces` mock `getOrderDeliveries`;
- `methodChangeSuccess` mocks `headers`;
- `successPage` gets main's German case rebuilt in F4's shape, with a German date;
- `persistOrderLocale` drops its mocks of deleted modules;
- `strayCancelMigration` is removed (M11);
- the `submissionStatesGuard` hit at `strayCancellation.ts:204` goes away with M11;
- `duplicateSubmit`, `freeReturnBookingAlert` and `selfBookedTracking` stay deleted;
- the window cases of `selfBookedRouting` are rewritten in F4's test shape;
- `autoApproveRoute` adds the manual-dry case (zero alerts on a throw and on a Shopify failure);
- `observeCount` gets a `[]` case;
- `amphoraListing` tests cover the by-id and /orders readers.

**M14. `AUTO_APPROVE_MAX_PER_RUN`** counts lines on main and submissions under F4. Prod is 25 (read 16 Dec).
- At cutover it is set to 5 for the first armed F4 runs, then raised after the first runs are checked.
- Per-run "threw" alerts get deduplicated by run day (follow-up F-E, not a cutover gate).

## Order of work, and the gates

1. Commit the merge with conflicts resolved per M5, M7, M10–M12 (mechanical), and tsc 0.
2. Do M1, M2, M3, M6, M8 and M9 (code), with M9's text left PENDING SANTI. Then M13, then the full suite with
   `--pool=forks --poolOptions.forks.singleFork=true`.
3. ONE whole-branch Codex code review against this plan, judging FOUNDATION or PATCH per mechanism.
4. Cutover gates, carried from the F4 records:
   - the stray command from main before 0017;
   - migrations 0017 → 0029 in the pause, before the code serves;
   - drain the registration commands before 0026;
   - TRACK17_TOKEN and its quota;
   - a live check of approve-without-carrier;
   - the stock-hold backfill (dry, then `--write`);
   - a Neon-branch E2E of the `#RSV-` read-back;
   - the M4 roster check;
   - `AUTO_APPROVE_MAX_PER_RUN=5`;
   - arm.
5. Santi's go for every production step.

## Open for Santi

- **S-A:** the dry run's admission: A, split prepare/commit (recommended), or B, gate only.
- **S-B:** the de/it/nl/fr text for F4's 12 keys and the self-ship steps. I draft it, Santi approves.
- **S-C:** change-method after the 15-day window: no window check (recommended), or refuse.

---

## Rev 2 (16 Dec, after Codex plan review round 1: NOT READY, 13 required changes)

Codex's review is saved as `2026-12-16-f4-merge-main/codex_plan_r1.md`.
- AGREED as written: M6, M9, M12.
- AGREED with my recommendations: S-A = A (expanded), S-C = no window check.

Several findings are defects in the F4 stack itself, not in the merge. They are fixed here, because the cutover ships them.

**R2-1 (P0-1, a cycle in the cutover sequence).** `lib/parcels/cutover.ts:662-682,741,786-788` checks payment schema (0020 `payment_id`, 0023 `submission_payments`), yet the script must run between 0018 and 0019. The cutover is split by real schema dependency:
- (a) **registration binding**, plus its postconditions, runs after 0018 and before 0019;
- (b) **payment ownership**, plus the payment-relation postconditions, is a separate step after 0023/0024.

Each step reads only the schema that exists at its boundary, and states that boundary in its own header. No catching undefined tables, no column sniffing.

The exact sequence is proven end to end on a Neon branch restored from prod (schema plus data, no customer contact): the R2-5 cutover integration.

**R2-2 (P0-2, the cap).**
- `admit` returns a typed result: `{submissionId, admittedLineIds, operationIds, disposition}`.
- The cap counts committed admissions at commit time, before dispatch. A later rejection, hold or throw does not return capacity.
- An uncertain commit (the connection is lost after COMMIT is sent) is read back from the ledger by `submissionId` before the next candidate.
- The cap unit is "submissions admitted". M14's temporary value of 5 stays only as an operating limit.

**R2-3 (P0-3 + P1-3, the dry run sees what armed would see; S-A = A, expanded).**
- Observation is split into a pure `observe(evidence) → decision` and `persist(decision)`.
- Dry: fetch evidence, `observe`, `prepare(admission, projected facts and coverage)`. Nothing is written.
- Armed: fetch evidence, `observe`, `persist` (version-checked), then `prepare` and `commit` in one guarded transaction that revalidates the fact version.
- The dry report gives per submission:
  - evidence complete or incomplete (typed);
  - the gate verdict;
  - the prepare verdict;
  - the prospective operations, with amount and currency;
  - whether the cap is reached;
  - any commit-dependent uncertainty.
- The admission retry on a lost sequence race (`admission.ts:147-148,281-288,302-310`) becomes a typed `contention` outcome. There is no second attempt; the next scheduled run re-reads.
- The gate's parsing of held strings (`autoApproveGate.ts:241-260`) is replaced by typed hold kinds.

**R2-4 (P0-4, the roster check).** M4 is rebuilt to main's full invariant:
1. read the operator roster on its own: cutoff 2026-11-25T17:39:24Z, cause operator;
2. compare full submission and hold ids with the supplied list;
3. read the hold, submission and lines;
4. call R2-3's real `prepare` on those lines.

The gate passes only when every protected submission is refused BY ITS EXPECTED HOLD, with manual resolution and refunded lines. A refusal for a different, earlier reason is reported as such and FAILS the gate: it does not prove the hold would have stopped the admission.

**R2-5 (P0-5 + P1-5, the activation barrier).**
- Recovery crons (settlement-recovery, lifecycle-recovery) execute admitted operations, refund obligations, cancellation commands and reserve requests whatever `AUTO_APPROVE_ENABLED` says. So the barrier is the cutover pause itself: nothing new is served until the inventory below is clean.
- The order inside the pause, before resuming:
  1. inventory every non-final settlement operation, refund obligation, cancellation command, lifecycle effect and reserve request;
  2. give each one an owner. It is either expected (named in the cutover record) or held through the existing operator hold;
  3. run the collection census (`scripts/collection.ts`), review it, get Santi's approval per apply, then apply and check postconditions;
  4. run the stock-hold backfill dry, then `--write`;
  5. resume.
- No new flag; existing durable ownership is used.
- The whole sequence runs first on the Neon branch (R2-1).

**R2-6 (P0-6, provider identity).** Every reconciliation against Amphora returns one of four results:
- `none`: complete read, zero matches;
- `one(providerId)`;
- `ambiguous(providerIds[])`;
- `incomplete(failure)`.

`ambiguous` and `incomplete` never confirm ownership and never authorize a release. The provider id is persisted on the effect or hold. This applies to `amphoraCreate.ts:134-138` (external_id) and `amphoraReserve.ts:35,95-100` (reservation reference), and matches `stockHolds/observe.ts:205-212`. First-match is removed.

**R2-7 (M1 amended).**
- The transport (`amphoraCall`: timeout, signal, maxRedirects) moves to its own module, so the listing core and the readers do not import each other.
- The paged core takes a per-resource contract: the path, a read schema, the identity field and its expected cardinality.
- It carries a total deadline from the caller, and derives each request's timeout from the time remaining. Budget exhausted and provider unreadable are distinct typed failures.

**R2-8 (M5 + P1-4, typed failures end to end).**
- Main's `readPaymentRoot` is kept, so a proved-invalid payment root differs from an unreadable one. The refusal is unchanged; the report and evidence differ.
- Stock failures keep main's redaction through prepare, holds, operation reports and backfill.
- Registration-read failures in the receipt sweep and sync are aggregated with registration ids, failure kind and the work committed. They are reported as complete, partial or unreadable, and alerted durably.

**R2-9 (M7 amended).** The order-based reconciliation engine is deleted. Its purposes are rebuilt per submission as an F4 pre-arm report (`scripts/f4-prearm-report.ts`, read-only), which covers:
- the candidates;
- stored vs fresh facts (R2-3);
- the protected roster (R2-4);
- the outstanding operations and recovery exposure (R2-5);
- reachability under the cap.

Also removed: the read permission in `frozenColumnsGuard` for the deleted reader, and the ledger decorations that nothing uses.

**R2-10 (M8 + M10 amended: ownership of language and replay).**
- The email language is fixed per submission, not per order. `return_submissions.locale` (additive, set at submit from the request) feeds every email of that submission, including delayed lifecycle emails, the label resend and both Stripe payment texts. `orders.locale` stays only as the lookup default.
- Replay equivalence: a replayed submit is judged by its STORED original request, never by the window at replay time.
- A discarded proposal does not keep portal access past the window.

**R2-11 (M11 amended).** The stray command runs on main pinned at the cutover sha, before 0017:
- list;
- dry and `--write` per order, with the output kept;
- postconditions: no accepted SELF submission without a Shopify return, and no duplicate holders for 0017's index.

`strayCancelMigration` is rewritten against the real ordered migrations through 0029.

**R2-12 (P1-6 + M13, merge order and tests).**
- The merge commit itself is coherent: the locale type migration, the transport export, the stock types and the obsolete pager tests all go in that commit, with tsc at 0. No aliases, casts or skipped tests.
- Then one commit per R2 item, each with its gate green.
- M13 adds every test in Codex's P1-7 table (`codex_plan_r1.md` §P1-7), including the dry/armed parity integration and the cutover integration on the Neon branch.

**R2-13 (verification).** Before activation, check:
- the 8 crons and their routes;
- the merged dependency graph (`npm ls` clean);
- the production env names the cutover code reads.

`AUTO_APPROVE_MAX_PER_RUN` is re-read from Vercel at cutover; Codex rightly treats my "25" as a report, not evidence.

**Open for Santi after Rev 2:** S-B only (the de/it/nl/fr text). S-A = A and S-C = no window check stand unless he says otherwise.

---

## Rev 3 — decisions (Santi, 16 Dec: "yes")

Codex plan review round 2 (`2026-12-16-f4-merge-main/codex_plan_r2.md`) was the last round: NOT READY as a contract, direction approved.
- Santi chose **A for all twelve, D1–D12**, exactly as worded in codex_plan_r2.md §4 "Decision → A". Those A texts are part of this spec verbatim; the build reads them there.
- Also recorded: S-A = A, S-C = no window check for change-method, and **S-B approved**. The de/it/nl/fr text in `s-b-translations.md` is approved as written.

The build spec is M1–M14, as amended by R2-1..R2-13, as amended by D1-A..D12-A. Where they differ, the later one wins.

**Acceptance tests:** every test in codex_plan_r1.md §P1-7, plus every test in codex_plan_r2.md §6 "Additional acceptance tests".

**Build order:**
1. **B0:** the coherent merge commit (R2-12), with tsc at 0.
2. **B1:** the reader and transport (M1, R2-7, D7).
3. **B2:** the email language and replay (M8–M10, R2-10, D11, D12), and the S-B text.
4. **B3:** observation and admission: prepare, the guarded commit, admission ids, the cap and the modes (M2, M3, R2-2, R2-3, D2, D3).
5. **B4:** provider identity (R2-6, D6).
6. **B5:** typed failures, budgets and the pre-arm report (R2-8, R2-9, D8, D9).
7. **B6:** cutover scripts and gates: the migration graph, the activation inventory, collection, the stray census (R2-1, R2-5, R2-11, D1, D4, D5, D10).
8. **B7:** M13 and the acceptance tests, then the full suite, then ONE whole-branch Codex code review.
9. **B8:** rehearsal on a Neon branch restored from prod.

**Gates:**
- Every B step ends with tsc at 0 and its own tests green.
- No production step without Santi's go.
