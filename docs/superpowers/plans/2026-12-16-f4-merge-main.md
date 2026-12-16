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
