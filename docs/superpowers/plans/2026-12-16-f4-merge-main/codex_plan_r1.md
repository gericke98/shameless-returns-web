5653:codex
6788:codex
# PHASE A

**Independent assessment completed before opening the coordinator's plan and the three analyst reports.**

The merge is feasible, but it is a HEAVY integration project. The most consequential risks are in admission, provider evidence, recovery and migration sequencing. Resolving Git's conflicts alone will leave several of those risks intact.

## 1. Scope and evidence

| Record | Verified |
|---|---|
| F4 HEAD | `0b60f92` |
| F4 code | `391379f` — the subsequent commit adds seven documentation files |
| Main | `0e671df` |
| Merge base | `688bda890ba8a7b2fd4456657ff57f3b89aa8d96` |
| Conflicts | 39 entries in `docs/superpowers/plans/2026-12-16-f4-merge-main/conflict-map.txt:1–39` |
| Main PRs | #58 `e9aa7ec8`, #59 `2e2e9bef`, #60 `b1d7f191`, #61 `24b509ee`, #62 `0e671dfb` |

I independently checked the merge base, histories, diffs and overlapping changes using `/usr/bin/git`.

**Evidence limitations**

- I did not use `gh pr view` because that requires network access, which you prohibited. Only #61 and #62 added dedicated plan documents in the inspected main range. For #58–60 I used the merge records, code, migration comments and tests.
- `.claude/skills/` does not exist in this worktree. I inspected the locally available official Vercel Workflow skill. `node_modules/workflow/docs/` and `node_modules/next/dist/docs/` are absent. I could not independently inspect those bundled reference manuals offline.
- I used the read-only `merge-tree --trivial-merge` inspection and the recorded conflict map. I did not execute `merge-tree --write-tree`, which can write Git objects.
- I did not execute tests, install dependencies, access production configuration, query databases or contact providers. Runtime outcomes below are predictions from static evidence. The plan and report readings were targeted inspections, not exhaustive line-by-line verification of all historical documents.

**Citation convention:** `H` means this worktree's F4 code, `M` means `origin/main`, and `D` means `origin/docs/f4-return-lifecycle`.

## 2. Official primitives

| Mechanism | Judgment |
|---|---|
| Vercel Workflow `start`, `getRun`, `resumeHook`, persisted effects and recovery | **FOUNDATION.** Preserve F4's existing implementation. `H lib/lifecycle/run.ts:13–29,68–99,174`, `H drizzle/0017_return_lifecycle.sql:4–15`. |
| Next.js `cookies()`, `headers()`, locale negotiation and dictionaries | **FOUNDATION.** Reuse #61's implementation. `M lib/i18n/server.ts:17–43`, `M docs/superpowers/plans/2026-12-08-portal-locales.md:8–29`. |
| Amphora's cursor contract, Axios cancellation and Zod validation | **FOUNDATION.** Extend the existing complete reader. `M lib/server/amphoraListing.ts:9–25,180–183,347–425`. |
| PostgreSQL ownership constraints, transactions and compare-and-set | **FOUNDATION.** These enforce business invariants independently of workflow execution. `H drizzle/0017_return_lifecycle.sql:17–30`, `H lib/settlement/ledger.ts:417–454`. |
| Deep Agents, LangGraph, LangChain, LangSmith | No suitable primitive for this particular merge. The application already has an authoritative transactional ledger and a durable workflow runtime. Introducing an additional agent runtime would create competing ownership. |

## 3. Findings by PR

### #58 — Cancel stray submissions

**Main intent — FOUNDATION.** An accepted submission that never acquired its Shopify return identity can continue holding lines. The operator command establishes provider evidence, verifies eligibility, records operator identity and performs a guarded cancellation.

Evidence: `M lib/operator/strayEligibility.ts:1–15`, `M lib/operator/strayCancellation.ts:145–165,225–266`, `M drizzle/0016a_submission_cancel_audit.sql:1–17,32–46`.

**F4 already addresses future occurrences.** It distinguishes processing, accepted and failed. Shopify's open request is explicitly rejected, and an operator can release a failed submission under locks.

Evidence: `H lib/lifecycle/providers/shopifyReturn.ts:312–326`, `H lib/lifecycle/effects.ts:486`, `H lib/submissionStates.ts:62–85`, `H lib/parcels/ops.ts:524–563`.

**Remaining risk:** historical accepted submissions already exist under main's semantics. The new state model cannot retroactively establish what happened to them. F4's one-holder constraint requires a clean historical population before migration.

Evidence: `H drizzle/0017_return_lifecycle.sql:17–30,93–95`.

**Resolution**

- **FOUNDATION:** retain `0016a`, run the historical cleanup from pinned main during the write barrier and verify its postconditions.
- **FOUNDATION:** retain F4's audited failed-state release.
- **PATCH:** carry the old accepted-state cancellation writer into F4 or automatically reinterpret accepted submissions as failed.
- **PATCH:** remove the migration compatibility test without equivalent replacement coverage.

The last point follows directly from `M scripts/cancel-stray-submission.ts:49–51`, which explicitly requires retaining the migration and its test.

### #59 — Auto-approve every six hours

**FOUNDATION.** Preserve main's schedule and F4's complete cron set.

`M vercel.json:18–21`, `H vercel.json:2–34`.

| Cron | Required merged schedule |
|---|---|
| amphora-sync | `*/15 * * * *` |
| ops-alerts | `*/15 * * * *` |
| receipt-shortfalls | `*/15 * * * *` |
| settlement-recovery | `*/15 * * * *` |
| lifecycle-recovery | `*/15 * * * *` |
| auto-approve | `0 1,7,13,19 * * *` |
| tracking-sync | `0 8 * * *` |
| tracking-verify | `0 */2 * * *` |

The throughput unit changes. Main caps lines, while F4 intends to cap newly admitted submissions. F4 orders candidates by least recently checked submission, then stable submission ID.

Evidence: `M app/api/cron/auto-approve/route.ts:196–243`, `H lib/settlement/ledger.ts:1463–1494`.

There is a separate cap-accounting defect discussed under M14.

### #60 — Fifteen-day return window

**FOUNDATION.** Main establishes one calendar-based policy using the latest delivery of all live fulfillments, Europe/Madrid dates and the published Black Friday extension.

Evidence: `M lib/returnWindow.ts:17–26,38–67,77–106`, `M db/queries.ts:291–335`.

| F4 entry point | Required behavior | Judgment |
|---|---|---|
| Lookup | Apply the window after ordinary validation. Preserve existing-return access. | FOUNDATION — `M lib/server/handlers/lookup.ts:72,95–109` |
| New submit | Check before locale persistence, proposal creation, booking or charging. | FOUNDATION — `M lib/server/handlers/customer/submitReturn.ts:169–178` |
| Existing command replay | Answer from the persisted agreement. Do not apply a new window check. | FOUNDATION — `H lib/server/handlers/customer/submitReturn.ts:140–182` |
| Paid checkout completion | Continue the existing agreement after deadline. | FOUNDATION — `H lib/server/checkoutSettlement.ts:155–230` |
| Change-method preview and execution | Preserve the existing submission's commercial eligibility rules. | FOUNDATION — `H lib/methodChange/request.ts:304–340,401–440`, `eligibility.ts:45–75` |
| Cancellation | Keep available under cancellation eligibility after expiry. | FOUNDATION — `H lib/cancelEligibility.ts:15–17,74–84` |
| Gateway GET, command retrieval, fencing and collection confirmation | Existing-return management remains available. | FOUNDATION — `H docs/api/returns-gateway.md:3–10,37–68,91–122` |

**Two issues requiring explicit treatment**

1. Main's `hasPortalReturn` accepts any submission record. F4 explicitly distinguishes abandoned and superseded proposals. Decide whether those alone establish continuing portal access. Reuse the state matrix if they should be excluded. `M db/repository.ts:30–35`, `H lib/submissionStates.ts:14–24,65–99`.
2. F4's replay is not entirely independent of current facts. It recomputes the requested lane using today's order, basket and fee table. A changed fee or routing policy can produce `command-reused` for the original request. This is an existing F4 weakness exposed by the promise of replay after expiry. `H lib/server/handlers/customer/submitReturn.ts:63–82,155–169`.

The first is a policy decision. The second requires explicit persisted request identity if replay is meant to be immutable. Deriving the identity of the original request from current commercial facts is **PATCH**.

### #61 — Portal locales and customer communications

**FOUNDATION.** Preserve distinct `PortalLocale` and `EmailLocale` types. Portal languages are ES, EN, DE, IT, NL and FR. Customer emails remain ES/EN. An ES portal produces ES email, and the other five portal locales produce EN email.

Evidence: `M lib/i18n/index.ts:10–30,62–69`.

#### Every active delivery path

| Path | Required resolution | Evidence |
|---|---|---|
| Correos label | Frozen `EmailLocale` | `H lib/lifecycle/providers/notify.ts:128–133` |
| Amphora instructions | Same | `H notify.ts:133–135` |
| SELF instructions | Same | `H notify.ts:135–137` |
| SELF reminder | Same | `H notify.ts:137–139` |
| Tracking rejected | Same | `H notify.ts:139–141` |
| Tracking confirmed | Same | `H notify.ts:141–143` |
| Cancellation | Same | `H notify.ts:143–145` |
| Method-change payment link | Same | `H notify.ts:145–147` |
| Collection arranging | Same | `H notify.ts:147–148` |
| Tracking milestones and incidents | `EmailLocale` in parcel request and renderer | `H lib/lifecycle/providers/parcelNotify.ts:62–75,168,230–231` |
| Collection booked | Same | `H parcelNotify.ts:71–75` |
| Operator label resend | `readEmailLocale(order.locale)` | `H lib/server/shipping.ts:291–309` |
| Original checkout | Preserve main's clean rename | `H lib/server/payments.ts:123–124`, `M lib/server/payments.ts:96–98` |
| Change-method checkout | Explicitly port the rename | `H lib/methodChange/payment.ts:37,71` |

The two lifecycle request builders must read the stored email language and freeze it into the request at preparation. `H notify.ts:187,298–302`, `H parcelNotify.ts:168,230–231`.

#### Every customer page

| Page | Required resolution |
|---|---|
| Root layout | Main's request resolution, HTML `lang` and translation prevention. `M app/layout.tsx:22–35`. |
| Lookup | Main's negotiated locale. `M app/page.tsx:36`. |
| Order wizard | Main's locale resolution with F4's access and submission behavior. `M app/[id]/page.tsx:78`, `H app/[id]/page.tsx:65–84,119–131`. |
| Success | F4's submission-state rendering with main's negotiated portal locale. `H app/success/page.tsx:24–49,66–125`. |
| Error boundary | Preserve locale-provider behavior and define the global fallback separately. `H app/global-error.tsx:9`, `H tests/errorBoundaryLocale.render.test.tsx:21`. |

F4's success page calls email-module helpers for dates and SELF instructions. Those helpers currently accept the former two-language `Locale`. Passing `emailLocale(portalLocale)` would display English on German, Italian, Dutch and French pages.

That is **PATCH**. Move shared customer copy into typed dictionaries and use `Intl` for portal dates. Preserve the email builders' restrictive language type.

Evidence: `H lib/emails.ts:588–633,703–746`, `H lib/i18n/es.ts:184,192–206,226`.

**Additional ownership concern:** `orders.locale` is mutable and best-effort. A subsequent submission on the same order can change the language used by an earlier submission's next notification. A failed locale write can leave a prior valid language in place. This is an inferred consequence of the current ownership model, not a demonstrated production incident.

Evidence: `H lib/server/returnSubmission.ts:13–34`, `H lib/server/handlers/customer/submitReturn.ts:184–197`, `H lib/lifecycle/providers/notify.ts:187`.

### #62 — Complete Amphora listing and settlement safety

#### A. Pagination

The assertion that F4 stops at page one is incorrect.

F4 follows `next_url` for both returns and orders. The weakness is that it cannot prove the listing was complete and structurally valid.

Evidence: `H lib/server/amphora.ts:56–100,198–215,459–475`.

| Mechanism | Judgment |
|---|---|
| Existing F4 pagination | **PATCH if retained unchanged.** Missing arrays can become empty results, and termination is insufficiently validated. |
| Main's required `next_url`, explicit null termination, record validation, id-based duplicate agreement, restricted cursor and deadline | **FOUNDATION.** `M lib/server/amphoraListing.ts:158–183,275–295,347–425`. |
| Shared typed pagination with resource-specific `/returns` and `/orders` contracts | **FOUNDATION.** Main's current path validation is fixed to `/returns` at `M amphoraListing.ts:275–295`. |
| Matching a provider record by whichever appears first | **PATCH.** The provider must return exactly one qualifying identity, or the result must remain ambiguous. |

**All F4 readers that require the shared contract**

- Create reconciliation and adoption — `H lib/lifecycle/providers/amphoraCreate.ts:134–147`.
- Approval reconciliation — `H lib/lifecycle/providers/amphoraApprove.ts:52,178`.
- Registration refresh — `H lib/parcels/refresh.ts:159–178`.
- Receipt evidence — `H lib/parcels/receipt.ts:437–440`.
- Method change — `H lib/methodChange/request.ts:288–291`.
- Parcel census — `H lib/parcels/providers.ts:74–77`.
- Historical ID backfill — `H lib/server/backfillAmphoraReturnIds.ts:113–124`.
- Collection census — `H scripts/collection.ts:100–105`.
- Reservation reconciliation — `H lib/lifecycle/providers/amphoraReserve.ts:95–106`.
- Reservation release — `H lib/lifecycle/providers/amphoraReserveRelease.ts:43`.
- Hold observation — `H lib/stockHolds/observe.ts:188–217`.

A complete listing still permits two different provider IDs carrying the same `external_id` or reservation correlation value. F4 currently calls `.find()` for creation and `[found]` for reservation reconciliation. Its stock observer already recognizes multiple records as a failure.

Evidence: `H lib/lifecycle/providers/amphoraCreate.ts:136–138`, `H lib/lifecycle/providers/amphoraReserve.ts:35,97`, `H lib/stockHolds/observe.ts:205–212`.

This is a money-and-orders blocker under the stable-identity rule.

#### B. Auto-approve execution modes

| Mode | Required F4 contract |
|---|---|
| Manual dry | Live read-only evidence, real admission decisions, no mutation, no effects, no customer or operator email, including failures. |
| Unarmed | Live observation of readiness and provider health, operational refusal reporting, no admission or settlement. |
| Armed | Actual refresh, admission, guarded execution, reporting and recovery using F4's authoritative records. |

Main distinguishes these explicitly. F4 currently combines the first two into `dry`.

Evidence: `M app/api/cron/auto-approve/route.ts:38–46,71–78,156–174`, `H app/api/cron/auto-approve/route.ts:86–117`.

**Verified defects in today's F4 dry behavior**

- Skips Amphora refresh entirely. `H lib/settlement/autoApprove.ts:79–93`.
- Uses stored facts without the armed observation outcome. `H lib/settlement/autoApprove.ts:190–209`.
- Counts a successful gate as admission. `H lib/settlement/autoApprove.ts:214–220`.
- Can send an alert from a candidate exception or provider failure. `H lib/settlement/autoApprove.ts:124–146`, `H app/api/cron/auto-approve/route.ts:109–117`.

**FOUNDATION:** separate pure evidence evaluation, admission preparation and transactional commit, then use the same decision model for dry and armed.

**PATCH:** calling a gate-only report an admission preview, or adding a dry boolean around individual writes.

#### C. Stock failures

Main introduces structured failures and removes raw error messages from downstream decisions. F4 adds budget semantics and stock reservations.

Evidence: `M lib/stockCoverage.ts:18–86`, `H lib/server/amphoraStock.ts:42–99`, `H lib/settlement/stockGate.ts:37–56`.

The required contract is a closed failure union including budget exhaustion. A failure's typed fields must drive decisions. `stockFailureReason()` is suitable for presentation.

| Consumer | Current issue |
|---|---|
| Admission | Reads `coverage.reason`. `H lib/settlement/admission.ts:279–280`. |
| Settlement dispatch | Reads `coverage.reason`. `H lib/settlement/run.ts:171`. |
| Line stock coverage | Reads `read.reason`. `H lib/settlement/stockGate.ts:90`. |
| Stock hold backfill | Reads `read.reason` and `verdict.reason`. `H lib/stockHolds/backfill.ts:91,111`. |
| Stock mock | Main returns abundant stock when `world.failure` is unset. Old `reason` assignments no longer inject failures. `M tests/support/amphoraStockMock.ts:13–32`. |
| Budget tests | Assert the old value directly. `H tests/amphoraStockBudget.test.ts:44,51`. |

**FOUNDATION:** port the structured contract through all consumers and preserve F4's own-hold adjustment and earlier-demand accounting.

**PATCH:** convert arbitrary provider messages to strings and use prefixes or textual parsing to determine the business outcome.

#### D. Receipt evidence

A completed count with `items: []` currently returns an empty counted map.

`H lib/parcels/receipt.ts:148–160`.

That can falsely classify missing evidence as zero supply. Return a typed unreadable observation. Preserve genuinely counted zero quantities.

Main's strict schema also rejects missing items and allows nullable `product_id`, while F4's existing read type declares `product_id?: string`. Resolve this at the read boundary.

Evidence: `M lib/server/amphoraListing.ts:146–151,158–175`, `H lib/server/amphora.ts:125–132`.

## 4. Resolution of all 39 conflicts

All recommendations below are **FOUNDATION** when implemented with the stated ownership and evidence rules. The file numbering follows the recorded conflict map.

| # | File | Resolution and evidence |
|---:|---|---|
| 1 | `.gitignore` | Combine reconciliation and Workflow-generated exclusions. H:46–50, M:46–48. |
| 2 | `app/[id]/components/buttons/asyncButton.tsx` | Combine F4 command handling and main's two window refusals. H:38–48,99; M:86–87. |
| 3 | `app/api/cron/auto-approve/route.ts` | F4 runner with explicit three modes, shared config, zero manual effects. H:77–117; M:71–78,156–174. |
| 4 | `app/api/cron/tracking-sync/route.ts` | Keep F4 lifecycle dispatch. H:17–20,42–52. |
| 5 | `app/success/page.tsx` | F4 states plus negotiated six-language presentation. H:66–125; M:23. |
| 6 | `db/queries.ts` | Preserve F4 reads, add delivery query, retire unused unsettled order walker with its guard permission. H:105–117; M:291–335. |
| 7 | `lib/amphoraReturnMatch.ts` | Keep deleted. Registration identity replaces order matching. H `lib/parcels/refresh.ts:159–178`. |
| 8 | `lib/autoApproveGate.ts` | Keep F4 registration facts and gate. Replace reason-based classification with structured decisions. H:46–67,241–260. |
| 9 | `lib/emails.ts` | F4 builders, explicit email type, shared dictionary content for portal helpers. H:588–633,703–746. |
| 10 | `lib/receiptShortfall.ts` | Keep deleted. Port evidence behavior into `lib/parcels/receipt.ts:148–160`. |
| 11 | `lib/server/amphora.ts` | Combine transport options with F4 writes. Replace both custom pagers. H:21–49,78–100,459–475; M:35–62. |
| 12 | `lib/server/amphoraReturn.ts` | Keep deleted. F4 lifecycle owns provider creation. H `amphoraCreate.ts:134–147`. |
| 13 | `lib/server/amphoraStatusSync.ts` | Keep deleted. Existing registration refresh and parcel notifications own it. H `refresh.ts:159–178`, `parcelNotify.ts:71–75`. |
| 14 | `lib/server/amphoraStock.ts` | Typed failures, F4 budget and variant identity. H:42–111; M:43–98. |
| 15 | `lib/server/handlers/admin/selfTrackingReview.ts` | Keep F4's decisions and effect ownership. H:26–63. |
| 16 | `lib/server/handlers/customer/cancelReturn.ts` | Keep F4 cancellation commands and lifecycle email. H:16–24,121–130. |
| 17 | `lib/server/handlers/customer/submitReturn.ts` | Replay first, window second, writes third. H:172–197; M:169–178. |
| 18 | `lib/server/receiptShortfallSweep.ts` | Keep F4 registration sweep, preserve provider failure reporting and correct budget. H:78–109,128–139,193–221. |
| 19 | `lib/server/returnSubmission.ts` | Keep F4's narrow writer, use main's portal-to-email mapping. H:13–34; M:55–60. |
| 20 | `lib/server/selfBookedReturn.ts` | Keep deleted. H `notify.ts:135–141`. |
| 21 | `lib/server/selfReturnSweep.ts` | Keep deleted. H `tracking-sync/route.ts:17–20,42–52`. |
| 22 | `lib/server/shipping.ts` | Preserve F4 label resend using `EmailLocale`. H:221–225,291–309. |
| 23 | `lib/settlement/admission.ts` | F4 authorization and commit, extract shared preparation. H:145–222,267–305. |
| 24 | `lib/settlement/legacy.ts` | Keep F4 explicit legacy ownership, parcel and stock-hold creation. H:30–45,95–229. |
| 25 | `lib/settlement/legacyTerms.ts` | Retain F4 frozen return method and ownership predicates. H:30–45,136–184. |
| 26 | `lib/settlement/settle.ts` | Combine shared readiness with F4 budget, release and admission result. H:58–115; M `readiness.ts:40–73`. |
| 27 | `package-lock.json` | Regenerate v2 from combined manifest, verify both sections and F4 versions. H:41,13762,22520; M:1598–1610,3828,4947,7814. |
| 28 | `scripts/watch-amphora-carriers.ts` | Keep deleted. Remove only its tests from the mixed script test file. M `tests/amphoraScripts.test.ts:96–121`. |
| 29 | `tests/autoApproveRoute.test.ts` | Rebuild on F4 runner, port main's modes, capacity, failure and reporting assertions. M:714–1042. |
| 30 | `tests/duplicateSubmit.test.ts` | Keep deleted. Move applicable delivery/replay cases to command tests. M:53,74; H `submitCommand.test.ts:56–58`. |
| 31 | `tests/freeReturnBookingAlert.test.ts` | Keep deleted. Cover free intent and effect failure in lifecycle integration. M:68,92; H `lifecycleIntent.integration.test.ts:179,223`. |
| 32 | `tests/receiptShortfall.test.ts` | Keep deleted. Move empty/malformed evidence cases to registration count tests. M:124; H `receipt.ts:148–160`. |
| 33 | `tests/receiptShortfallSweep.test.ts` | Keep F4 suite and add paged provider failures. H:217–246; M:348–370. |
| 34 | `tests/selfBookedRouting.test.ts` | Combine F4 command fixtures, delivery refusal cases and locale headers. H:52,92; M:235–274. |
| 35 | `tests/selfBookedTracking.test.ts` | Keep deleted. Cover active tracking paths through F4. M:78; H `lib/selfTracking.ts:257–272`. |
| 36 | `tests/settlementHolds.test.ts` | Preserve F4 assertions and migrate stock failure world. H:197,348–364. |
| 37 | `tests/submissionStockRefusal.test.ts` | Preserve refusal semantics and typed transport failure. H:84; M:83–84. |
| 38 | `tests/successPage.test.ts` | Combine F4 submission state fixtures and negotiated German case. H:15; M:117–136. |
| 39 | `tests/support/settlementDb.ts` | Insert `0016a` between `0016` and `0017`; retain F4 migrations. H:33–56; M:36. |

## 5. Clean merges that require intervention

These are distinct from Git conflicts.

| Severity | File or group | Finding |
|---|---|---|
| P0 | `lib/server/autoApprovePreview.ts`, `amphoraReconciliation.ts`, `protectedSubmissionsRead.ts` | Depend on superseded matching, evidence and preparation APIs. M:15–24,20–40,8–11 respectively. |
| P0 | `lib/settlement/ledger.ts` | Main's preview execution eligibility is narrower than F4's effective authority. M:166–174; H:417–436. |
| P0 | `lib/server/replacementOrder.ts` | Main's typed root evidence becomes bypassed by F4's generic catch. M:107–118; H `admission.ts:236–241`. |
| P0 | `lib/stockHolds/backfill.ts` | Old reason fields invalidate diagnostic data. H:91,111. |
| P0 | `lib/operator/strayCancellation.ts`, command and CLI | Historical command becomes a second incompatible state writer. M:225–266. |
| P1 | `app/api/cron/receipt-shortfalls/route.ts` | Main's listing exception cannot represent F4's per-registration returned failures. H:23–30; H sweep:128–130,193–195. |
| P1 | `lib/lifecycle/providers/notify.ts`, `parcelNotify.ts`, `lib/methodChange/payment.ts` | Removed locale API remains referenced. H:31,116,187;34,62,168;37,71. |
| P1 | `lib/i18n/{de,it,nl,fr}.ts` | Main dictionaries cannot contain F4-only keys. H `es.ts:184,192–206,226`. |
| P1 | `tests/support/fakeProviders.ts` | No delivery-query response, and returned Amphora listing records omit required fields. H:81–142,198–207,276–283. |
| P1 | `tests/amphoraPagination.test.ts` | Imports the obsolete pager signature and supplies incomplete records. H:18–21,57–58. |
| P1 | `tests/support/amphoraStockMock.ts` | Old stock worlds can silently produce plentiful inventory. M:13–32. |
| P1 | `tests/amphoraStockBudget.test.ts` | Old failure assertions. H:44,51. |
| P1 | `tests/frozenColumnsGuard.test.ts` | Removal of the unsettled-order reader leaves a stale reader permission. H:23,199–202. |
| P1 | `tests/submitCommand.test.ts`, `submitCommandRaces.test.ts` | Missing delivery mock. H:56–58,61–63. |
| P1 | `tests/methodChangeSuccess.test.ts` | Missing request headers. H:25–27; M `lib/i18n/server.ts:40–43`. |
| P1 | `tests/strayCancelMigration.test.ts` | Assumes `0016` is the final migration and uses copied F4 fixtures. M:33–43,119–132. |
| P2 | `tests/persistOrderLocale.test.ts` | References superseded creation modules. M:20–23. |
| P2 | `scripts/amphora-request-pickup.ts` | Keep its clean migration to the validated reader. M:232–235. |

---

# PHASE B

I opened the coordinator's plan and analyst reports after recording the independent findings.

In this section `P` means `docs/superpowers/plans/2026-12-16-f4-merge-main.md`. `G62`, `G61` and `G58` refer to its three analyst reports.

## 6. Decision-by-decision review

| Decision | Judgment | Review |
|---|---|---|
| **M1** | **CHANGE — FOUNDATION design, PATCH remaining** | One resource-aware paging core is correct. Add explicit identity cardinality, read/write schemas, caller deadlines and a separate transport dependency. `P:38–44`, `H amphoraReserve.ts:35,97`, `H amphoraCreate.ts:136–138`, `M amphoraListing.ts:24,275–295`. |
| **M2** | **CHANGE — FOUNDATION design** | Three modes are correct. Specify the actual read and write capabilities of each mode. Manual must exclude every alert path and all refresh mutations. Unarmed must establish live health. `P:46–51`, `H autoApprove.ts:79–93,124–146,214–245`. |
| **M3** | **CHANGE — A is FOUNDATION, B is PATCH** | Choose A and extend the split upstream through observation and receipt coverage. Admission alone cannot give parity when dry skips fresh facts. `P:53–55`, `H autoApprove.ts:79–93,190–209`, `H admission.ts:202–222`. |
| **M4** | **CHANGE — PATCH as specified** | `holdOf` alone cannot satisfy `judgeProtection`. Require independent roster equality, expected hold ownership, manual resolution, refunded lines and the actual prepared admission refusal. `P:57–60`, `M protectedSubmissions.ts:108–159`. |
| **M5** | **CHANGE — FOUNDATION with gaps** | Keep F4 money ownership and main's typed stock failures. Also retain typed payment-root evidence, eliminate textual decision parsing, and make admission commit results explicit. `P:62–70`, `H admission.ts:236–241,279–305`, `M replacementOrder.ts:107–118`. |
| **M6** | **AGREE — FOUNDATION** | Completed empty manifests are unreadable. Include a missing-items boundary test and explicit counted-zero control. `P:72`, `H receipt.ts:148–160`, `M amphoraListing.ts:146–175`. |
| **M7** | **CHANGE — FOUNDATION deletion, PATCH coverage loss** | Remove obsolete implementations. Retain F4 equivalents for source completeness, protected evidence, redaction, cap reporting and failure visibility. Remove unused ledger decorations and stale guard permissions. `P:74–80`, `G62:334–346`, `H frozenColumnsGuard.test.ts:199–202`. |
| **M8** | **CHANGE — FOUNDATION type boundary** | Include label resend, both Stripe paths, request freezing and explicit language ownership. The order-level best-effort write cannot guarantee per-submission language. `P:82–87`, `G61:49–63`, `H returnSubmission.ts:25–34`. |
| **M9** | **AGREE — FOUNDATION** | Six-language success rendering and shared SELF copy are correct. Require approval and preserve language-specific date and money formatting. `P:89–94`, `H app/success/page.tsx:82–125`, `G61:161–187`. |
| **M10** | **CHANGE — FOUNDATION placement** | Replay before window is correct. Explicitly settle discarded-proposal access and replay request equivalence. Keep existing cancellation, change and gateway obligations available. `P:96–102`, `M db/repository.ts:30–35`, `H submitReturn.ts:155–169`. |
| **M11** | **CHANGE — FOUNDATION strategy, incomplete gate** | Use #58 on pinned main before `0017`. Require list, per-order dry/write evidence, postconditions and duplicate-holder checks. Preserve migration compatibility coverage. `P:104–110`, `M cancel-stray-submission.ts:29–51`, `H 0017:24–30`. |
| **M12** | **AGREE — FOUNDATION** | Regenerate the v2 lock from the merged manifest. Check direct and transitive closure and unchanged F4 versions. `P:112`, `G61:144–157`, `H package.json:48,60,70–72`. |
| **M13** | **CHANGE — PATCH if limited to listed tests** | Add integration provider fixtures, stale guards, budget failures, mixed script tests, migration compatibility, dry parity and post-commit cap cases. `P:114–125`, `H fakeProviders.ts:81–142,198–207`, `H amphoraPagination.test.ts:18–21`. |
| **M14** | **CHANGE — PATCH as specified** | A lower temporary cap cannot correct counting based on post-execution line statuses. Count successful admissions at commit. Use explicit capacity units and reconcile recovery separately. `P:127–129`, `H autoApprove.ts:220–237`, `H settle.ts:47–55,88–130`. |

## 7. What the plan missed

### P0-1 — The proposed migration sequence has a circular dependency

**Verified.**

The coordinator lists `0017 → 0029` inside the pause, but the actual registration cutover has a dependency that sequence cannot satisfy as documented.

| Record | Requirement |
|---|---|
| `H scripts/cutover-registrations.ts:2–19` | Run after `0018`, before `0019`. |
| `H drizzle/0019_parcel_registrations_validate.sql:1–6` | Registration cutover must have exited successfully before validation. |
| `H drizzle/0020_customer_paths_and_observation.sql:6,32` | Runs after `0019`, adds `payment_id`. |
| `H drizzle/0023_submission_payments.sql:24` | Creates `submission_payments`. |
| `H lib/parcels/cutover.ts:662–682` | Current cutover checks `payment_id` and `submission_payments`. |
| `H lib/parcels/cutover.ts:741,786–788` | Executes all postconditions and operational reads unconditionally. |

**Inferred outcome:** on a database migrated through `0018`, the current registration script encounters missing payment schema. Both dry and write paths reach those checks.

This is a direct cutover blocker.

**FOUNDATION fix:** explicitly separate registration binding and validation from payment ownership and payment-relation validation according to their real schema dependencies. Establish a tested sequence with complete postconditions at each boundary.

**PATCH:** catch undefined-table errors, detect columns dynamically, suppress checks or run a historical script against partially migrated current code without proving compatibility.

### P0-2 — Admission counting can exceed the configured cap

**Verified.**

F4 checks capacity before processing a candidate. After settlement, it increments the count only if at least one returned line does not have a `held:` status.

`H lib/settlement/autoApprove.ts:114–126,220–237`.

But admission can commit before settlement dispatch. A rejected operation can subsequently produce `held:rejected:*`, and an exception after admission can enter the catch without incrementing the count.

`H lib/settlement/settle.ts:47–55,88–115,122–130`, `H lib/settlement/autoApprove.ts:124–146`.

**Inferred outcome:** a cap of five can admit more than five submissions. The exact excess depends on execution outcomes.

**FOUNDATION fix:** provide a typed admission result with submission ID, admitted line IDs, operation IDs and committed disposition. Count the successful admission immediately, before dispatch. Handle uncertain commit outcomes by authoritative ledger reconciliation.

Do not derive admission from final line status strings.

### P0-3 — A manual dry admission preview still lacks fresh observation parity

M3 proposes splitting admission. That is necessary and insufficient.

Armed F4 first refreshes registration facts and starts recorded parcel effects, then reads coverage and stored facts. Existing dry mode skips refresh altogether.

`H lib/settlement/autoApprove.ts:79–93`.

Admission independently reads receipt coverage from stored records.

`H lib/settlement/admission.ts:202–222`.

The registration observer currently combines provider reads with `writeFacts`.

`H lib/parcels/refresh.ts:159–178`.

**Inferred outcome:** a freshly received parcel can appear ineligible in dry mode, while armed execution observes the receipt and settles. The reverse can also occur.

**FOUNDATION fix:** separate provider evidence and deterministic observation decisions from their persistence. Feed dry preparation the projected facts and coverage from that same decision. Armed execution must retain fact-version authorization and transactional revalidation.

Report distinctly:

- Evidence obtained or incomplete.
- Gate verdict.
- Admission preparation verdict.
- Prospective operations, amounts and currencies.
- Capacity consumed or not reached.
- Commit-dependent uncertainty.

The original #62 plan explicitly preserves evidence completeness and distinguishes forecast reachability. `M docs/superpowers/plans/2026-12-14-amphora-complete-listing.md:133–171`.

### P0-4 — The protected roster check is weaker than the original invariant

The assertion in M5 that F4 checks `holdOf` first is incorrect.

F4 checks state, cancellation holder, method-change holder and collection ask before it reads the hold.

`H lib/settlement/admission.ts:149–165`.

Main's `judgeProtection` requires the actual expected hold, manual resolution, refunded lines and an admission refusal on exactly that hold.

`M lib/server/protectedSubmissions.ts:108–159`.

Looking up a hold independently and presenting it as the admission decision would manufacture evidence.

**FOUNDATION fix:**

1. Obtain the authoritative roster independently using the cutoff and operator cause from `M protectedSubmissionsRead.ts:18–32`.
2. Compare full submission and hold IDs against the supplied protected population.
3. Read the actual hold, submission and line evidence.
4. Call M3's real preparation with those lines.
5. Fail the gate on unresolved, missing, unexpected, wrong-hold, mismatched or incomplete evidence.

A different earlier refusal must be reported honestly. It does not prove the expected hold would have stopped admission.

### P0-5 — Recovery can execute money and orders while auto-approve is disabled

The cutover checklist ends with arming auto-approve. That does not describe the actual execution boundary.

`H app/api/cron/settlement-recovery/route.ts:9–18` explicitly states that recovery is gated only by the cron secret. It finishes already-admitted operations and processes refund obligations and cancellation commands.

`H lib/settlement/recovery.ts:95–118`.

Stock-hold backfill similarly creates work subsequently sent by lifecycle recovery.

`H scripts/backfill-stock-holds.ts:3–5`.

**Inferred outcome:** resuming the application before reconciliation finishes can activate outstanding effects, even with `AUTO_APPROVE_ENABLED=false`.

**FOUNDATION fix:** establish the write barrier and activation sequence for every writer. Inventory outstanding settlement operations, refund obligations, cancellation commands, lifecycle effects and reserve requests before releasing their execution authority.

Use the existing durable ownership and recovery mechanisms. No additional temporary application flag is justified.

### P0-6 — Provider correlation is still ambiguous after complete pagination

Main deduplicates identical copies of the same provider ID and refuses inconsistent duplicate records.

`M lib/server/amphoraListing.ts:394–413`.

That does not establish uniqueness of the integration's correlation key.

F4 creation reconciliation accepts the first matching `external_id`. Reservation reconciliation accepts the first matching generated reservation reference.

`H lib/lifecycle/providers/amphoraCreate.ts:134–138`, `H lib/lifecycle/providers/amphoraReserve.ts:35,95–100`.

The stock observer already rejects multiple matching provider records.

`H lib/stockHolds/observe.ts:205–212`.

**FOUNDATION fix:** define one explicit reconciliation result per effect.

- Zero matches after a complete read.
- Exactly one matching provider ID.
- Multiple distinct provider IDs carrying the same correlation.
- Incomplete provider evidence.

The latter two must never confirm ownership or authorize release. Persist the authoritative provider ID against the effect or hold.

Selecting the first match is specifically forbidden by the hard rules.

### P1-1 — Listing failures can disappear inside registration-level handling

The plan removes main's receipt-shortfall listing exception branch. That is reasonable because the integration model changed. The failure-reporting obligation remains.

F4 catches provider exceptions and returns `unreadable` per registration. The shortfall sweep catches them again and increments `report.failed`. The cron route returns the report normally.

Evidence: `H lib/parcels/refresh.ts:162–170`, `H lib/server/receiptShortfallSweep.ts:128–130,193–195`, `H app/api/cron/receipt-shortfalls/route.ts:23–30`.

The existing Amphora sync and auto-approve paths distinguish total failure using `every` or equivalent counts.

`H app/api/cron/amphora-sync/route.ts:123–129`, `H lib/settlement/autoApprove.ts:79–83`.

A partially failed batch can therefore remain operationally inconspicuous.

**FOUNDATION:** retain typed failure information through aggregation. Report complete, partial and unreadable outcomes, with affected registration IDs, provider, failure kind and actual work committed. Keep operational alerting durable and truthful.

Main's old statement that nothing was opened or resolved would be inaccurate after a partial F4 sweep.

### P1-2 — The proposed deadline adapter conflates two budgets

`G62:70–75` proposes converting `timeout?.()` into a listing deadline.

F4's `Budget.call()` represents the timeout for **one external request**, limited to 10 seconds.

`H lib/budget.ts:14,27–40`.

Main's reader instead uses a total listing deadline for pagination.

`M lib/server/amphoraListing.ts:213–216,347–358`.

These are different contracts. Also, F4's receipt sweep allocates 120 seconds of refresh work under a cron route declaring 60 seconds.

`H lib/server/receiptShortfallSweep.ts:78,96`, `H app/api/cron/receipt-shortfalls/route.ts:15`.

**FOUNDATION:** carry an overall deadline and derive each request's bounded timeout from the remaining overall budget. Preserve the distinction between budget exhaustion and provider unreadability. Ensure the route leaves time for reporting and durable commits.

### P1-3 — The plan leaves an existing retry and reason-string state machine in place

F4's admission currently retries a lost admission sequence race:

`H lib/settlement/admission.ts:147–148,281–288,302–310`.

F4's gate also infers domain classifications from serialized held strings:

`H lib/autoApproveGate.ts:241–260`.

These explicitly conflict with the hard rules applied to this review.

**FOUNDATION:** use typed prepare outcomes, explicit ownership/version conflicts, and a single guarded commit. Return contention as structured data. Let a separately authorized future scheduled evaluation read the current state.

**PATCH:** preserve a second opportunistic admission attempt or recover domain identity by parsing a reason string.

### P1-4 — M7 drops reporting capabilities that still matter

The order-based reconciliation engine is obsolete. The following purposes remain valid under F4:

- Complete evidence for admission.
- Distinction between a proved-invalid payment root and a read failure.
- Existing operations and recovery exposure.
- Honest capacity reachability.
- Structured stock failure redaction.
- Stable correlation between preview, admission and ledger.

`M docs/superpowers/plans/2026-12-14-amphora-complete-listing.md:133–171`.

In particular, main adds `readPaymentRoot`, while F4 catches all root-resolution errors into `root-unresolvable`.

`M lib/server/replacementOrder.ts:107–118`, `H lib/settlement/admission.ts:236–241`.

The refusal can remain commercially identical while the report distinguishes incomplete evidence from a proved-invalid relationship.

The analyst itself recommends an F4 reconciliation covering candidates, stored versus fresh facts, and protected submissions. `G62:135–146`. M4 covers only the protected portion.

### P1-5 — Collection cutover is absent from the execution checklist

F4 includes an explicit collection census and approved apply operation for already registered parcels.

`H scripts/collection.ts:22–34,100–125`.

It reads existing collection notices and dispositions and can start new effect dispatches.

The coordinator lists a live approve-without-carrier check but does not list the existing population's collection census and approved application.

`P:137–148`.

**FOUNDATION:** include census, review, explicit approvals, application and postconditions at the correct activation boundary. Verify that prior notices and current booking state remain consistent.

### P1-6 — The proposed implementation order cannot meet its own compilation gate

`P:133–135` requires a mechanical merge with zero TypeScript errors before M1, M2, M3, M6, M8, M9 and M13.

That order conflicts with the known API changes:

- Main removes `Locale` and `readLocale`. `M lib/i18n/index.ts:10–30`.
- F4 still imports those names in lifecycle providers and payment code.
- Main adds a reader depending on exported transport controls. `M lib/server/amphoraListing.ts:24,354–358`.
- F4's existing pager tests import the obsolete API. `H tests/amphoraPagination.test.ts:18–21`.
- Main's stock types require changes to F4 callers and mocks.

**FOUNDATION:** make the initial merge commit internally coherent, containing all mandatory type and dependency migrations. Then introduce independently reviewable changes with passing gates.

Do not add temporary locale aliases, permissive casts, disabled tests or duplicate implementations to obtain a green intermediate commit.

### P1-7 — Test coverage remains incomplete

The following tests should be explicitly added to M13.

| Test | Missing proof |
|---|---|
| `tests/lifecycleIntent.integration.test.ts` and `tests/support/fakeProviders.ts` | Real new-submit delivery query and valid Amphora listing documents. H:179,190–191;81–142,198–207,276–283. |
| `tests/amphoraPagination.test.ts` | New API signature and complete schema fixtures. H:18–21,57–58. |
| `tests/amphoraStockBudget.test.ts` | Typed exhaustion at both provider boundaries. H:44,51. |
| `tests/frozenColumnsGuard.test.ts` | Remove obsolete read permission along with the reader. H:199–202. |
| `tests/amphoraScripts.test.ts` | Remove watcher coverage while preserving pickup coverage. M:96–121. |
| `tests/receiptShortfallsRoute.test.ts` | Replace obsolete exception-only tests with partial and total registration-read failures. M:72–85. |
| `tests/strayCancelMigration.test.ts` | Real ordered migrations through `0029`, audit constraints, rollback and failed release. M:64–132. |
| `tests/stockFailureRedaction.test.ts` | Preserve redaction assertions through F4 preparation, holds, operation reporting and backfill. M:161–165. |
| Auto-approve integration | Same frozen evidence through dry and armed paths, disagreement between stored and refreshed evidence, zero manual side effects, and capacity after rejection or throw. H `autoApprove.ts:79–93,124–146,214–237`. |
| Cutover integration | Execute the exact documented migration and operator-script sequence against an isolated representative database. H `cutover.ts:662–682,741,786–788`. |

The analyst's `G61:193–196` notes the lifecycle test's unrealistic `Accept-Language` mock but overlooks the more direct dependency on the new Shopify delivery query. The fake provider throws for unexpected queries at `H tests/support/fakeProviders.ts:142`.

### P2 — Corrections to analyst assumptions

1. **F4's listing already paginates.** The brief's page-one claim is disproved by `H lib/server/amphora.ts:78–100,459–475`. G62 correctly identifies this.
2. **Two suspected duplicate-filter problems already have set construction.** `H lib/parcels/cutover.ts:119–123` and `H lib/server/backfillAmphoraReturnIds.ts:115–124` explicitly deduplicate IDs. `G62:81–86` overstates this risk.
3. **The production cap is unverified in this review.** `P:127` says 25, while `G58:185` and `G62:349` refer to a remembered 5. Treat the coordinator's more recent observation as reported evidence only. Do not infer current deployment configuration from either value.
4. **The shared `amphoraCall` proposal needs a dependency boundary.** Main's listing imports `amphoraCall` from `amphora.ts`. Putting listing adapters directly back into that same module creates a circular dependency unless transport is separated. `M lib/server/amphoraListing.ts:24`, `H lib/server/amphora.ts:21–36`.

## 8. Recommendations for Santi

### S-A — Choose A, with expanded scope

**FOUNDATION.**

Approve the shared observation, preparation and commit design. Include live read-only evidence, receipt coverage, actual admission decisions, existing recovery exposure and typed incompleteness.

The proposed admission-only split is too narrow. Option B leaves the operator without the evidence needed to validate a money-moving cutover.

`P:53–55`, `H lib/settlement/autoApprove.ts:79–93,214–220`.

### S-B — Approve drafting, require approval before release

**FOUNDATION.**

Draft the twelve F4 keys and SELF instructions for DE, IT, NL and FR. Include the rendered success states and dates in the approval package. Preserve ES/EN transactional copy and verify the language mapping through real notification request preparation.

No English placeholders or silent fallback for supported portal languages.

`P:89–94`, `H lib/i18n/es.ts:184,192–206,226`, `M docs/superpowers/plans/2026-12-08-portal-locales.md:23–29`.

### S-C — No new window check for change-method

**FOUNDATION.**

The agreement already exists. Changing its shipping method should remain subject to payment, movement, registration, ownership and collection eligibility.

Preserve the 15-day check at new agreement creation. Apply the existing agreement policy equally to cancellation, payment completion, gateway reads and collection confirmation.

`H lib/methodChange/eligibility.ts:45–75`, `H lib/methodChange/request.ts:304–340,401–440`, `M lib/server/handlers/lookup.ts:95–109`.

For an existing command resumed after expiry, the stored original request must define replay equivalence.

---

# VERDICT NOT READY

The plan has the right broad architecture. It still contains mechanisms that fail the hard rules, and its documented migration sequence has an unresolved dependency cycle.

## Required changes

1. **Resolve the registration/payment migration dependency cycle** and prove the complete cutover sequence against an isolated representative database.
2. **Count actual committed admissions** independently of operation execution, rejection, exceptions and recovery.
3. **Expand M3-A through observation and receipt evidence**, including capability-separated manual dry execution and live unarmed health reporting.
4. **Restore full protected-submission verification** using independent roster equality, exact hold IDs, refunded lines and real admission preparation.
5. **Define the activation barrier for every writer**, including settlement recovery, refund recovery, cancellation, lifecycle and stock reservations.
6. **Require unambiguous provider identity** for both return creation and reservation reconciliation. Eliminate first-match acceptance.
7. **Implement the shared paginated transport with explicit resource contracts**, caller identity, validated read types, total deadlines and per-request timeouts.
8. **Preserve typed failures end to end**, including stock, payment-root evidence, registration failures and admission contention. Remove retry-based and textual domain decisions from the touched admission path.
9. **Retain receipt-sweep and sync failure visibility**, including partial failures, and reconcile runtime budgets.
10. **Complete historical cleanup and collection cutover gates.** Preserve migration compatibility tests against actual migrations.
11. **Make replay and language ownership explicit.** Decide discarded-proposal portal access and whether delayed notifications must preserve the individual submission's language.
12. **Correct the merge sequencing and expand M13**, including actual integration provider fixtures, stale guard cleanup, redaction, parity and post-commit capacity tests.
13. **Verify all eight crons, the merged dependency graph and deployment configuration** before activation. A reduced cap may be an approved operating limit, but it cannot substitute for correct capacity enforcement.

## Files opened:

The following inventory identifies the files inspected through direct reads, Git content searches, diffs and targeted excerpts. Brace notation groups individual filenames under a common directory. Deleted paths were inspected through Git history or change records where applicable.

**Skills and planning records**

- `/Users/santiagogerickeparga/.agents/skills/workflow/SKILL.md`
- `docs/api/returns-gateway.md`
- `docs/superpowers/plans/2026-11-24-foundation-plan.md`
- `docs/superpowers/plans/2026-12-16-f4-merge-main.md`
- `docs/superpowers/plans/2026-12-16-f4-merge-main/{merge-base,brief.md,conflict-map.txt,g58-60.md,g61.md,g62.md}`
- `M docs/superpowers/plans/2026-12-08-portal-locales.md`
- `M docs/superpowers/plans/2026-12-14-amphora-complete-listing.md`
- `D docs/superpowers/plans/2026-11-27-f4-return-lifecycle-plan.md`
- `D docs/superpowers/plans/2026-12-01-f4-1-t7-recovery-plan.md`
- `D docs/superpowers/plans/2026-12-01-f4-1-t9-fix-plan.md`
- `D docs/superpowers/plans/2026-12-02-f4-3-plan.md`
- `D docs/superpowers/plans/2026-12-02-f4-4a-registrations-plan.md`
- `D docs/superpowers/plans/2026-12-03-f4-2-3-plan.md`
- `D docs/superpowers/plans/2026-12-06-amphora-service-truth-plan.md`
- `D docs/superpowers/plans/2026-12-06-exchange-reservation-plan.md`

**Configuration and application**

- `.gitignore`, `package.json`, `package-lock.json`, `vercel.json`
- `app/{layout.tsx,page.tsx,global-error.tsx,dashboard/layout.tsx}`
- `app/[id]/page.tsx`
- `app/[id]/components/{buttons/asyncButton,deliveryAddressFields,productLineClient,secondWindowForm}.tsx`
- `app/[id]/components/summary/{summary,summaryLine,summaryShipping}.tsx`
- `app/[id]/windows/{lastWindow,secondWindow,thirdWindow}.tsx`
- `app/success/{page,successRefresh}.tsx`
- `app/api/cron/{amphora-sync,auto-approve,receipt-shortfalls,settlement-recovery,tracking-sync}/route.ts`
- `app/api/returns/[submissionId]/change-method/route.ts`
- `app/api/webhooks/stripe/route.ts`
- `db/{queries,repository,schema}.ts`

**Migrations**

- `M drizzle/0016a_submission_cancel_audit.sql`
- `drizzle/0017_return_lifecycle.sql`
- `drizzle/0018_parcel_registrations.sql`
- `drizzle/0019_parcel_registrations_validate.sql`
- `drizzle/0020_customer_paths_and_observation.sql`
- `drizzle/0023_submission_payments.sql`
- `drizzle/0024_payment_refunds.sql`
- `drizzle/0025_method_changes.sql`
- `drizzle/0026_cancel_commands_and_collection.sql`
- `drizzle/0027_collection_requests.sql`
- `drizzle/0028_gateway_key_fences.sql`
- `drizzle/0029_amphora_stock_holds.sql`

**Domain and integration code**

- `lib/{auth,autoApproveGate,budget,callAction,cancelEligibility,carriers,emails,orderAccess,orderSession,replacementOrigin,returnWindow,selfTracking,stockCoverage,submissionProposal,submissionStates}.ts`
- `lib/i18n/{index,server,es}.ts`
- `lib/cancellation/commands.ts`
- `lib/collection/cutover.ts`
- `lib/lifecycle/{effects,recovery,run}.ts`
- `lib/lifecycle/providers/{amphoraApprove,amphoraCreate,amphoraReserve,amphoraReserveRelease,config,notify,parcelNotify,shopifyReturn}.ts`
- `lib/methodChange/{eligibility,payment,request,states}.ts`
- `lib/operator/{strayCancellation,strayEligibility}.ts`
- `lib/parcels/{cutover,ops,providers,receipt,refresh}.ts`
- `lib/server/{actions,amphora,amphoraListing,amphoraReconciliation,amphoraStock,autoApproveConfig,autoApprovePreview,backfillAmphoraReturnIds,checkoutSettlement,gatewayReturns,opsAlert,orderScope,payments,postmark,protectedSubmissions,protectedSubmissionsRead,receiptShortfallSweep,replacementOrder,returnSubmission,safeError,selfReturnEmails,serviceEnv,shipping}.ts`
- `lib/server/handlers/{lookup,setLocale}.ts`
- `lib/server/handlers/admin/selfTrackingReview.ts`
- `lib/server/handlers/customer/{cancelReturn,submitReturn}.ts`
- `lib/settlement/{admission,autoApprove,evidence,holdRelease,holdResolution,ledger,legacy,legacyTerms,plan,readiness,recovery,run,settle,stockGate}.ts`
- `lib/stockHolds/{backfill,observe,outcomes,release,start}.ts`

**Scripts**

- `scripts/{amphora-request-pickup,backfill-stock-holds,cancel-stray-submission,collection,cutover-registrations,reconcile-amphora-listing,registration-ops,release-hold-drafts,resolve-hold,resolve-stock-hold,watch-amphora-carriers}.ts`

**Tests and fixtures**

- `tests/{actionFactories,amphoraPagination,amphoraReconciliation,amphoraReturnsListing,amphoraScripts,amphoraStock,amphoraStockBudget,autoApproveManualDryChain,autoApproveRoute,checkoutBinding,crashTelemetry,duplicateSubmit,exchangeFallbackAlert,freeReturnBookingAlert,frozenColumnsGuard,i18n,lifecycleIntent.integration,lookupOrder,methodChangeSuccess,orderAccess,orderScopeDb,persistOrderLocale,pr
- `tests/errorBoundaryLocale.render.test.tsx`
- `tests/support/{amphoraStockMock,fakeProviders,settlementDb}.ts`

**Read-only review completed. No edits, commits, installations, network requests or database commands were performed.**
tokens used
153,823
