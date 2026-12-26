# F4 go-live rehearsal 7 — report

- Code: `~/Proyectos/1_Shameless/wt-f4-build`, branch `rev6-build`. Product code unchanged (run on ef90249 + decision-file commits only).
  `stray-command` ran from `origin/main@53249d2` in a temporary detached worktree, since removed.
- Database: Neon branch `b8-rehearsal-7` (`br-noisy-unit-a2usmis1`, endpoint `ep-young-cell-a2jvlw0m`), kept.
- Run: 2026-12-26. Pause clock T0 = 15:08:17Z; last step ended 18:51:52Z. `AUTO_APPROVE_GRACE_DAYS=0`, `AUTO_APPROVE_MAX_PER_RUN=5`.
- Outputs: `r7/out/<step>.txt`, timings `r7/out/steps.tsv`, kit `r7/kit/`, netlog `r7/netlog.txt`.

## Verdict: NOT READY — business decisions only; the mechanics are READY

- Every runbook step that may run in a rehearsal ran and passed: migrations 0017–0037, every header census 0, evidence-drift no drift,
  **final postconditions a–n all 0** ("all final postconditions hold"), **pre-arm COMPLETE**, activation inventory draft produced.
- No code refused anything for a wrong reason. No failed gate.
- It is NOT READY only because the run passed with **two rehearsal stand-ins** that the rule does not decide (see "Decisions for Santi"):
  11 received rows whose payment is unproven (EUR 533.25, defaulted to no-payment) and one stand-in carrier observation (#36886).
  The collection approval (44 entries) is also Santi's, as on the real day.
- NOT RUN (outside rehearsal bounds): verify-activation, deploy, activation-inventory-final, resume.

## Step 1 — decision files (committed locally)

Commits on `rev6-build`: `7025f37` (decision files), `91d82b3` (row 1059 after the Correos read), `08aa709` (#312495 free),
plus the report commit. Files in `docs/cutover/decisions/` (no customer names, emails or addresses):

| File | Content |
|---|---|
| rows.csv | 170 row decisions with stable decision ids (D1 rows keep their 20 Dec ids) |
| subjects.csv | 44 subject decisions |
| payments.csv | 11 `free` submissions, Stripe-checked |
| rules.csv | each rehearsal-6 rule: kept as decision, replaced, or for Santi, with counts |
| for-santi.csv | what the rule does not decide, with amounts |

Item by item (evidence read live 26 Dec: Shopify queries, Amphora GETs, Stripe GETs, prod read-only):
1/2. 22 unpaid rows: 8 paid-outside citing the line's Shopify refund (941/942 Refund 1178759725382; 944/945 1183664406854; 946 1178520617286;
   1074 1176504009030; 1129 1177015812422; 1203 1190961774918); 14 no-payment (no Amphora receipt, no refund). 31 swap rows no-payment.
   All 66 previously blocked returns are CLOSED live; the 29 closed on 26 Dec are disposed closed-without-refund.
3. S1=B: all four SHP records are shadows with no carrier number and **every row of their return is already paid** →
   historical-settled carrying the return: #311523 (Refund 1173278490950), #311886 (4 refunds 20–22 Sep), #311977 (exchange order #312144
   FULFILLED, delivered), #312495 (3 PayPal refunds 9 Nov). The goods travelled in the RET record / label, which became the parcel.
4. #313322: R1 DECLINED → declined-request. Parcel A = R2 + SHP 13586756698438 + label 199 (PQAZXT9800007540128110Z, received 4 Dec, paid by hand
   EUR 17.80, Refund 1196314755398). Parcel B = R3 + RET 179753581883117280 (external_id = submission ab3d72e4) + label 262 (PQAZXT9800008170128110Z,
   received 23 Dec, refunded EUR 57.95). #36886: SHP 12413064249670 carries both returns (its items are both returns' SKUs); returns closed
   26 Dec; SHP CAI 080370000050847078 TRAVELLING since 8 Nov 2025, nothing received → closing it needs a person's observation (Santi item).
5. 13411730325830 (#312246) root cause: the customer selected only row 1197 (row 1196 `changed=false, confirmed=false`, no return linkage), but
   our app's returnCreate on 5 Oct put both order lines into R1, and Amphora's SHP lists both SKUs (the main-era over-declaration). Amphora received
   only 20252901 (row 1197, exchanged: #312633 FULFILLED) and 0 of 20240800. The extra line was never sent, never paid → under the rule R1, the SHP
   and label 87 are historical-settled (the writer verified R1's only row is settled). No production data was changed.
6. The 10 legacy submissions are free: none of the 103 Stripe checkout sessions created since 25 Oct names their order; no session id or
   PaymentIntent stored; `stripe_charge_cents` 0 (fee deducted from the payout). Same evidence closed r6's j item (#312495 submission 18c361c3).
7. Notification histories: bound to the one recorded parcel the sheet suggests, else the parcel whose carrier number equals the order's recorded
   locator (the number the legacy emails tracked). 397 by suggestion + 28 by locator (all 24 r6 one-registration orders included); 44 orders
   with no live registration at all → unbindable. 0 left.
8/9/10. See rules.csv: RR-ACCEPT/HS/NOROWS/CANC/DECL/GROUP/HS-PHYS/ROSTER/L/BIND kept as decisions (facts, no money); D1=B replaced by explicit rows
   (12 paid-outside citing the line refund, 11 no-payment on the 29 closed returns, 990 paid-outside, 949/1135/1136/1181/1059 not received);
   RR-H: 22 with payment evidence decided, 11 unproven → Santi; #310761 `aged-out` kept (only outcome compatible with Santi's closed-return-parcel);
   F-R5-1 live registrations kept (no money, not in stock-hold or collection plans); RR-COLLECT → Santi.

## Final postconditions (step 25)

| a | b | c | d | e | f | g | h | i | j | k | l | m | n |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

(r6: c 88, i 53, j 1, l 39.) Second residual census 7b3916b8: 518 rows, **0 admit a payment**.

## Pre-arm (step 27b, COMPLETE)

- 8/8 sources ok; protected roster 26 operator holds, 0 problems.
- 144 candidates decided: 90 wait, 37 investigate, 1 shortfall, 16 settle (all refused by a hold settled by hand). Reach under cap 5: 0.
- Outstanding operations 33 (the unresolved reconciliation records, none runnable).
- Exposure on resume: 85 unplanned effects = 41 stock-hold reserves + 44 collection asks → 85 Amphora writes on the first lifecycle pass (by design, D5-A).
  5 stock-hold "short" ops alerts queued.
- First attempt (27) exited 2: my roster file wrongly included 9 `stock-short` holds; rebuilt with `cause='operator'`, re-run 27b COMPLETE (operator-file error, not code).

## Steps and pause length

Pause wall clock T0 → end: **3 h 43 m 35 s**; step times sum to 3 h 36 m (rest: operator time between steps). Decisions were prepared before T0.
Longest: import-record 39 min, residual census 27 min + 20 min, import write 20 min, import dry 16 min, drift verify 15 min, bind dry/write 9 min each.
Add verify-activation, deploy and the final inventory on the real day. Per-step table: `r7/out/steps.tsv`.

## Findings

| ID | Severity | Finding |
|---|---|---|
| F-R7-1 | Info | The observations step (10f) re-reads every Correos parcel (547 reads, 5.7 min) although it only stores observations. |
| F-R7-2 | Low (process) | Pre-arm roster must be built from `cause='operator'` holds only; the kit now notes it. |
| F-R7-3 | Medium (data) | #312246: our app created a Shopify return with an unselected line (the over-declaration F4 fixes). Others like it would hit manifest-mismatch the same way. |
| F-R6-b/c/d/f, F-R6-2 | carried | Still true (sheet shape rules, `never-shipped` for CANCELED, runbook text on evidence-drift, production cannot be "identical" while live). |

## Decisions for Santi (with amounts)

1. **Received, payment unproven — EUR 533.25**: rows 347, 368, 369, 411, 481, 698, 708, 773, 816, 835, 940 (#36032, #36398, #36881, #37461, #39315,
   #39591, #310349, #310614, #310769, #311009). Credit rows marked refunded by staff, no gift card id recorded. Pay, or confirm paid / no payment.
   Rehearsal defaulted to no-payment (rehearsal-only).
2. **#36886 SHP 12413064249670** (CAI 080370000050847078, TRAVELLING 13 months, nothing received): a person's observation of the CAI tracking is
   needed to close it. Nothing is owed now (rows 424+425 cap EUR 99.45 if it were ever received). Rehearsal used a stand-in observation.
3. **Collection approval**: 44 collection-census entries become Amphora collection asks after resume. Rehearsal approved all.
4. Watch (no decision needed now): rows 949, 1135, 1136, 1181, 983 (EUR 224.67 cap) are on OPEN Shopify returns in live parcels with nothing
   received; rows are terminal no-payment, so if one is ever received it must be handled by hand.
5. Info: resume triggers 85 Amphora writes (41 reserve_stock, 44 collection asks) and 5 ops alerts.

## Guard log

Self-test 25/25 PASS. Netlog: 50,655 lines — ALLOW neon-branch 41,180, shopify-query 7,028, correos-get 1,645, stripe-get 476, amphora-get 306.
REFUSE 20, **all in the self-test**; **0 refused during the runbook**; the only `neon-prod` line is the self-test refusal (0 requests to the production DB).
Pre-runbook evidence reads (step label `evidence-step1`) are in the same log: GETs/queries only.
psql: `psql.sh`/`migrate.sh` refuse any host but `ep-young-cell`; production reached only by `prodq.sh`/`prodsnap.sh` (read-only transactions).

## Production before / mid / after (16 tables, read-only)

Unchanged: 13 tables (orders 1155, productsorder 1797, return_submissions 884, submission_lines 1039, return_labels, ops_alerts, settlement_*, parcel_*,
pickup_*, legacy_replacement_orders). Changed by production's own crons: outbound_orders 3299→3302 and outbound_carrier_refs 3536→3539 (new rows
first seen 17:00:34 and 18:00:34, the cron's :00:34 pattern; batch update 18:45:41), receipt_shortfalls md5 only (sweep at 18:45:22).
None attributable to the rehearsal.

## Cleanup

Branch kept. Temporary main worktree removed. Raw evidence files with customer data deleted (decisions keep only ids and amounts).
No process of mine left running.
