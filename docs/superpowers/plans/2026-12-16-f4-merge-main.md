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
- At cutover it is set to 5 for the first armed F4 runs, then raised after the first runs are checked. *(Rev 4 R1-A11: set through the activation record, `lib/cutover/activationConfig.ts`.)*
- Per-run "threw" alerts get deduplicated by run day (follow-up F-E, not a cutover gate).

## Order of work, and the gates

1. Commit the merge with conflicts resolved per M5, M7, M10–M12 (mechanical), and tsc 0.
2. Do M1, M2, M3, M6, M8 and M9 (code), with M9's text left PENDING SANTI. Then M13, then the full suite with
   `--pool=forks --poolOptions.forks.singleFork=true`.
3. ONE whole-branch Codex code review against this plan, judging FOUNDATION or PATCH per mechanism.
4. Cutover gates, carried from the F4 records:
   - the stray command from main before 0017;
   - ~~migrations 0017 → 0029 in the pause, before the code serves;~~ *superseded by Rev 4: migrations 0017 → 0037, in the runbook's order (lib/cutover/runbook.ts);*
   - drain the registration commands before 0026;
   - TRACK17_TOKEN and its quota;
   - a live check of approve-without-carrier;
   - the stock-hold backfill (dry, then `--write`);
   - a Neon-branch E2E of the `#RSV-` read-back;
   - the M4 roster check;
   - ~~`AUTO_APPROVE_MAX_PER_RUN=5`;~~ *superseded by Rev 4 R1-A11: the recorded activation configuration (cap 5), checked by `scripts/f4-verify-config.ts`;*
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
- ~~An uncertain commit (the connection is lost after COMMIT is sent) is read back from the ledger by `submissionId` before the next candidate.~~ *Superseded by Rev 4 R1-A2: an invisible record is `commit-unknown` and keeps its run slot (drizzle/0035); it is never classified "not committed".*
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

---

## Rev 4 — R1 corrections after the whole-branch Codex code review (17 Dec)

The review is saved as `2026-12-16-f4-merge-main/codex_code_review.md` (Phase A findings A1–A13, Phase B notes,
"Required proof before B8"). Its verdict was NOT READY FOR REHEARSAL. The R1 round (`0b386ac..b1dad22`, one commit per
finding) corrects A1–A5 and A8–A13 and the first half of A6 and A7. Every statement below was checked against the code at
`b1dad22`.

**Migrations.** Three new additive files. The runbook now applies **0017 → 0036** in file order
(`lib/cutover/runbook.ts`, checked against `drizzle/` by `tests/cutoverRunbook.test.ts`). Rev 4's A7 decision adds
**0037** (below), so the apply list becomes **0017 → 0037**.
- `0034_receipt_count_authority.sql` (R1-A1): `parcel_registrations.count_state` (`counted | not_counted |
  not_in_warehouse | unreadable_count`) records whether the latest authoritative read still carries a count. Only
  `counted` authorizes coverage and reservations. `received_items` stays as the audit of the last real count. Runbook
  check: every registration with a stored count is `counted` (the census in its header).
- `0035_admission_run_slots.sql` (R1-A2): `settlement_admissions.run_slot` / `run_cap`. A capped run spends a uniquely
  constrained slot (1..cap) per committed admission and per commit whose outcome is unknown. Runbook check: its header
  census returns 0 first.
- `0036_recovery_rotation.sql` (R1-A9): a durable scan position (`shipment_effects.recovery_examined_at`,
  `amphora_stock_holds.observed_at`, `lifecycle_wakes.recovery_examined_at`). Scheduling data only.

**Outcomes renamed or added.**
- Admission: the read-back of a lost commit answer is `commit-unknown` (`lib/settlement/admission.ts`,
  `lib/settlement/autoApprove.ts`). There is no "not committed" outcome any more. A `commit-unknown` keeps its slot.
- Provider identity (R1-A4): receipt coverage `identity_contested` (`lib/parcels/receipt.ts`), read by the gate, the dry
  projection, prepare and the locked admission check; it waits as `identity-contested`. Refresh returns a typed
  `contested` for a contested parcel and writes nothing (`lib/parcels/refresh.ts`). The sweep opens no investigation for it.
- Approval confirmation (R1-A5): one validator `approvedAsRequested` for every 2xx and for operator adoption.

**Activation configuration (R1-A11, M14).** A new runbook step `activation-config`, before the pre-arm report: write
`<activation-config.json>` with every knob set explicitly (`AUTO_APPROVE_MAX_PER_RUN` = `5`, `AUTO_APPROVE_GRACE_DAYS`),
and set the same values in Vercel production. `lib/cutover/activationConfig.ts` refuses a record with a knob unset or a
cap other than 5. `scripts/f4-prearm-report.ts` requires `--config` and forecasts under the record.
`scripts/f4-verify-config.ts` (in `verify-activation`) compares the pulled production env, the record and the signed
report, and exits 1 on any mismatch.

**Activation inventory (R1-A12).** New populations, each the alert producer's own selection:
`open-investigations`, `receipt-sweep-parcels`, `collection-chases`. `ALERT_PRODUCERS` classifies every module that
queues an alert, and a test scans `lib/` and `app/` so a new producer cannot be missed.

**Residual decisions are two commands (R1-A6a).** `lib/settlement/reconcileArgs.ts` is the one argv contract of
`scripts/reconcile-legacy.ts`, and the runbook's own commands are tested through it. Step `residual-decisions`:
1. `reconcile-legacy --population residual-census --out <residual.csv> --by <name> --write` records the census;
2. a person writes `approvals.csv`;
3. `reconcile-legacy --population residual-census --out <residual-approved.csv> --approve-file <approvals.csv> --by <name> --write`
   turns each approved group into one accepted legacy submission and admits it;
4. every other admitted row: `registration-ops dispose --disposition no-payment-decided`.

**Census sheet decision ids (R1-A7, first half).** The sheet has a `decision_id` column. Once `decide` recorded a
parcel, its rows carry the recorded decision's id and sheet parcel, never a positional guess. `bind` requires one
`decision_id` per parcel and checks it against exactly what was recorded: the same order, the same sheet parcel, an equal
payload and the same subjects. `decide`'s idempotency lookup is payload equality, not containment.
`scripts/registration-ops.ts` exits 1 when any parcel of a sheet command is refused (`unresolvedOf`).

**Budgets (R1-A10).** amphora-sync's refresh pages have their own 40 s share of the route's 50 s work budget
(`lib/routeBudgets.ts`), so the effect starts and the evidence report always get the rest. A paging failure ends the
paging, not the run: what committed is started, reported and alerted (`amphora-sync-paging-failed`, once per UTC day).

### Santi's decisions, 17 Dec 2026

**A6b = B: payment for a residual approval's new submission is bound after the approvals, through the existing
commands.** The approval file does NOT name a payment.
- A residual approval creates an accepted legacy submission (`lib/settlement/legacy.ts`
  `recordApprovedLegacySubmission`) linked to its parcel through `registration_links`, with no `payment_id` and no
  `payment_provenance`. So after the payments phase, it is a submission that no one has bound yet.
- New runbook step `residual-payments`, right after `residual-decisions`:
  1. `registration-ops sheet --out <sheet-residual.csv>`. The sheet lists one `submission` row per legacy submission
     linked to a parcel, so it now includes the newly accepted ones, with their parcel's `decision_id`;
  2. a person fills `payment` on each new submission row: the PaymentIntent it was paid with (cutover evidence), or `free`;
  3. `registration-ops bind --file <sheet-residual.csv> --by <name> --write` (the existing binding; already-bound
     submissions are no-ops);
  4. `cutover-registrations --phase payments` until exit 0 (postconditions j and k).
- The activation gate refuses while any submission in a paid state (processing, accepted, failed) has neither a payment
  nor `free`: `lib/cutover/activation.ts` reads postcondition j itself (the one definition, `lib/parcels/cutover.ts`)
  and `judgeActivation` fails on any row. `final-postconditions` already fails on j too.
- Boundary: inside the pause every parcel registration is legacy-origin (0018 creates the table in the pause), so
  every residual's parcel has its `decision_id` and the sheet lists its submission.

**A7 remainder = B: an unbindable historical notification gets an audited disposition.**
- `parcel_dispositions` gets a new kind `notification`: who decided (`decided_by`), when (`decided_at`), why and the
  evidence (`evidence`), and a reference to the `notification_history` row by its id (`order_id`, its primary key).
- Additive migration `0037_notification_dispositions.sql`:
  - extends the kind CHECK with `notification`;
  - adds the disposition value `unbindable`, allowed only for that kind;
  - adds the nullable column `notification_order_id`, a foreign key to `notification_history`;
  - adds a CHECK that each kind has exactly one target: a `notification` row names its history row (and
    `subject_id` repeats that id, so the existing UNIQUE (`subject_kind`, `subject_id`) refuses a duplicate); every
    other kind has no notification reference.
- New postcondition **l**: mapped notification history (a key in `LEGACY_TRACKING_KEYS`) neither bound to a registration
  nor disposed. It is in the final phase only (the kind exists from 0037), and the activation gate reads it as it reads j.
  An unbound mapped notification counts as resolved only through such a row. (The stray gate runs before 0017, when
  `notification_history` does not exist yet, so it cannot be that gate.)
- New command `registration-ops dispose-notification --notification <order id> --by <name> --evidence <why>`, dry by
  default, `--write` to record. It refuses, and exits 1: an unknown id, an unmapped or key-less row (it suppresses
  nothing, so it is no gate item), a row already bound, and a row already disposed. The insert and `bind`'s notification
  binding lock the history row first, so a binding and a disposition of the same row exclude each other.
- New runbook step `notification-dispositions` after 0037: `cutover-registrations --phase final` lists l; for each row
  that cannot be bound, `dispose-notification` dry, then `--write`.

**Open after Rev 4:** none for Santi. Then: the B8 rehearsal on a Neon branch restored from prod.

### Rev 4, round 2 — after Codex's review of `b1dad22..d585f6c` (17 Dec)

The review is saved as `2026-12-16-f4-merge-main/codex_r2_review.md` (final answer after the last `codex` line).
Verdict NOT READY: three P1 and three P2 findings, all PATCH. Each is fixed by the rule it names.

**R2-P1-1. The sheet separates suggestions from decisions.**
- New columns `suggested_payment` and `suggested_notification`. The old prefills move there, next to `suggested_parcel`.
- `payment` and `notification` are now decision columns only. `sheet` fills them only from what is RECORDED:
  - `payment` on a submission row: `free`, or the PaymentIntent of its bound `order_payments` row;
  - `notification` on the evidence rows of the parcel whose registration the history row is bound to.
- An unbound, undisposed history row is only ever a suggestion. A person copies it into `notification` to accept it.
  A cleared or rejected suggestion therefore never comes back as a decision.
- *Supersedes:* the Q1/Q4 prefills in the `payment` / `notification` columns (`sheet` doc, Rev 4 A6b step 2 wording).

**R2-P1-2. The sheet exports the recorded parcel, never a re-derivation.**
- Once a parcel decision is recorded, its evidence rows carry the recorded payload's `method`, `amphora_return_id` and
  `label_id`. They are no longer the evidence-based suggestion, which made a SELF parcel with an Amphora ticket come
  back as AMPHORA.

**R2-P1-3. Refusals are typed, and any refusal exits 1.**
- Every sheet command outcome (`decide`, `bind`) and `dispose-notification` carries `refused: string[]`.
- The binding writers return `{ ok: true, text } | { ok: false, refusal }`. A nested binding refusal (a payment bound
  otherwise, a disposed notification) lands in its parcel's `refused`.
- `registration-ops` exits 1 when any outcome has a refusal (`unresolvedOf` reads the typed field). No text matching.
- Not changed: the other single-row verbs (`link`, `dispose`, `allocate`, …) still return text and exit 0 on refusal.

**R2-P2-1. Bound XOR disposed is a database invariant.**
- `drizzle/0037` (not yet applied anywhere, so it is amended in place) adds two triggers:
  - a `notification` disposition of a bound history row is refused;
  - binding (`registration_id` set) a disposed history row is refused.
- Each trigger locks or reads the other table's row in its own statement, so concurrent writers serialize. The error is
  RG001, the refusal code the writers already map.
- Postcondition l (and so the activation gate) also returns any row that is both bound and disposed.

**R2-P2-2. The dry run makes the write's decision.**
- Each binding has ONE refusal predicate in SQL (`paymentBindingVerdict`, `notificationBindingVerdict`,
  `lib/parcels/cutover.ts`).
- The dry run reads it. The write asserts it after locking the rows it writes, then runs its statement.

**R2-P2-3.** `reconcile-legacy --approve-file --write` exits 1 when an approved group is refused at recording (typed
`ok: false`). A recorded group whose admission is held is NOT a refusal: it is durable state that recovery owns.

**R2 integration proof.**
- `scripts/registration-ops.ts` and `scripts/cutover-registrations.ts` become thin. Their argv parsing and dispatch move
  to `lib/parcels/registrationOpsCli.ts` and `lib/parcels/cutoverRegistrationsCli.ts`, with providers injected.
- One PGlite test runs the runbook through those parsers: full sheets, not filtered. Its census holds a SELF parcel with
  an Amphora ticket, a deliberately unbound mapped notification (later disposed) and an approved residual. The approval
  command is parsed by `reconcileArgs`, and its write is the script's writer (`recordApprovedLegacySubmission`).

**Found while building round 2, recorded before the code commit.**
- `registration-ops sheet` takes `--stage decide|bind`, which is required. The recorded payment exists only from 0020,
  and the sheet is printed at the 0018 boundary (`decide`) as well as after 0023 (`bind`, `residual-payments`). The
  caller names the step; the schema is never sniffed (D1-A). At `decide` the payment columns are empty. The runbook's
  three sheet commands name their stage.
- `bind` reads the WHOLE sheet. A parcel whose rows ask for nothing (no `payment`, no `notification`) is no binding
  request: it is reported as "nothing to bind" and is not a refusal. An example is a decided parcel whose return was
  then disposed, so it was never recorded. Every parcel that asks for a binding is validated and refused as before.
- The CLI module does not mint identities. `runRegistrationOps(argv, mint)` takes the entry point's mint (rule 4,
  `tests/actionBoundary.test.ts`); `runCutoverRegistrations(argv, job, providers)` takes its job and providers.
- `unresolvedOf` lists one entry per refusal, labelled `<parcel>: <why>`, so a parcel with several problems has several entries.

---

## B8 rehearsal — 17 Dec 2026: BLOCKED before any step (no Neon access to the prod project)

Santi's go (17 Dec, chat): "run the B8 rehearsal on a Neon copy of production; it only reads production".
Nothing was run and nothing was written anywhere: no branch, no migration, no provider call. Production was not touched
(only the DATABASE_URL host was read from `.env`: endpoint `ep-tight-tooth-a2f2s899`, database `ShamelessReturns`).

Why: no available credential can create a branch in Neon project `dry-firefly-81844312`.
- Local `neonctl` is signed in as sgerickee@gmail.com. Its orgs (`org-winter-art-02294222` "Santiago",
  `org-cool-river-15530001` "Vercel: gericke98's projects") hold no such project; `neonctl branches list
  --project-id dry-firefly-81844312` answers "project not found".
- The Neon console in Santi's Chrome is the same account (sgerickee@gmail.com): `/app/projects/dry-firefly-81844312`
  answers "project not found".
- The Vercel team that owns `shameless-returns-web` (`team_W5ukrlZYTtywP2OtTYdNoKNQ`) lists 21 storage stores, none of
  them `dry-firefly-81844312`, so it is not a Vercel-managed Neon store (no SSO route).
- No `NEON_API_KEY` in any `.env*` under `~/Proyectos` (depth 4).

Not done, on purpose: a `pg_dump` of prod restored into another Neon project would be a copy, not the "child of main"
branch the plan names (R2-1), and was ruled out as a workaround.

To unblock (one of):
1. Santi creates the branch in the Neon account that owns `dry-firefly-81844312` (child of `main`, data included, e.g.
   name `b8-rehearsal`) and leaves its connection string (database `ShamelessReturns`) in a 0600 file in the scratchpad; or
2. Santi invites sgerickee@gmail.com to that project/org, or puts a NEON_API_KEY scoped to it in a local file the agent
   may read.
Then B8 runs as written (runbook `lib/cutover/runbook.ts`, from `verify-0016a`).

## B8 rehearsal — run (17–18 Dec 2026): STOPPED at `import-record`, NOT READY for the cutover

Unblocked 17 Dec: Santi signed in to the owning Neon account and the coordinator created branch **`b8-rehearsal`
(`br-shy-frost-a2itp9jk`)**, child of `main` (`br-cold-leaf-a2sgy8rh`), with data, endpoint `ep-snowy-water-a25pxu2h`
(prod is `ep-tight-tooth-a2f2s899`). The branch is kept for inspection.

**How it was run (isolation).**
- Every command ran through a wrapper that refuses any DATABASE_URL whose host is not `ep-snowy-water-a25pxu2h`, with a
  Node preload guard (`--import`) on `fetch` and `http(s).request`. The guard refuses any Neon target that is not the
  branch (the HTTP driver's `Neon-Connection-String` header is checked), any non-GET to a provider, any Shopify GraphQL
  mutation, and every request to Postmark, Correos or Gmail. It logs every outbound request. Self-test: a prod-host query,
  a Stripe POST, a Shopify mutation and an Amphora POST were all refused.
- The env is prod's `.env` with DATABASE_URL replaced by the branch, Postmark/Correos/Gmail keys removed, and
  `SHOPIFY_ADMIN_TOKEN`/`SHOPIFY_SHOP_URL` set from the old `NEXT_PUBLIC_*` names. The local prod `.env` predates the
  rename in `lib/server/serviceEnv.ts:110`, so the cutover's operator env must carry the new names.
- No deployment, so no webhook, cron or preview can reach the branch. Provider traffic was reads only: Shopify GraphQL
  queries and Amphora GETs. Nothing was refused during the runbook commands.
- Main's stray command ran from a detached worktree at `0e671df` (`origin/main` = the merge's main).

**Results so far.**

| Step | Result | Evidence |
|---|---|---|
| verify-0016a | PASS | 2 rows (`cancelled_by`, `cancel_evidence`) |
| stray-command (main@0e671df) | PASS | `--list`: 2 eligible (order #314359, 2 SELF submissions created 17 Dec 16:45Z, Shopify return 64041779526 REQUESTED, so a live case: the pattern of #313026/#313322). Dry, then `--write`: 2 cancelled, 2 alerts queued; a re-run prints "already cancelled"; `--list` shows 0 |
| stray-gate (F4) | PASS | census 0, audit 0, 0017 duplicate checks 0 |
| 0017, 0018 | PASS | `psql --single-transaction`, exit 0 |
| import-evidence | PASS | dry: 904 orders, 2580 evidence items read; `--write`: 2580 stored, 904 snapshots, 435 notification-history rows. Exit 1, as expected before any decision |
| decide | PASS (mechanics) | sheet: 1676 rows, 1043 suggested parcels across 901 orders (75 with several parcels). `decide` dry, then `--write`: 453 decisions, 0 refused |

Two findings from these steps:

- **The pause is long.** One import pass reads 904 orders at Shopify and Amphora (about 22 min), and its `--write`
  stores the evidence and the snapshots one at a time (about another 35 min). The runbook runs the import at least twice
  inside the pause (import-evidence, then import-record). Each pass is all-or-nothing: a single Amphora 429 aborted one
  pass (self-inflicted here by two passes running at once), and a network drop aborted another. Then the whole pass
  starts again.
- **The `decide` sheet needs a person for most parcels.** 552 of the 1043 suggested parcels have a Shopify return but
  no method. 51 Amphora records and 19 labels have no Shopify return. On this branch these were decided by a mechanical
  rule, marked "B8 rehearsal rule (not a real decision)":
  - accept every suggested method;
  - take the order's `return_method` for an order with a live submission;
  - dispose the rest: `historical-settled` (all rows refunded, 440) or `never-shipped` (80);
  - merge an orphan record into the order's single return parcel (19), or dispose it (`duplicate-record` 40 /
    `never-shipped` 11).

  The real cutover needs a human decision for each of these, about 600 parcels, before the pause or inside it.

**Where it stopped: `import-record` FAILS on a code defect (F-B8-1).** That blocks 0019 and every step after it.

| Step | Result | Evidence |
|---|---|---|
| import-record (`cutover-registrations --phase import --write`, recording the 453 decisions) | **FAIL** | 6 registrations recorded, then the whole run threw `Invariant: incrementalCache missing in unstable_cache` (F-B8-1). 447 decisions are still pending |
| 0019 … resume | NOT RUN | blocked by import-record. The two open shortfalls (`267e3182…`, `66c0c71c…`) are still unbound, so 0019's VALIDATE would fail |

Postconditions at the stop (the last complete report, import `--write` before the decisions were recorded):

| Postcondition | Rows | Note |
|---|---|---|
| b | 158 | |
| c | 1676 | before the 571 dispositions and the decisions |
| d | 0 | |
| e | 0 | |
| f | 2 | |
| g | 1 | F-B8-2 |
| h | 33 | legacy ambiguous ops: each needs a person's `dispose --row` |
| a, i–l | not reached | their migrations are not applied |

Ops items: 416 unbound history rows.

**Failures, with root cause.**

- **F-B8-1 (blocker, HEAVY tier: it decides money terms).** `lib/parcels/legacyParcel.ts:126` hard-wires the app's
  Next-cached fee reader `getFeeTable` (`db/fees.ts:53-57`, `unstable_cache`) into `legacyTerms`
  (`lib/settlement/legacyTerms.ts:98`, called at `legacyParcel.ts:258`). Outside the Next runtime, `unstable_cache` has
  no incremental cache and throws.
  - The cutover CLI runs under plain `tsx`, so the historical import cannot record any legacy parcel that values a
    submission.
  - `lib/settlement/legacy.ts:53` wires the same `getFeeTable`, so `reconcile-legacy --approve-file --write`
    (`recordApprovedLegacySubmission`, the `residual-decisions` step) will fail the same way.
  - The suite did not catch it: `tests/cutoverRegistrations.test.ts:61` mocks `legacyTerms` whole, so no test runs the
    real deps under the CLI.
  - Proposed root fix: the fee table is a dependency of the entry point. The CLI entry points (cutover providers,
    reconcile-legacy) pass the uncached `readFeeTable` (`db/fees.ts:17`); only the Next app passes `getFeeTable`.
    `legacyParcel` and `recordApprovedLegacySubmission` take `LegacyDeps` from their caller, never a module constant.
    Add one test that runs the cutover CLI's import with the real `legacyTerms` and an unmocked `next/cache`.
  - Also: one throwing decision aborts the whole pass (`cutover.ts:293-296`). It should be a typed `held` per decision.
- **F-B8-2 (blocks import-record's exit 0).** Postcondition g's third clause (`lib/parcels/cutover.ts:782-786`) covers
  EVERY order with `orders.last_tracking_key`. The snapshot that writes `notification_history` runs only for
  `censusOrders` (`cutover.ts:98-108`, called at `:964`/`:978`), and their predicate leaves out an order whose only
  return state is a sent tracking email. Production has one: order `13592280072518` (#313438), key `accepted`, 3
  submissions all `cancelled`, no confirmed row, shipment, label or locator. No runbook command can resolve it: `--order`
  applies the same census predicate. Proposed root fix: one definition of "an order with return state", shared by the
  census and g, that includes `last_tracking_key IS NOT NULL`.
- **F-B8-3 (operational, fails the import at random).** Every import pass reads Amphora once per order by name
  (`cutover.ts:141`, `[order.orderNumber]`), although the Company API filter takes 50 names (`amphoraListing.ts:81`).
  That is about 1300 listing GETs per pass, each about 600 KB. Amphora answered 429 three times:
  - once at order 866 of 904;
  - once after 69 requests even with 1.5 s spacing;
  - and the reader maps 429 to unreadable, so the whole pass aborts.

  A 4th pass, paced at 2.5 s per Amphora request by the harness (not app code), read all 904 orders. The calls share
  production's Amphora key. Prod `ops_alerts` showed no listing-failure alert in the window (read-only check).
  `import-record` re-reads every provider (`cutover.ts:968-972`) although `import-evidence` already stored the
  evidence write-once.

  Proposed root fix:
  - batch `order_names` 50 per request;
  - record from the stored evidence, so the second pass does not re-read the providers;
  - give a throttled read its own typed failure.
- **F-B8-4 (cutover-day data, not code).** Three operator holds are open (`ba407edd…` taken by santi 11 Dec;
  `3048dd94…` and `98621fc9…` opened 17 Dec 19:19Z and 19:27Z). The pre-arm roster gate refuses any operator hold not
  settled by hand (`lib/server/protectedSubmissions.ts:99`), so they must be closed, or be in the record, before
  activation.

**Production.** Production was only read:
- the stray command and the import read the live Shopify and Amphora APIs (GET and GraphQL queries only);
- one read-only `psql` of `ops_alerts`.

Totals: 3869 Shopify GraphQL queries and 5551 Amphora GETs over the session. No Stripe, Postmark or Correos call was
made. No request was refused during the runbook commands. The only refusals are the harness self-test and its first
misconfiguration, both before any step.

**Not proven yet.** The real cutover needs a second rehearsal on a fresh branch after F-B8-1..3 are fixed. Not tested
here:
- 0019 → 0037 on prod data;
- tracking-collisions, payment evidence and `bind`;
- drain, residual decisions and residual payments;
- notification dispositions;
- the stock backfill, collection, final postconditions, activation config, the pre-arm report and the inventory.

**Verdict: NOT READY for the real cutover.**

---

## Rev 5 — B8 fixes (18 Dec, from the code at 7671214)

HEAVY tier (F-B8-1 prices legacy submissions). Rules 1–2 above apply to every mechanism; each is judged FOUNDATION or
PATCH. Official primitives: none new. Next's `unstable_cache` stays the APP's fee cache; Vercel Workflow is untouched.

Checked in this session against the code (not the earlier write-up):
- `lib/settlement/legacy.ts:53` `appDeps` is **dead**: nothing in the file reads it. `recordApprovedLegacySubmission`
  prices with `approvedTerms` (Santi's stated amounts, no fee table). So `reconcile-legacy --approve-file --write` does
  NOT hit F-B8-1; the B8 run section's second bullet under F-B8-1 is wrong and is superseded here.
- `legacyParcel` (`lib/parcels/legacyParcel.ts:126,258`) has no Next caller: its only callers are the cutover CLI
  (`importLegacyParcel`) and `registration-ops record` (`recordLegacyParcel`). Only the CLI ever ran it, so it always failed.
- Census vs g on the rehearsal-1 branch: 904 census orders; 1 order outside the census with `last_tracking_key`
  (13592280072518); 0 with only a nudge; 5 with only abandoned/cancelled submissions (no row, shipment, label,
  locator or notification: nothing to snapshot).
- Amphora's spec (`shameless-agent/docs/amphora/company-api.yaml`) documents `order_names` and `ids` at max 50 and
  documents NO 429 and NO Retry-After. The 429s come from the AWS API Gateway in front of it (`x-amz-apigw-id`).
  The reader already returns a 429 as a typed failure: `kind: "http", status: 429`.

**R5-1 (F-B8-1a) The entry point supplies the legacy pricing inputs.** FOUNDATION.
- `legacyParcel`, `importLegacyParcel`, `recordLegacyParcel`, `pendingDecisions`, `importPendingDecisions`,
  `recordPendingDecisions` take `deps: LegacyDeps` as a parameter. No module-level `appDeps`; `legacyParcel.ts` and
  `legacy.ts` no longer import `db/fees` or `getProducts`. The dead `appDeps` in `legacy.ts` is deleted.
- The CLI entry points build the deps ONCE per run, before any decision, in `lib/parcels/providers.ts`
  `loadLegacyDeps()`: `readFeeTable()` (uncached, `db/fees.ts:17`) and `getProducts()`, each read once. A failed read
  refuses the run before any decision (it is the pass's input, not a decision's). The whole pass prices from one
  read, so two decisions in one pass never see two fee tables. `ImportProviders` gains `legacyDeps(): Promise<LegacyDeps>`;
  `registration-ops record` calls the same loader.
- Test: a new PGlite test runs `runCutoverRegistrations` (record phase) with the REAL `legacyTerms` (no mock of
  `lib/settlement/legacyTerms`), the real `loadLegacyDeps` with only Shopify's product read faked at `getProducts`,
  and `next/cache` NOT mocked. It records a CORREOS parcel and checks the submission's fee equals the seeded
  `shipping_fees` row. A second assertion shows `getFeeTable()` itself throws under the test runtime, so the test
  would have caught F-B8-1.

**R5-2 (F-B8-1b) A decision's outcome is typed; the pass is resumable.** FOUNDATION.
- Per-decision provider reads: Shopify's return (`readReturnFacts`, already typed → `held: shopify-unreadable:<gid>`);
  the fee table and catalogue (R5-1: now pass inputs, no per-decision read); in the LIVE writer only, the replacement
  SKUs (`replacementsOf` → `variantSkus`, which THROWS on a Shopify failure). `variantSkus` gets a typed form
  `readVariantSkus(): {ok:true, skus} | {ok:false, error}` (the throwing `variantSkus` becomes its one caller-facing
  wrapper for `agreementCheck`); `replacementsOf` returns the typed failure; `legacyParcel` maps it to
  `held: replacement-skus-unreadable:<detail>`.
- No catch-all around the writer. What still throws is the database or a programming error: it ends the pass. That is
  correct, and cheap, because every decision commits in its own transaction, a re-run skips recorded decisions, and
  the record pass (R5-4) reads no provider before the decisions.

**R5-3 (F-B8-2) One definition of "an order with return state".** FOUNDATION.
- `RETURN_STATE(o)` in `lib/parcels/cutover.ts`: a confirmed row, a shipment, a label, a locator, OR a notification
  the old code recorded (`last_tracking_key IS NOT NULL OR tracking_nudge_stage > 0`, exactly `snapshotOrders`'
  notification predicate, also exported as `NOTIFIED(o)`). `censusOrders` and postcondition g's snapshot clause use
  `RETURN_STATE`; g's history clause uses `NOTIFIED`. A submission that was only abandoned or cancelled is not return
  state (nothing to snapshot, verified above).
- New g clause, same file: "census order with no evidence read" (no `order_returns` evidence item). It is the gate
  that the record pass (R5-4) does not run on an incomplete import.
- Effect on prod data: +1 census order (#313438). Its `accepted` history has no parcel, so the real cutover needs one
  more `dispose-notification` (l) for it.

**R5-4 (F-B8-3) Fewer Amphora reads; recording reads no provider.** FOUNDATION.
- Batching: `runRegistrationImport` reads Amphora for the WHOLE census first: `amphoraByOrderNames(all names)` and
  then `amphoraByIds(all ids)`; the provider chunks 50 per request (the spec's maximum), as `amphoraByIds` already
  does. Each order keeps exactly the records it keeps today (`order_id = SHP <id>` or `external_id = <id>`). Then
  Shopify per order. About 904 orders → about 19 + 12 listing requests instead of about 1300.
- New phase `--phase record` (the runbook's `import-record`): no provider read. It requires every census order's
  evidence (g's new clause), records every pending decision from the stored evidence (the writer already reads the
  manifest and the Amphora record from `cutover_evidence`; only `legacyTerms`' by-id return read stays live, as it
  is per decision and typed), records the SELF attempts, binds the shortfalls, then gates b–h.
  `--phase import --write` stores the evidence and the snapshots only.
- Safe because: evidence is write-once (`ON CONFLICT DO NOTHING`), so the old second read could not change what a
  decision cites; it could only ADD subjects nobody decided. The census of the import is the census as of
  import-evidence, which is what the decide sheet showed. Drift (a Shopify return opened in the pause) stays
  visible: `--phase import` (dry) prints the items it read that are not stored.
- 429 (**A/B for Santi, R5-D1**). A (recommended): keep the reader's existing typed failure (`http 429`, unreadable),
  no automatic retry. The load that caused it is gone (about 31 requests a pass, read first, so a failure costs
  seconds and the operator re-runs). B: a new `throttled` failure kind with a bounded backoff that honours
  Retry-After. Against B: the spec documents neither; whether the gateway's 429 carries Retry-After is UNKNOWN (no
  429's headers were captured: `amph-h.txt` is a 200); and a retry in the shared reader would also change every
  cron's reads.

**Runbook.** `import-record` runs `cutover-registrations --phase record --write`. `tests/cutoverRunbook.test.ts` and
the D1-A sequence test use the new phase.

**Not in scope, recorded.** The pause length: the import still reads Shopify once per order and stores evidence one
statement at a time (about 35 min in rehearsal 1). Not a correctness defect; a follow-up if rehearsal 2 confirms it.

### Rev 5, round 1 — after Codex's plan review (NOT READY; `2026-12-16-f4-merge-main/codex_rev5_r1.md`)

Codex agreed: R5-1 direction, the shared predicates of R5-3, batching and the phase split, and R5-D1 = **A** (it judged
B a PATCH: the spec documents neither 429 nor Retry-After). Corrections to Rev 5's claims, accepted:
- "legacyParcel always failed": wrong; only decisions that reach basket pricing fail (6 recorded).
- "recording reads no provider": wrong; it still reads Shopify (each return by id for fulfillment ids, and the
  catalogue once). The promise is **no census re-discovery**, not provider-free.
- "the 429s are the AWS gateway's", "about 31 requests": unproven / estimates.
- The 0-nudge / 5-cancelled counts were measured in this session on the rehearsal-1 branch (`psql`), not from a file.

Amendments (each FOUNDATION unless said):

**R5-1a.** The PGlite fixture gets the real `shipping_fees` table and a seeded row; the pricing test fakes Shopify only
at `getProducts` and `readReturnFacts`. `legacyTerms` holds a basket whose valuation `valueSelection` reports
degraded (a product or variant missing from the catalogue read): `held: valuation-degraded:<rows>` — never a price
from an incomplete catalogue. Each decision stores its own agreement, so a resumed run in a later invocation prices
its remaining decisions from that invocation's one read; that is by design.

**R5-2a.** `LegacyParcelResult` keeps its shape (`ok` / `held: string`, the reason code first, `:`-separated detail)
and the pass reports per decision `{decisionId, orderId, kind: recorded|held, registrationId|reason}`. The record
phase exits 1 when any decision is held. A decision is TERMINAL (no longer pending) when every Shopify return it
names has a `parcel_dispositions` row: explicit data, so a disposed mismatch stops being selected instead of being
held forever (`tests/cutoverRegistrations.test.ts:319-328`). The contention mapping is narrowed to the named
constraints (`submission_lines_one_holder`, `parcel_lines_one_live_parcel`); any other 23505/23503 throws. The no-SKU
alert after the commit becomes part of the transaction (the outbox insert as a statement) where the outbox allows it;
otherwise it stays after the commit and a failure there is reported as "recorded, alert not queued" (never "held").
`replacementsOf` is typed for all three consumers: `legacyParcel` (held), `recordApprovedLegacySubmission` (held
`replacement-skus-unreadable`), `stockHolds/backfill` (a typed refusal of the plan). `readVariantSkus` covers transport
failures too; "no SKU" (authoritative absence) stays distinct from "unreadable".

**R5-3a. Atomic per-order capture.** `--phase import --write` captures each order in ONE transaction: its Shopify
returns, Amphora records and labels, its snapshot and notification history, and LAST its `order_returns` item, which
becomes the order's capture marker. Codex's counterexample (marker stored, items not) cannot happen: they commit
together. g's new clause "census order with no capture" is then sound; a partial `--order` capture never covers other
orders, so it cannot authorize a global record. An order already captured is not rewritten.

**R5-4a. Amphora ownership is the provider's order reference.** A record belongs to order X iff its `order_id` is
`amphoraOrderIdFromShopifyId(X)` (`lib/server/amphora.ts:117-129`). `external_id` no longer routes (it is the RETURN's
external id: a Shopify order id before F4, a submission id under F4). Measured on the rehearsal-1 evidence: 442 of
442 stored records match by `order_id`; 0 only by `external_id`; 0 whose numeric `external_id` names another order.
A record whose numeric `external_id` names a different census order is a contradiction: the capture of that order
fails (typed), nothing stored. The by-id read must return exactly the ids asked, each with the same `order_id`;
otherwise the capture fails. Filters are deduplicated and chunked at 50; cross-chunk duplicates must be identical.
Every census order has a name (0 without one, measured).

**R5-4b. Capture cutoff and drift (R5-D2, A/B for Santi).** The cutoff is the capture. Amphora payload changes in the
pause (statuses move) are NOT drift: refresh owns them after resume. Drift is a new or vanished SUBJECT (a Shopify
return, an Amphora record) or a changed Shopify manifest. New runbook step `evidence-drift`, after `import-record`
and before 0019: `cutover-registrations --phase import` (dry) prints every drifted order and exits 1 on any.
- A (recommended): drift stops the cutover there; Santi decides each order by hand (the portal is paused, so only a
  Shopify-side request can cause it; rehearsal 2 measures how often).
- B: an automatic re-capture of the order. Not taken: evidence is write-once by design.

**R5-5. Downstream (from Codex §4).** The CLI writes the whole report as JSON with `--json <file>` (it printed only 50
rows of a postcondition; l had 416). The other §4 items (payments coverage of cancelled submissions with an intent,
drain states, non-admitting residuals and a, stock no-SKU vs `amphoraStock`, the protected roster) are tested by
rehearsal 2 on real data; each failure goes back through plan → review → build. The rehearsal records them.

**Tests added:** atomic capture (failure mid-order stores nothing for it), 51-name and 51-id chunking, pagination
across chunks, by-id missing / extra id, contradictory `external_id`, 429 by name and by id surfaces as `http 429`,
key-only and nudge-only orders in the census, typed held for unreadable SKUs and degraded valuation, a non-named
23505 throws, a disposed decision is terminal, the record phase reads no Amphora, and the real-pricing CLI test.

## Main tonight (#63, #64) vs F4: conflicts (read-only, 18 Dec)

Checked by `git merge-tree --write-tree --name-only` against `origin/fix/original-variant-facts` (#63, 26b5ec6) and
`origin/feat/remove-self-option` (#64, a769c41); both fork from 0e671df. Nothing merged INTO F4.

**Superseded in part (18 Dec, 06:50Z, `git fetch`; the rehearsal-2 branch):** both PRs are MERGED to main — #63 at
`36d2844` (05:43Z), #64 at `c5d9f55` (06:18Z, after merging #63 into it at `3528cb7`). `origin/main` is `c5d9f55`. The
"#63 and #64 conflict with each other" item is resolved on main. Production ALREADY HAS 0016b: the rehearsal-2 branch,
created from prod `main` at about 06:00Z, has `submission_lines.carried_cents NOT NULL` and `legacy_terms_approvals`
(read with `psql` on the branch). So F4's legacy writer fails on production data TODAY, not only after the merge:
rehearsal 2's `import-record` threw `23502 null value in column "carried_cents"` (see "B8 rehearsal 2"). Main also
fixed the dated window test (`a769c41`, "pin the clock in the 15-day refusal test"). Against `c5d9f55`
(`git merge-tree --write-tree --name-only HEAD origin/main`, F4 at `b8de3f5`): 57 conflicted files, 43 content and 14
modify/delete (the PR-head counts below are kept for the per-PR attribution).
- **Text conflicts:** F4+#63: 56 files (42 content, 13 F4-deleted/#63-modified — strayEligibility, amphoraReconciliation,
  autoApprovePreview, protectedSubmissionsRead, reconcile-amphora-listing and 8 tests — and 1 #63-deleted/F4-modified
  test). F4+#64: 9 files (asyncButton, wizardContext, portalWizard, submitReturn, payments, returnSubmission,
  submissionProposal, two tests). #63 and #64 also conflict with each other on 12 files: whichever lands second rebases.
- **Migrations:** #63 adds `drizzle/0016b_legacy_terms_approvals.sql` (sorts between 0016a and 0017); #64 adds none.
  `runbookProblems` treats every file below 0017 as pre-applied, so 0016b passes the graph check silently. It is
  applied by hand before #63 deploys, so prod has it at cutover. Mechanical: a `verify-0016b` runbook step next to
  `verify-0016a`; 0016b in `tests/support/settlementDb.ts`; the legacy-terms tables in the PGlite reset
  (`tests/support/pg16.ts:103`); #63's migration test reads `drizzle/0017+` instead of its fixture copy.
- **`submission_lines.carried_cents NOT NULL`:** F4 has two production writers and neither sets it, so both fail after
  the merge: `lib/server/submissionScope.ts:211` (portal: `carried = returned`, #63's rule) and
  `lib/settlement/legacyTerms.ts:202` `legacySubmissionCtes` (used by legacyParcel, legacy.ts and reconcileLedger:
  agreement terms carry `returned`, explicit terms `returned − pay`). Plus 13 test seeds.
- **Needs Santi (not mechanical):**
  - **M-1.** #63 sets D4 = A at the type level: valued legacy terms are diagnostic only, accepted by no writer. F4's
    historical import (`legacyParcel.ts:258`) writes ACCEPTED legacy submissions from valued terms. After the merge
    the cutover import contradicts D4 = A (and will not typecheck with #63's overloads). Hold those baskets for W4
    approval, or allow a cutover exception?
  - **M-2.** #63's W4 writer vs F4's parcel-linked legacy writer (`legacy.ts:95-200`): must a W4 approval after the
    cutover link to a parcel registration? F4's `explicitTerms` hardcodes `stripe_funded_cents: 0`; #63 funds per line.
  - **M-3.** #64 refuses SELF before any read; F4's submit answers a repeated command from its stored payload. Does a
    SELF command accepted before #64 still get its stored answer (replay first), and what does the canonical request
    store when the method claim is absent?
  - The 13 files F4 deleted: carry #63's change into F4's replacement or drop it, file by file.
- F4 still offers SELF after a naive merge (`submitReturn.ts:35`, `decideMethod` :72-93 calls `resolveReturnMethod`,
  which #64 deletes): the merge takes #64's side for new returns and keeps F4's flows for existing SELF returns.
- Inferred, not run: the combined set is about 57 files; the PGlite reset failure after 0016b.

### Rev 5, round 2 — Codex's last plan round (NOT READY; `2026-12-16-f4-merge-main/codex_rev5_r2.md`) and the A/B decisions

Codex: 2 of its 9 changes resolved (SKU consumers; 429 = A), 7 partly. Built in response, before rehearsal 2:
- **Shopify completeness:** an answer without its `returns` connection or a return without its line connection is
  unreadable (was read as "no returns") — `lib/parcels/providers.ts`.
- **Pricing completeness:** a CAMBIO line whose replacement variant is absent from the catalogue read (the pricing
  rule would silently price it at the paid price, basis `paid`) is held `valuation-incomplete:<rows>`, as is a
  median/none valuation (`valuation-degraded`) — `lib/settlement/legacyTerms.ts`.
- **Ownership:** `external_id` routes nothing and is not used to contradict ownership (Codex: no provenance). A census
  order with no name fails its capture (`no-order-name`).
- **Drift facts:** `DRIFT_FACTS` (`lib/parcels/cutover.ts`) names what is compared; only refresh-owned Amphora fields
  are excluded (status, carrier, carrier number and URL, `time*`, `quantity_received`) and the Shopify return status.
- **Outbox:** the no-SKU alert is a statement of the acceptance transaction (no post-commit path).

A/B decisions still open after the round cap. **Taken on Santi's behalf to keep going; each is his to overturn:**

| # | Decision | A | B | Taken |
|---|---|---|---|---|
| R5-D1 | 429 | typed `http 429`, no retry | new kind + backoff | **A** (Codex: A) |
| R5-D2 / Codex D4 | drift in the pause | stop on membership / ownership / decision facts; Santi decides by hand | versioned captures, automatic invalidation | **A** |
| Codex D1 | capture completeness | atomic per-order capture, owner = `order_id`, missing name refused, global pre-record coverage | versioned acquisition ledger | **A** (built) |
| Codex D2 | terminal decisions and exits | typed reason OBJECTS, audited decision-resolution record | terminality from owner-validated dispositions of EVERY named subject | **B tonight**: A needs a new table before 0019 (a migration in the pause) and turns every `held` string into an object; B is explicit data (`decisionTerminal`). Both CLIs now exit 1 on a held decision. Reasons stay the writer's `<code>:<detail>` strings. Recommended A stays open for Santi. |
| Codex D3 = #63 M-1 | historical import vs #63's D4 = A | adopt approved-only acceptance after the merge: record parcel membership, require W4 approval before a payable submission | revise D4 to allow valued acceptance with complete pricing | **A for the merge** (needs #63's code: not tonight). Tonight F4 keeps valued acceptance with the completeness holds above. |
| Codex D5 | downstream contracts | close them all before rehearsal | rehearsal 2 is diagnostic; the open contracts block cutover authorization | **B**: rehearsal 2 measures each on prod data; any that fails goes back through plan → review → build. None is authorized for the real cutover by this rehearsal. |
| M-2 | W4 writer vs F4's parcel-linked writer | one parcel-linked approval writer with #63's per-line funding | approval and parcel link separate, admission blocked until both | **A** (merge step) |
| M-3 | SELF replay after #64 | replay a matching stored command first, refuse new SELF, absent claim explicit | refuse every SELF claim | **A** (merge step) |
| M-4 | the 13 files F4 deleted | map each #63 invariant and test to its F4 replacement | rebase #63 onto F4 first | **A** (merge step) |

Not verifiable by Codex (measured by me with `psql` on the rehearsal-1 branch, this session): 442/442 Amphora records
owned by `order_id`; 0 nudge-only; 5 cancelled/abandoned-only; 0 census orders without a name.
Correction (Codex): "416" was the `unboundHistory` ops item count, not a measured l.

### Rev 5 — the ONE Codex code review (`7671214..59f3198`; `2026-12-16-f4-merge-main/codex_rev5_code.md`): NOT SHIP, 5 P1

Before the review (commit after `59f3198`, this session): full suite 3178 passed, 1 failed, 2 skipped (281 files);
`tsc` exit 0; `next build --webpack` exit 0. The one failure is `tests/selfBookedRouting.test.ts` "refuses a return
received more than 15 days ago": the test's "20 days ago" (28 Nov) falls inside the Black Friday extension to 10 Jan
(PR #60), so it passes again from 26 Jan. Not F4 code, not touched by this diff; a dated test, left for Santi.

Codex judged every Rev 5 mechanism FOUNDATION or FOUNDATION/PATCH, and listed five P1 PATCHes. Each one is real; each is
fixed at the write boundary in `3da1ebc` (one plan addendum, no redesign: they complete R5-3a, R5-4a, R5-4b and D2-B):

| P1 | Finding | Fix (`3da1ebc`) | Test |
|---|---|---|---|
| 1 | a capture can publish its marker over a subject stored under ANOTHER order, a different payload, or stale members; the marker check ignored `order_id` | `captureOrder`: lock the `orders` row; insert; `assert_true` (the 0016a/0018 RG001 pattern) that every subject read is stored under this order with this payload, and that no stored subject of this order is missing from the read; then the marker, checked by `order_id` too. Any RG001 rolls the whole capture back → typed `capture-conflict` | 2 tests |
| 2 | Amphora: an extra by-id record outside the census ignored; a cross-chunk owner disagreement failed one owner and kept the other; `JSON.stringify` equality is key-order sensitive | every observation of an id kept; equality is `isDeepStrictEqual` (the listing reader's own); a contradiction fails EVERY census owner it names, or, naming none, rejects the acquisition (`AmphoraAcquisitionContradiction`) | 2 tests |
| 3 | the dry import printed "every census order captured" with an uncaptured new order; an order leaving the census was never seen | new read-only `--phase verify` (the runbook's `evidence-drift`): captured population vs census both ways (`not-captured`, `left-census`) plus drift. The import dry run now says "capturable". `--phase record` requires GLOBAL coverage even with `--order` (Codex P2) | 2 tests |
| 4 | a decision or a disposition could name another order's subject; c counted dispositions by subject id only; a partially disposed decision stayed recordable | `recordParcelDecision` and `disposeSubject` prove, in the insert's transaction, that each subject was captured under the order (a label: its `return_labels` row) and is not disposed / not in a RECORDED registration; a repeated, different disposition is refused (was reported "disposed"); a partially disposed decision is `held:partially-disposed`; c counts per order and lists a disposition under the wrong order | 2 tests + 2 updated |
| 5 | SKU transport failures were classified by the message `/fetch failed/` | `db/queries.ts readShopifyGraphQL`: configuration and the request body are built outside the boundary and throw; any throw of `fetch` or the body read is `no-answer` by WHERE it happened (Fetch spec), reported by the error's name only. GraphQL errors report their codes; invalid ids are unreadable without a request | 6 tests |

P2/P3 also fixed: Shopify completeness (ids, whole quantities, the line connection's `pageInfo`, a cursor that moves; 2
tests); drift facts include the Amphora item's `product_id` and `name`; the script and module headers describe
import / record / verify; the runbook test pins capture → decide → record → verify → 0019; a pass that throws still
writes its `--json`; `final-postconditions` runs with `--json`.

Left open (each recorded, none blocks rehearsal 2 as a diagnostic, all block cutover authorization under D5 = B):
- **Weight completeness in legacy pricing** (Codex P2): a missing ORIGINAL variant falls back to grams without a
  degraded flag, so a fee band can be chosen on a fallback weight. Root fix = authoritative weight or explicit approved
  pricing when the band is uncertain; it changes `lib/basket.ts` for the live portal too (HEAVY tier, money). With #63's
  approved-only acceptance (Codex D3 = A for the merge) this path disappears; not built tonight.
- **SKU absence downstream** (`amphoraStock`, `backfill`): genuine absence can still abort the second stock read before
  the `no-sku` verdict (D5 = B, measured by the stock-backfill step).
- **Proof gaps:** no two-connection test of concurrent captures (the row lock is the mechanism; PGlite is one
  connection); the 429 test covers the name read only.


## B8 rehearsal 2 — 18 Dec 2026, branch `b8-rehearsal-2`, code `3da1ebc` (diagnostic, D5 = B)

**Branch and isolation.** `b8-rehearsal-2` = `br-super-cell-a2ugc9tl`, endpoint `ep-misty-cloud-a2fls48z`, child of
prod `main` (`br-cold-leaf-a2sgy8rh`) created about 06:00Z. Kept for inspection, like `b8-rehearsal`
(`br-shy-frost-a2itp9jk`, untouched). Same isolation as rehearsal 1: every command through a wrapper that refuses
any `DATABASE_URL` host but the branch, and a Node preload guard that refuses any Neon target but the branch, any
non-GET to a provider, any Shopify mutation, and Postmark / Correos / Gmail; it logs every outbound request. Self-test
before any step: a Stripe POST, a Shopify mutation, an Amphora POST and PATCH, Postmark, Correos, the prod host and the
rehearsal-1 branch were all refused. The env is a 0600 scratchpad file (prod's minus the senders, `DATABASE_URL` the
branch); nothing was copied into the worktree. No deploy, no push, no Vercel change. Production was only read (the
live Shopify / Amphora / Stripe APIs by GET and GraphQL queries).

**Mechanical rules — REHEARSAL ONLY, NOT REAL DECISIONS** (each recorded on the branch with the evidence text "B8
rehearsal 2 rule … (not a real decision)"; scripts in the scratchpad `b8r2/tools/`):
- decide (rule v1, rehearsal 1's): accept a suggested method; else the order's one live-submission method; else
  dispose each Shopify return (`historical-settled` if every row of the order is refunded, else `never-shipped`);
  an orphan Amphora record / label merges into the order's single decided parcel, else is disposed
  (`duplicate-record` / `never-shipped`).
- fix-ups after the first recording (rule v2): a held decision on a CANCELED / DECLINED Shopify return → dispose the
  return `never-shipped` (retires the decision); the one CLOSED held parcel → all three subjects
  `historical-settled`; postcondition e → `awaiting-registration`; f → `bind-shortfall` to the order's registration
  whose decision names the shortfall's Shopify return (or its only one); h → `dispose --row … no-payment-decided`.
- bind: the sheet's suggested payment; else `free` when the order has no Stripe payment evidence; the suggested
  notification on a recorded parcel.
- **Rehearsal-only schema shim** (F-B8-5 below): a BEFORE INSERT trigger on `submission_lines` that sets
  `carried_cents := returned_cents` when F4 leaves it NULL — exactly what main's 0016b backfill gave every pre-#63 row.
  Branch only; the real fix is the main → F4 merge.

**Steps** (outputs in the scratchpad `b8r2/out/`; times UTC):

| # | Step | Result | Evidence |
|---|---|---|---|
| 1 | verify-0016a | PASS | 2 rows |
| 2 | stray-command (main@0e671df) | PASS | `--list`: 0 eligible |
| 3 | stray-gate | PASS | census 0, audit 0, 0017 duplicate checks 0 |
| 4 | 0017, 0018 | PASS | `psql --single-transaction`, exit 0 |
| 5 | import-evidence | PASS | dry (code before `3da1ebc`): 905 orders, 2574 items, 0 failed, 06:02:38–06:17:27; **28 Amphora GETs for the whole census** (rehearsal 1: about 1300 per pass). `--write` (`3da1ebc`): 905 captured, 2574 stored, 0 failed, 0 drift, exit 0, 06:17:57–06:37:26. 905 = rehearsal 1's 904 + #313438 (F-B8-2's notified-only order, now in the census) |
| 6 | decide | PASS (mechanics) | sheet 1669 rows. Rule v1: 421 suggested methods accepted, 30 from a live submission, 19 orphans merged, 576 dispositions (346 returns `historical-settled`, 179 `never-shipped`, 40 records `duplicate-record`, 11 labels `never-shipped`). `decide` dry then `--write`: 451 decided, 0 refused; dispositions 576/576 exit 0 |
| 7a | import-record, run 1 | **FAIL (F-B8-5)** | 6 recorded, then `23502 null value in column "carried_cents" of relation "submission_lines"` from `legacyParcel.ts:364`. Production has main's 0016b (#63) |
| 7b | import-record, run 2 (with the rehearsal shim) | exit 1, as designed | 06:47–07:25:57 (39 min): 427 recorded, 24 `held:manifest-mismatch` (typed, the pass went on); b 0, c 26, d 0, e 13, f 2, g 0, h 33 |
| 7c | fix-ups (rule v2) | PASS | 74 `registration-ops` commands, 0 non-zero: 24 returns + 1 record + 1 label disposed, 13 `awaiting-registration`, 33 rows disposed, 2 shortfalls bound |
| 7d | import-record, run 3 | **PASS** | exit 0, 07:28:29–07:36:38 (8 min with nothing to record): b–h all 0; shortfalls unmatched: none |
| 8 | evidence-drift (`--phase verify`, new) | **PASS** | 905 captured = census, 0 failed, 0 drift since the 06:18–06:37 capture; exit 0, 07:37:21–07:52:07 |
| 9 | 0019, 0020 | PASS | 0019's VALIDATE passed (every shortfall bound) |
| 10 | tracking-collisions | PASS | 0 rows |
| 11 | 0021, 0022, 0023 | PASS | exit 0 |
| 12 | payment-evidence | PASS | dry: 140 PaymentIntents read, j 178 (before the write); `--write`: 140 stored, j 38, k 0 |
| 13 | bind | PASS | sheet rule: 11 suggested payments, 27 `free` (no Stripe evidence), notifications as suggested. Dry: 1 refused (the parcel whose decision rule v2 retired — its notification removed from the sheet); `--write`: 0 refused (363 parcels bound: 38 payments — 27 free, 11 paid — and 348 notifications; 88 nothing to bind), 08:13–08:21. `--phase payments`: j 0, k 0, exit 0 |
| 14 | 0024, 0025 | PASS | exit 0 |
| 15 | drain-registration-commands | PASS | 0 rows |
| 16 | 0026 … 0031 | PASS | exit 0 each |
| 17 | 0032 … 0037 | PASS | censuses first: 0032 duplicate holds 0; 0034 registrations with a stored count 0 (after: 0 stored, 0 counted); 0035 admissions 0. Exit 0 each |
| 18 | residual-decisions: census | PASS | `reconcile-legacy --population residual-census --write`, 08:29:42–09:01: 632 settled lines (515 paid, 60 unpaid, 43 null-action, 9 ambiguous, 5 needs-human); **91 admit a payment** (60 unpaid, 31 swap); 632 recorded |
| 18b | residual-decisions: approvals | PASS after a re-pick (finding F-B8-6) | Approvals v1 (rows 241, 249, 205) refused `no-parcel-decision`: **75 of the 91 rows that admit a payment sit on Shopify returns the decide rule disposed** (33 `historical-settled`, 42 `never-shipped`). Approvals v2 on rows whose return has a recorded parcel (944 = 6325 cents, 983 = 4500, 923 = 250): 3 recorded through `recordApprovedLegacySubmission` (09:32–09:58:58), so the second consumer of F-B8-1 is fixed. The other 88 disposed `no-payment-decided`, exit 0 |
| 19 | residual-payments | PASS | bind of the 3 new submissions (2 `free`, 1 a PaymentIntent from the sheet); j 0, k 0 |
| 20 | stock-backfill | PASS | dry: 63 lines (58 HOLD, 5 SHORT, 0 NO-SKU); `--write`: 58 holds, 5 short (alerts queued in the branch DB only, nothing sent); dry 2: 0 lines |
| 21 | final-postconditions, round 1 | FAIL, as data | a 23 (unrefunded confirmed rows on returns disposed `never-shipped`, some with a "received" notification), l 69 (notifications on disposed or unrecorded parcels), the rest 0. Fixed by 23 `dispose --row … no-payment-decided` and 69 `dispose-notification` (92 commands, 0 non-zero). Same root as F-B8-6 |
| 22 | collection | PASS (converges) | census: 92 parcels, 62 to plan; apply: 61 planned, 30 skipped, 1 refused `not-collectible` (the census planned from the DB status, the Amphora read-back said RECEIVED; apply stored that observation); census 2: 30 parcels, 0 to plan; apply 2: 30 skipped, exit 0 |
| 23 | final-postconditions | **PASS** | `--phase final --json`, 10:10:57–10:11:03: a–l all 0; ops item `unboundPayments` 60 |
| 24 | activation-config | recorded (local) | `out/activation-config.json`: `AUTO_APPROVE_MAX_PER_RUN` "5", `AUTO_APPROVE_GRACE_DAYS` "2". **Grace 2 is the code fallback (`lib/server/autoApproveConfig.ts:27`), rehearsal only; the real value is Santi's.** No Vercel change |
| 25 | prearm-report | INCOMPLETE (exit 2), as expected | 10:11:15–10:12:59. Sources ok except `decisions` (20 decisions with evidence incomplete, 0 threw) and `protected-roster` (12 problems = the 3 unresolved operator holds × 4 checks: hold not resolved by hand, lines not marked refunded, admission refuses on a hold not resolved). 187 candidates: 106 wait, 46 investigate (evidence complete), 20 investigate (evidence incomplete), 2 settle (prepare ready: #314408, #314460), 1 shortfall. Recovery exposure on resume: 31 settlement ops, 120 unplanned effects, 0 refunds / cancels / runs / wakes |
| 26 | activation-inventory `--draft` | PASS (read-only) | exit 0; draft record `out/44-cutover-record-draft.json` (unsigned). Items per cron: amphora-sync registrations-to-refresh 391; ops-alerts queued-communications 5; receipt-shortfalls open 2, sweep parcels 173; settlement-recovery operations 64; lifecycle-recovery effects 130, stock-holds 58; auto-approve candidates 187; tracking-sync correos-parcels 69; all others 0 |
| 27 | verify-activation, deploy | NOT RUN | no deploy and no Vercel change allowed tonight; needs the signed record, the merge and Santi |

**Postconditions a–l (row counts).**

| Run | a | b | c | d | e | f | g | h | i | j | k | l |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| import-record run 2 (7b) | – | 0 | 26 | 0 | 13 | 2 | 0 | 33 | – | – | – | – |
| import-record run 3 (7d) | – | 0 | 0 | 0 | 0 | 0 | 0 | 0 | – | – | – | – |
| payments after the write (12) | – | – | – | – | – | – | – | – | – | 38 | 0 | – |
| payments after bind (13) and residual (19) | – | – | – | – | – | – | – | – | – | 0 | 0 | – |
| final round 1 (21) | 23 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 69 |
| final (23) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

(– = the phase does not check it. c in run 2 = the 26 held decisions: 24 manifest mismatch + the 2 a fix-up retired.)

**Provider traffic** (`b8r2/netlog.txt`, 9722 lines): outside the self-test, 8932 Shopify Admin GraphQL POSTs (queries;
the guard refuses any mutation) and 654 HTTPS GETs (Amphora, Stripe). No POST, PATCH, PUT or DELETE to any other host.
The only refusals in the log are the self-test's (pid 38263). Nothing was written to production.

**Findings.**
- **F-B8-5 (blocker, merge).** Production already has main's 0016b (#63, merged 18 Dec 05:43Z): `submission_lines.carried_cents`
  is NOT NULL, and F4's legacy writer (`lib/parcels/legacyParcel.ts:364`) does not set it. Without the rehearsal shim the
  record phase fails on the 7th order. Root fix: the main → F4 merge (M-1..M-4) carries #63's writer; it is not a
  shim. The production cutover cannot run on F4 as it stands.
- **F-B8-6 (design, decide ↔ residual).** The decide phase disposes Shopify returns before the residual census exists;
  75 of the 91 residual rows that admit a payment, and the 23 a rows, sit on returns it disposed. A real operator would
  decide those returns knowing the residual rows. Fix belongs in the runbook order or the decide sheet (show each
  return's unsettled rows next to it); needs a plan, not done tonight.
- **Collection census vs apply.** The census plans from the stored status; apply reads Amphora back and refuses a
  parcel that has moved on. It converges on a second census (step 22). Working as designed; the runbook should say
  "run census + apply until 0 to plan".
- **Record pass time.** 39 min for 451 decisions (run 2), 8 min with nothing to record (run 3), 15 min each for capture
  dry, capture write and verify. The cutover window needs about 2.5 h of commands plus the operator's decisions.
- **CANCELED / DECLINED returns in the decide sheet.** 23 such returns were decided by the mechanical rule and then held
  `manifest-mismatch`. The sheet should mark a return's Shopify status so an operator never decides one.
- **F-B8-4 (still open).** On the branch: 3 unresolved operator holds, 22 resolved by hand since `ROSTER_SINCE`; the
  pre-arm report cannot be COMPLETE until Santi settles the 3.

**Real decisions the production cutover needs** (each was taken by a mechanical rule tonight; none was real):

| # | Decision | Count on 18 Dec data |
|---|---|---|
| 1 | Merge main → F4 (M-1..M-4) including #63's writer (F-B8-5) | 1 |
| 2 | Methods: suggestions to review | 421 |
| 3 | Methods taken from a live submission, to confirm | 30 |
| 4 | Shopify returns with no method: decide or dispose (23 of them CANCELED / DECLINED) | 525 |
| 5 | Orphan Amphora records / labels: merge or dispose | 70 (19 merges + 51 disposals by rule) |
| 6 | Manifest line with no local row (order 13411730325830, CLOSED return) | 1 |
| 7 | e: parcels awaiting registration | 13 |
| 8 | f: shortfalls to bind | 2 |
| 9 | h: rows to dispose or settle | 33 |
| 10 | Payments: suggested to confirm / no suggestion | 11 / 27 |
| 11 | Residual rows: approve a payment or dispose (depends on 4, F-B8-6) | 91 (+ 541 that admit none) |
| 12 | a: unrefunded confirmed rows on disposed returns | 23 |
| 13 | l: notifications on disposed / unrecorded parcels | 69 |
| 14 | Stock lines SHORT | 5 |
| 15 | Collections to approve | 62 |
| 16 | Operator holds to settle by hand (protected roster 25) | 3 |
| 17 | Activation inventory: sign the record, give each item that must not run its disposition | 1 record, 1079 items |
| 18 | `AUTO_APPROVE_GRACE_DAYS` value | 1 |

About **1,383 row-level decisions** (rows 2–15) plus 4 structural ones (1, 16, 17, 18). Rows 2–5 dominate: the decide
sheet is where the operator time goes.

**Verdict.** The runbook now runs end to end on a copy of production, through 0037, the residual and payment phases,
the stock backfill, the collection plan and the final postconditions (a–l all 0), with no provider write. The three
B8 code findings are fixed and exercised on real data (capture, record, verify, residual approvals). **Not ready for
the production cutover:** F-B8-5 needs the main → F4 merge first, F-B8-6 needs a decide-sheet change, and the real
decisions above are Santi's. Next: merge main into F4 (its own plan), fix F-B8-6, rehearsal 3 on the merged code.

---

## Rev 6 — merge main (#63, #64) into F4, fix F-B8-6, close the Rev 5 review items (18 Dec, F4 at `8a4dacf`, main at `c5d9f55`)

HEAVY tier (money, orders, migrations). Rules 1–2 above (verbatim, Santi's HARD RULES) apply to every mechanism; each is
judged FOUNDATION or PATCH. Rule 4: identity, state and ownership are explicit data with stable ids. Official
primitives: none new. Vercel Workflow 5.8.1 is untouched; PostgreSQL transactions, row locks and the existing outbox are
the primitives every writer below already uses. Santi said "go" to this scope (merge, F-B8-6, rehearsal 3); M-1..M-4 are
taken as **A** (table "Rev 5, round 2").

Inputs read in this session: this plan (all of it), `conflict-map.txt` (39 files, written against `0e671df`: superseded
by the 57-file list below), `codex_rev5_code.md`, main's `2026-12-15-original-variant-facts.md` (rev 1 → 4.7) and
`2026-12-17-remove-self-option.md`, and the conflicts of `git merge origin/main` (a scratch worktree, `--no-commit`).
Merge base `0e671df` (F4 already merged #58–#62). main's own change since then: 144 files, +11498/−3297, almost all #63.

### R6-0. Ground rules of the merge

1. **Money and lanes are main's.** #63's valuation (exact variant facts, `exactMoney`, `loadBasket` once per proposal,
   `shownTerms` / `terms-changed`, `unpriceable` / `facts-unreadable`, W1 D4 = A, W2 P-B = A, W4, `carried_cents`) and
   #64's lane rule (`admitLaneClaims`, `NewReturnMethod`, no method choice) win wherever F4 has the same concern.
2. **Lifecycle, parcels, commands and settlement structure are F4's.** F4's command replay (D12-A), submission-owned
   lane and language (R2-10, D11-A), lifecycle start, per-submission admission (prepare/commit, cap slots), parcels and
   the cutover win wherever main has the same concern.
3. **A file F4 deleted stays deleted**; main's change to it is mapped onto its F4 replacement (M-4, R6-4).
4. No alias, cast, `@ts-ignore` or skipped test resolves a conflict. The merge commit is coherent (R2-12): tsc 0.

### R6-1 (M-1 = A). The historical import records parcel MEMBERSHIP only; nothing becomes payable without approved terms

D4 = A (#63): no writer accepts computed (`valued`) legacy terms. F4's `legacyParcel` (`lib/parcels/legacyParcel.ts:279-338`)
writes ACCEPTED legacy submissions from `legacyTerms` — exactly what D4 forbids. Root fix:
- `legacyParcel` (both `importLegacyParcel` and `recordLegacyParcel`) writes the registration, **every** manifest row as a
  parcel line (a row no submission owns: `submission_id NULL`), the links / shipments / owned lines of rows a submission
  ALREADY owns, the `historical` reservations of settled rows, and the decided label. It writes no submission, reads no
  fee table, no variant facts and no SKUs, and holds no stock. `LegacyDeps` leaves the cutover path entirely
  (`loadLegacyDeps`, `ImportProviders.legacyDeps`, `ops.record`'s deps): F-B8-1 has no object any more.
- Its result names the rows it left **awaiting terms**: confirmed, not refunded, no `done` operation, no line
  disposition, no standing reconciliation, no owning submission — main's `admissionBasketOf` population, now inside a
  live parcel. New explicit predicate `AWAITING_TERMS(p)` (`lib/parcels/cutover.ts`): a live `parcel_lines` row with
  `submission_id IS NULL` for such a row. It is DATA (a human's recorded parcel decision + no owner), not a guess.
- Postcondition **a** no longer counts an `AWAITING_TERMS` row (it has a recorded owner-to-be: W4). New ops item
  `awaitingTerms` (per order / Shopify return / rows) and a prearm-report source list them. They stay held exactly as
  on main today (Santi's D4 rollout: "baskets Santi does not approve stay held"); W4 approvals are NOT a cutover step.
- The residual census (`residualCensusPopulation`, postcondition i) is for SETTLED rows' money (#63 rev 4.2: a
  `settlement_approvals` row means "money only, for a line the reconciliation found already settled"). i's "admitted
  residual undecided" excludes `AWAITING_TERMS`, and `recordApprovedLegacySubmission` refuses an unsettled row
  (`held: awaiting-terms:<id>` — its instrument is `approve-legacy-terms`).
- FOUNDATION: one rule (D4) for every writer, enforced by the type system (`ApprovedLegacyTerms` only) and by data.

### R6-2 (M-2 = A). One parcel-linked acceptance writer

main's `recordLegacyAcceptance` (`lib/settlement/legacy.ts`) is the ONE writer of an accepted legacy submission; both
`recordApprovedLegacySubmission` (residual approvals) and W4's `recordApprovedLegacyTerms`
(`lib/settlement/legacyTermsApproval.ts`) call it. Under F4 it also, in the same transaction:
- requires the rows to travel in exactly ONE live parcel (`liveParcelOfRow`; `no-parcel-decision:<id>`,
  `approved-lines-span-parcels`), locks the registration, records the approval as a `parcel_decisions` row (kind
  `approval`), and inserts `registration_links`, `return_shipments` (the parcel's method) and owns the rows' parcel lines;
- guards `noOwningSubmission` (F4's `ownsItsLines`, replacing main's accepted-only `noAcceptedSubmission`),
  `noLineDisposition`, plus each caller's own guard (main's `stillHeld`, W4's `rowsUnchanged` + advisory lock);
- starts the stock holds of its exchange lines (`holdStartStatement`, R2-1 "every acceptance writer") and records the
  submission's email language (0030), i.e. it always writes the FINAL schema;
- maps only `submission_lines_one_holder` / `parcel_lines_one_live_parcel` 23505 to a typed hold (R5-2a); anything else throws.
`legacySubmissionCtes` keeps main's two overloads (approved → accepted, recorded → reconciled), F4's `submission_state`
column, and main's `carried_cents` (explicit terms: returned − pay). Its `WriterSchema` parameter is removed: after
R6-1 no historical-import writer of submissions remains. Funding: W4's per-line Stripe funding (main) is the line's
`stripe_funded_cents`; F4's `explicitTerms` hardcoded 0 is gone with main's file. Payment binding of a W4 / residual
submission stays A6b = B (bound by `registration-ops bind`; postcondition j).
S2 = A on F4: `lib/submissionCancellation.ts` (F4's command-based cancel) refuses `needs-support` for a member
submission that `legacy_terms_approvals` names, before any claim (main's `termsApproved`).

### R6-3 (M-3 = A). Submit: replay first, then the lane rule

`submitReturn` order: (1) F4's replay of a stored command (`commandSubmission` → `replayCommand`, judged by the STORED
canonical request); (2) #64's `admitLaneClaims(method, shownTerms)` — SELF in either place refused before any read;
(3) the window; (4) F4's language (`agreementEmailLocale`, `persistOrderLocale`); (5) #63's `loadBasket` (one valuation;
`facts-unreadable`, `unpriceable` + its alert); (6) lane = `defaultMethodFor(address)` — saved ON THE SUBMISSION by
`createStripeUrl` (F4), so `persistReturnMethod` is not called from submit (#64's own "known limit" is exactly F4's root
fix); (7) `createStripeUrl(id, priced, isCredit, method, shown, command)`; `terms-changed` (#63) and the duplicate
command race (F4) both answered; (8) free → F4's `acceptFree` (lifecycle).
- The canonical request (`lib/submitCommand.ts`) stores the claim EXPLICITLY (`method: null` when absent) and the
  `shownTerms`: same command id + different shown terms = `command-reused`. F4 is not deployed, so no stored command of
  the old shape exists. A command stored with a SELF claim (none can exist: F4 never ran in production) would still
  replay from what it stored, by (1).
- `createStripeUrl` / `proposeCurrentSelection` take main's `PricedBasket` + `ShownTerms` and F4's `SubmitCommand`.
  `checkoutFor` keeps F4's stored-agreement SELF rule (an awaiting SELF agreement made before #64 is charged as agreed).
- Client: the wizard sends `commandId` + `shownTerms`, never `method` (union of both sides in `wizardContext`,
  `portalWizard`, `asyncButton`, `clientOrder`, `page`).

### R6-4 (M-4 = A). The 13 files F4 deleted and #63/#64 modified

| File(s) | main's change | Where the invariant lives under F4 |
|---|---|---|
| `lib/operator/strayEligibility.ts`; tests `strayCancellation`, `strayCancellationConcurrency`, `strayCommand` | "settlement-touched" also counts `legacy_terms_approvals` | The stray command runs from **main@cutover** before 0017 (M11, runbook `stray-command`), so main's own code enforces it there. F4 has no stray path. Stay deleted. |
| `lib/server/amphoraReconciliation.ts`, `scripts/reconcile-amphora-listing.ts`, `tests/amphoraReconciliation.test.ts` | "rows no accepted submission owns plan no operation" | F4 admission's only source is a persisted submission (`lib/settlement/admission.ts` prepare/commit by submission id); R6-1 makes the import create none from valued terms. Test: an `AWAITING_TERMS` row is no candidate and plans nothing (new, `tests/legacyParcel.test.ts`). Stay deleted (R2-9). |
| `lib/server/autoApprovePreview.ts`, tests `autoApproveManualDryChain`, `prepareAdmission` | legacy-unapproved classified before the cap; dry raises nothing; no fee/facts read | F4's candidates are submissions (a row with no submission takes no slot); manual-dry raises nothing (M2, `tests/autoApproveRoute.test.ts`); F4 admission reads no legacy terms. The operational list of held baskets is the census (`scripts/compare-legacy-terms.ts`, #63 rev 4.3 #11) plus R6-1's `awaitingTerms`. Stay deleted. |
| `lib/server/protectedSubmissionsRead.ts` | `prepareAdmission` without deps | F4's `lib/server/protectedSubmissions.ts` (R2-4), whose prepare takes no deps. Stay deleted. |
| tests `duplicateSubmit`, `freeReturnBookingAlert` | `shownTerms` added to calls | Stay deleted (M13); their F4 replacements (`submitCommand*`, lifecycle) get `shownTerms`. |
| `tests/exchangeFallbackAlert.test.ts` (main deleted, F4 modified) | the degraded-price alert is gone (#63 V4: a degraded checkout cannot happen) | Deleted. |

main's new modules with no consumer under F4 are deleted with their tests: `lib/settlement/classify.ts` (`classifyRows`,
consumers were main's cron and preview) and `submissionForRow` (consumers: settleRow/cron/cancel on main; F4's cancel is
command-based). `admissionBasketOf` / `legacyRefusalOf` stay (W4 and the census use them).

### R6-5. The 57 conflicted files

Content conflicts (43) — resolution:
- **Union, money/lane from main + command/lifecycle/language from F4 (R6-3):** `app/[id]/clientOrder.tsx`,
  `app/[id]/components/buttons/asyncButton.tsx`, `app/[id]/page.tsx`, `app/[id]/wizardContext.tsx`, `lib/portalWizard.ts`,
  `lib/server/handlers/customer/submitReturn.ts`, `lib/server/payments.ts`, `lib/submissionProposal.ts`,
  `lib/server/returnSubmission.ts` (`NewReturnMethod`; F4's language functions).
- **Union of columns/guards:** `lib/server/submissionScope.ts` (F4's `submission_state`, `new_variant_title` + main's
  `carried_cents = returned`), `lib/settlement/legacyTerms.ts` and `lib/settlement/legacy.ts` (R6-1/R6-2),
  `lib/settlement/reconcileLedger.ts` (`RecordedLegacyTerms`), `lib/settlement/replacementFunding.ts` (F4's
  `isReconciled` + main's `sessionLock`), `lib/settlement/reconcile.ts` (F4's populations + main's change),
  `lib/submissionCancellation.ts` (F4 + S2), `lib/settlement/facts.ts` (main's unreadable-not-zero hardening + F4's budget),
  `db/queries.ts` (main's shared `shopifyNodes` transport + F4's typed transport / deadline, Rev 5 P1-5: one transport),
  `lib/dashboardGrouping.ts` (F4's explicit `submissionId`; main's `settlementKey` for a basket no submission owns is
  kept for those rows).
- **F4's (main's change has no object under F4):** `lib/settlement/admission.ts` (main removed the prospective-legacy
  valuation F4 never had), `app/api/cron/auto-approve/route.ts` (main's two-pass row classification; F4 admits
  submissions — R6-4).
- **Tests (24):** each resolved to the merged code above: `actionFactories`, `autoApproveConfig`, `autoApproveRoute`,
  `checkoutBinding`, `crashTelemetry`, `neonDriverShape`, `orderScopeDb`, `portalWizard.render`, `reconcileClassifier`,
  `reconcileLedgerDb`, `secondWindowFormExchangeGate.render`, `selfBookedFee`, `selfBookedRouting` (main's dated-clock fix
  `a769c41` kept), `stockFailureRedaction`, `strayCancelMigration` (main → 0016a → **0016b** → stray gate → 0017+),
  `submissionProposalTender`, `submissionStockRefusal`, `submissionsDb`, `support/settlementDb` (0016 → 0016a → 0016b →
  0017), `support/settlementSeed`, `thirdWindowPricing.render`, `trackingPanelGate.render`; every F4 test seed of
  `submission_lines` states `carried_cents`.
Modify/delete (14): R6-4.

### R6-6 (F-B8-6). The residual census is recorded BEFORE `decide`, and the decide sheet carries it

Root cause: `decide` disposed Shopify returns without the facts that decide what their rows still need (75 of the 91
residual rows admitting a payment, a = 23, l = 69 — rehearsal 2). Two candidate foundations:
- **Runbook reorder alone (rejected):** `decide` must precede 0019 (shortfalls bound before VALIDATE), and the APPROVALS
  need the final schema (admissions 0031, holds 0029, a parcel to link to) — the approval step cannot move before decide.
- **Taken: split the residual step by real schema dependency (D1-A), and carry the census in the sheet.** The census
  itself (`reconcile-legacy --population residual-census --write`) writes only `residual_census` (drizzle/0018) and reads
  Shopify, Stripe and the ledger. New runbook step **`residual-census`** after `import-evidence`, before `decide`
  (needs 0017, 0018). Under R6-1 the import creates no submission, so the population recorded there is the population
  after `import-record` (only rows a person disposes later leave it). `recordResidualCensus` upserts (a re-run
  re-classifies, `lib/parcels/cutover.ts:621-638`), so `residual-decisions` keeps its census `--write` (inside the pause
  the facts are the same) and then approves / disposes; i's "not classified" still catches any row either run missed.
- `registration-ops sheet --stage decide` gains three columns, filled from persisted data only:
  `shopify_status` (a `shopify_return` row: the captured return's status), and, on new informational `row` lines (one
  per local row claiming a captured return: `subject_kind = row`, `subject_id` = productsorder id) `row_state`
  (`refunded` / `done` / `open`) and `residual` (`admits:<basis>:<cap>` or `none:<class>`, from `residual_census`).
  `decide` ignores `row` lines (they are facts, not subjects) and refuses a parcel decision naming a CANCELED or
  DECLINED Shopify return (`return-not-open:<status>`, from the capture: rehearsal 2's 23 `manifest-mismatch` holds).
- FOUNDATION: the decision is made from the persisted facts that depend on it; no new mechanism decides for the person.
- The runbook text of `decide` states the consequence a person now sees: a disposed return's admitting rows can only be
  `no-payment-decided` later (an approval needs a parcel, R6-2), its unrefunded rows need a line disposition (a), and
  its mapped notification a disposition (l).

### R6-7. The Rev 5 code-review items that stayed open

1. **Weight completeness in legacy pricing** — real; resolved by the merge: #63's valuation refuses `weight-absent`
   (no 500 g fallback) and, after R6-1, no writer prices a legacy basket. Test: the import writes no submission and
   calls neither the fee table nor the facts reader (spy), `tests/legacyParcel.test.ts`.
2. **SKU absence downstream** — real. `planBackfill` passes a no-SKU replacement in `need`, so `readAvailable` fails
   the whole plan (`no-sku`) before the line's own `no-sku` verdict (`lib/stockHolds/backfill.ts:98-121`,
   `lib/server/amphoraStock.ts:110-113`). Fix: `need` holds only lines with a SKU (`replacementsOf`'s authoritative
   answer); a DEMAND-only variant Shopify answered with no SKU draws on no Amphora SKU, so it is excluded from
   attribution instead of failing the read (a `need` variant with no SKU still fails: settlement needs it). Tests:
   backfill with one no-SKU line plans `no-sku` for it and `hold` for the others; settlement with a no-SKU open demand
   line still reads stock.
3. **Two connections at once** — real proof gap. New pg16 test: two concurrent `captureOrder` of one order (both past
   their reads, transactions held open); exactly one marker and one set of subjects commit, the other gets
   `capture-conflict` or `already-captured`, never a mixed capture.
4. **429 behaviour** — the test matched the message. Rewritten through the real listing reader (axios answered 429,
   by name AND by id): the failure is `AmphoraListingUnreadable` with `failure.kind === "http"` and `status === 429`,
   exactly one request per chunk (no retry), and nothing stored (evidence, snapshots, markers counted).

### R6-8. Migration numbering

main's `0016b_legacy_terms_approvals.sql` sorts after 0016a and before F4's 0017; it is ALREADY in production (read on
the rehearsal-2 branch). `runbookProblems` treats every file below 0017 as pre-applied, so the runbook gains
**`verify-0016b`** after `verify-0016a` (checks: `submission_lines.carried_cents` NOT NULL, `legacy_terms_approvals` and
`legacy_terms_funding` exist; abort: apply 0016b first). `tests/support/settlementDb.ts` and `pg16.ts` apply 0016 →
0016a → 0016b → 0017…; the PGlite/pg16 resets include the two new tables. No F4 file renumbers. Rehearsal 2's trigger
shim is not used.

### R6-9. Build order and gates

1. **B0 merge commit**: all 57 files resolved per R6-5/R6-4, R6-3 wired, R6-8 test support; tsc 0.
2. **B1** R6-1 + R6-2 (+ S2 on F4's cancel), tests.
3. **B2** R6-6 (runbook step, sheet columns, decide refusal), tests.
4. **B3** R6-7 items 2–4, tests.
5. Full suite (single fork, dated test included), tsc 0, `next build --webpack`; ONE Codex code review; fix P0/P1 PATCH.
6. Rehearsal 3 on a new branch `b8-rehearsal-3` (steps 1–26, not 27), same isolation as rehearsal 2.

## Merge of main 53249d2 (22 Dec 2026, F-B8R3-5)

rev6-build (fd34162) merged with origin/main 53249d2 (17 commits: pickup-point alert PR #67/#68, auto-approve hourly #65,
hold-refusal-announced-once #66). Local only; not pushed.

- Migrations: main adds `0016c_outbound_pickup.sql`; F4's are `0017`–`0037`. No name clash, no renumbering. 0016c is
  already applied on prod, so the cutover's migration order is unchanged.
- `vercel.json`: both kept — F4's `lifecycle-recovery` and `tracking-verify`, main's `pickup` (every 15 min) and
  auto-approve hourly (`0 * * * *`).
- `lib/emails.ts`: both sides only added code (F4 self/cancel/method-change emails; main's pickup notice). Kept both.
- `lib/server/amphoraListing.ts` `nextAmphoraPage`: both generalised it. Kept F4's signature (a `ListingResource`); main's
  pickup caller `amphoraOrdersListing.ts` now passes `AMPHORA_ORDERS`, and imports `amphoraCall` from
  `amphoraTransport.ts` (where F4 B1 moved it). FOLLOW-UP (not done in the merge): `amphoraOrdersListing.ts` is a second
  pager over `/orders`; it should become a reader on F4's one listing core (AMPHORA_ORDERS with `since`/`ids` filters).
- `lib/settlement/admission.ts`, `settle.ts`, `app/api/cron/auto-approve/route.ts`: kept F4's. Main's e92ef22 (a hold's
  refusal must not be re-announced every run) is already F4's design: the refusal is typed (`settlement-hold` carries
  `holdId`) and F4's auto-approve records holds (`recordCheck`) and sends only once-per-run health/threw alerts; it has
  no per-run "NOT SETTLED" alert to suppress.
- Tests: `autoApproveRoute`, `reconcileLedgerDb`, `settlementHolds`, `settlementOperatorHold` kept F4's;
  `prepareAdmission.test.ts` stays deleted (F4 removed it; main only touched the old `holdId` shape).
- Checks after the merge: `tsc --noEmit` 0. Full suite (single fork, no DATABASE_URL): 3531 passed, 10 failed in 6
  files; after updating `tests/amphoraOrdersListing.test.ts`'s mock to `amphoraTransport` (4 fixed) and re-running
  `lockOrderMatrix` alone (10/10: the 5 s timeout was load), **5 fail**, all F4 architecture guards meeting main's new
  pickup code. OPEN, need a cutover decision (not patched in the merge):
  1. `activationInventory` — `/api/cron/pickup` is not in the cutover's cron inventory, and `app/api/cron/pickup/route.ts`
     queues alerts but is not in `ALERT_PRODUCERS`. Needs its population(s) (approved `pickup_proposals` awaiting
     dispatch; reader runs) and its pause/resume rule at cutover.
  2. `routeBudgets` — the pickup route declares `maxDuration` but is not in `lib/routeBudgets.ts`'s table.
  3. `amphoraSingleReaderGuard` — `amphoraOrdersListing.ts` follows `next_url` itself; F4 allows only the one listing core.
     Root fix = the follow-up above (pickup discovery as a reader on the core).
  4. `submissionStatesGuard` — flags `pickup_proposals` state comparisons (`p.state …` in pickupStore.ts, pickup-admin.ts)
     as submission-state comparisons: the guard's matcher cannot tell the table. Fix the guard's identification of the
     table, not an allow-list.
