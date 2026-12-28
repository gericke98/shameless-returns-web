# F4 go-live rehearsal 6 (final) — report

- Code: `~/Proyectos/1_Shameless/wt-f4-build`, branch `rev6-build`, HEAD `f2129b9`. No code was changed.
  `stray-command` ran from `main@53249d2`, using a temporary detached worktree that has since been removed.
- Database: Neon branch `b8-rehearsal-6` (`br-misty-salad-a2838nxs`, endpoint `ep-gentle-frog-a2y8uevk`). The branch is kept.
- Run: 2026-12-25. Pause clock T0 = 18:54:47Z. The last step that ran ended at 23:04:27Z.
- Settings: `AUTO_APPROVE_GRACE_DAYS=0`, `AUTO_APPROVE_MAX_PER_RUN=5`.
- Outputs: every step's output is in `r6/out/<step>.txt`, timings are in `r6/out/steps.tsv`, and the kit is in `r6/kit/`.

## Verdict: NOT READY

The runbook works mechanically from start to finish:
- every migration from 0017 to 0037 applied;
- every census in a migration header returned 0 rows;
- evidence-drift found no drift;
- the pre-arm report is COMPLETE and the protected roster has no problems;
- the activation inventory draft was produced.

But the final postconditions fail, and what blocks them is business decisions only Santi can make:

| Postcondition | Count | Why |
|---|---|---|
| c | 88 | Subjects not placed. They are blocked by D1, by S1=B, by pairing that needs an operator, and by 1 manifest mismatch. |
| i | 53 | Residual rows that admit a payment and have no decision. |
| j | 1 | A paid-state submission on an order blocked by S1=B. |
| l | 39 | Notification histories not bound to a parcel. |

Also NOT RUN, because they are outside the rehearsal rules: verify-activation, deploy, activation-inventory-final and resume.

Isolation also needs a correction. The brief asks that the 16 production tables be identical before, mid and after. **They are not identical**, because production stayed live during the rehearsal. Every changed row can be attributed to production's own crons and customers, and none to this rehearsal (see "Production before / mid / after").

## Final postconditions (`--phase final`, step 25)

| | a | b | c | d | e | f | g | h | i | j | k | l | m | n |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| count | 0 | 0 | **88** | 0 | 0 | 0 | 0 | 0 | **53** | **1** | 0 | **39** | 0 | 0 |

- **c 88** (71 Shopify returns, 11 Amphora records, 6 labels):
  - 75 subjects I left blocked (see "Rehearsal rules"):
    - 38 whose rows admit a payment;
    - 21 OPEN returns with unsettled rows (D1);
    - 2 OPEN returns with no rows (#34934, #39467);
    - 1 CLOSED return with unsettled rows (#311464);
    - 4 Amphora records with no carrier number under S1=B (#311523, #311886, #311977, #312495);
    - #313322 (6 subjects) and #36886 (3 subjects), which an operator must pair.
  - The other 13 are the remaining subjects of those 4 S1=B orders, plus the whole of order 13411730325830, which decide refused for a manifest mismatch (return 59904655686, line 93288038726).
- **i 53**: published census run `afa2dd2f-c5da-4f80-a332-aa2597fcf1f1`.
  - 31 swap rows, cap €177.81 in total.
  - 22 unpaid rows, cap €997.96 in total.
  - Santi approved none, so they stay undecided. The list is in `out/21a-residual-census-2.txt`.
- **j 1**: submission `18c361c3…` on order 13468171927878 (#312495). Its order is blocked by S1=B, so there is no parcel to bind its payment to.
- **l 39**:
  - 24 orders have exactly one live registration but several subjects. The bind sheet only suggests a binding for orders made of one return, one record and one label, so a person must bind these.
  - 15 belong to orders that are still blocked (c).
- Before the final run, `import-record` (step 11d) ended at b 0, c 88, d 0, e 0, f 0, g 0, h 0.

## Pre-arm report (step 27, exit 0, COMPLETE)

- **Sources:** all 8 ok (auto-approve-run, amphora-registrations, shopify-return-statuses, admission-prepare, decisions, budget, protected-roster, recovery-exposure).
- **Candidates:** 140 decided, 0 ready to prepare.
  - 86 wait, 37 investigate, 1 shortfall.
  - 16 settle, and every one of them is refused by a hold that was settled by hand.
- **Reach under cap 5:** 0 reached, 0 beyond. Turning auto-approve on would pay nothing on its first run.
- **Protected roster** (operator holds since 2026-11-25T17:39:24Z): 0 problems. The 26 holds are all resolution `manual` and all resolved. I built `protected.json` from `settlement_holds` (rehearsal rule RR-ROSTER).
- **Outstanding operations:** 33, all unresolved reconciliation records, none runnable (19 gift_card, 8 exchange_order, 5 root_refund, 1 process_refund).
- **Exposure on resume:** 82 unplanned effects, 0 settlement operations, 0 refund obligations, 0 cancel commands.
  - The 82 are the 40 stock-hold reserves from stock-backfill and the 42 collection asks from collection apply. Lifecycle recovery sends them to Amphora on its first pass after resume. This is designed behaviour (D5-A), but it means 82 Amphora writes right after resume.
- **Stored vs fresh facts:** 137 parcels would change (mostly `factVersion`). The armed auto-approve observes each parcel before admitting, so this is expected.

## Activation inventory (step 28, `--draft`, exit 0)

The draft is in `out/cutover-record.json`. Notable populations:

| Population | Count |
|---|---|
| registrations-to-refresh | 426 |
| auto-approve candidates | 140 |
| correos-parcels (tracking-sync) | 63 |
| stock-holds | 40 |
| ops queued-communications | 4 (the stock-hold "short" alerts from the backfill) |
| open shortfalls | 1 |
| pickup-live-orders | 337 |
| pickup-open-reviews | 58 |
| pickup-authorities | 2 |
| pickup-notice-proposals | 0 |
| tracking-verify attempts | 0 |

Nobody signed it. Signing is a person's review.

## Steps and timing

Wall clock from T0 to the end of the last step that ran: **4 h 09 m 40 s**. The steps themselves add up to 3 h 31 m. The remaining ~38 min was operator time preparing decision files between steps. The laptop was heavily loaded in the first hour (load average about 80).

| Step | Runbook id | Seconds | Exit | Result |
|---|---|---|---|---|
| 00 | guard self-test | — | 0 | 25/25 PASS |
| 01 | verify-0016a | 227 | 0 | 2 rows. Slow because of IPv6 timeouts; the kit then forced IPv4 (environment issue). |
| 02 | verify-0016b | 7 | 0 | all 6 preflight checks pass |
| 03 | stray-command `--list` (main@53249d2) | 4 | 0 | 0 eligible |
| 04 | stray-gate | 3 | 0 | census 0, audit 0, duplicates 0 |
| 05 | 0017, 0018 | 10 + 29 | 0 | |
| 06a/b | import-evidence dry / write | 891 / 1128 | 0 | 945 orders, 2690 items, 0 failed, 0 drift |
| 07 | declined-returns | 13 | 0 | 17 live DECLINED, all outside the census |
| 08a/b/c | carrier-evidence dry / write / scoped re-run | 201 / 356 / 6 | 0 / **1** / 0 | 547 Correos reads. One 10 s timeout failed the write (F-R6-a); a re-run scoped with `--order` completed it. |
| 09 | residual-census | 1511 | 0 | run b0d1236a published, 688 rows |
| 10a | decide sheet | 81 | 0 | 2865 lines, 32 columns including `suggestion_refused` |
| 10b–h | dispose 1 / rows / observation / dispose 2 (dry and write each) | 241, 128, 51, 45, 5, 8, 6 | 0 | 493 + 84 + 1 + 5 written |
| 10i/j | decide dry / write | 292 / 304 | 1 | 456 decided, 69 refused |
| 11a | import-record | 2172 | 1 | 456 recorded; h 33 found |
| 11b/c | h rows dry / write | 19 / 20 | 0 | 33 written (RR-H) |
| 11d | import-record again | 451 | 1 | c 88, h 0 |
| 12a | evidence-drift: carriers `--write` | 16 | 0 | 12 Correos reads (only subjects not registered, F-R6-f) |
| 12b | evidence-drift: verify | 903 | 0 | 945 captured orders re-read, 0 drift, n 0 |
| 12c | evidence-drift: declined-cutoff (pinned list, sha256 7a61b7e9…) | 31 | 0 | 17/17 still DECLINED live, all outside the census |
| 13 | 0019, 0020 | 3 + 18 | 0 | |
| 14 | tracking-collisions | 2 | 0 | 0 rows |
| 15 | 0021, 0022, 0023 | 6 + 3 + 3 | 0 | |
| 16a/b | payment-evidence dry / write | 269 / 302 | 1 / 1 | 155 Stripe PaymentIntents read and stored; j 19 |
| 17a | bind sheet | 7 | 0 | 18 submission rows |
| 17b/c | bind dry / write | 475 / 478 | 0 | 456 parcels, 0 refused: 18 payments and 392 notifications bound |
| 17d | payments again | 333 | 1 | j 1, k 0 (64 unbound payments listed for a person) |
| 18 | 0024, 0025 | 3 + 8 | 0 | |
| 19 | drain-registration-commands | 2 | 0 | 0 rows |
| 18 | 0026–0031 | 6, 10, 3, 6, 9, 3 | 0 | |
| 20 | 0032 header census, then 0032, 0033 | 2, 5, 4 | 0 | census 0 rows |
| 20 | 0034 header census, then 0034 | 2, 4 | 0 | 0 registrations with a stored count before; 0 after, consistent |
| 20 | 0035 header census, then 0035, 0036, 0037 | 2, 3, 3, 5 | 0 | census 0 |
| 21 | residual-decisions: new census | 1247 | 0 | run afa2dd2f published on exact coverage, 571 rows, 53 admit a payment. No approvals file, because Santi approved none. |
| — | residual-payments | — | — | Nothing new to bind: no residual was approved. |
| 22a | notification-dispositions: `--phase final` lists l | 8 | 1 | l 72 |
| 22b/c | dispose unbindable dry / write | 17 / 10 | 0 | 33 written (RR-L) |
| 23a/b/c | stock-backfill dry / write / dry | 16 / 28 / 2 | 0 | 40 held, 4 short (released, alerted), 0 with no SKU; the second dry run plans nothing |
| 24a/b | collection census / apply `--write --record` | 5 / 82 | 0 | 55 parcels: 42 planned (request, undispatched ask and notice, all read back ok), 13 skipped (TRAVELLING or PROCESSING_WAREHOUSE) |
| 25 | final-postconditions | 7 | **1** | c 88, i 53, j 1, l 39 |
| 26 | activation-config | 0 | 0 | `{"AUTO_APPROVE_MAX_PER_RUN":"5","AUTO_APPROVE_GRACE_DAYS":"0"}` |
| 27 | prearm-report | 85 | 0 | COMPLETE |
| 28 | activation-inventory `--draft` | 12 | 0 | draft written |
| — | verify-activation | NOT RUN | | It needs `next build` and `vercel env pull` of production. Vercel is out of bounds. |
| — | deploy | NOT RUN | | No deploy allowed. |
| — | activation-inventory-final | NOT RUN | | It needs a signed record and comes after deploy. |
| — | resume | NOT RUN | | |

The longest steps were:

| Step | Duration |
|---|---|
| import-record | 36 min + 7.5 min |
| residual-census | 25 min + 21 min |
| import-evidence write | 19 min |
| import-evidence dry run | 15 min |
| evidence-drift verify | 15 min |
| bind dry and bind write | 8 min each |

On the real day, add the time for verify-activation, deploy and the final inventory.

## Findings

| ID | Severity | Finding |
|---|---|---|
| F-R6-1 | **High (business)** | The postconditions cannot pass without Santi's decisions (see "Decisions for Santi"): c 88, i 53, j 1, l 39. The code did not refuse anything for a wrong reason. |
| F-R6-2 | **High (process)** | The before/mid/after production check cannot be "identical" while production is live. Production kept taking portal submissions, pickup and outbound crons, and ops alerts during the rehearsal (rows listed below). The check needs a different form: rows attributed to their writer, or comparing only rows untouched since T0. **Also:** the rtk shell hook rewrites `diff` and printed "[ok] Files are identical" for files that differ. `/usr/bin/diff` shows the real differences. Every comparison in this report was redone with `/usr/bin/diff`. |
| F-R6-b | Medium | The decide sheet's single-shape test counts subjects that are already disposed (for example a CANCELED or DECLINED request with no rows). 31 orders needed manual grouping (RR-GROUP) although the grouping was obvious. |
| F-R6-d | Medium | The same shape rule in the bind sheet stops `suggested_notification` on 24 orders that have exactly one live registration, so a person must bind their notification history (l). |
| F-R6-c | Medium (vocabulary) | No `shopify_return` disposition exists for a CANCELED request. `never-shipped` was used for 27 (RR-CANC). For that value the writer checks no Shopify status, unlike `closed-without-refund` (checks CLOSED) and `declined-request` (checks DECLINED). |
| F-R6-a | Low | One Correos timeout (10 s) fails the whole carrier step. It recovers with a re-run scoped to the order. A transient failure costs a re-run on the real day. |
| F-R6-f | Low (doc ≠ code) | The runbook says evidence-drift does "a fresh Correos read of every parcel". `carrierSubjects` reads only labels and records that are not registered: 12 reads, against 547 before decisions. Registered parcels are covered by tracking-sync after resume. The runbook text should say so. |
| F-R6-g | Info | Resume will trigger 82 Amphora writes (40 reserve_stock and 42 collection asks) on the first lifecycle-recovery pass, and 4 ops alerts are queued. This is by design (D5-A); Santi should know before arming. |
| F-R6-h | Info (environment) | psql over IPv6 to Neon times out on this network. The kit forces IPv4 with PGHOSTADDR. |

## Decisions for Santi (not invented, still open)

1. **53 residual rows that admit a payment** (postcondition i): 31 swap (cap €177.81) and 22 unpaid (cap €997.96).
   - For each row: approve a payment (`approvals.csv`), or decide `no-payment-decided`, `paid-outside` or `not-a-return`.
   - The list is in `out/21a-residual-census-2.txt` and `out/admitting-undecided.txt`.
2. **D1 closures still pending:**
   - 21 OPEN Shopify returns with unsettled rows;
   - 2 OPEN returns with no rows (#34934, #39467);
   - 1 CLOSED return with unsettled rows (#311464).
   - D1 says these are settled or closed before cutover. Closing them in Shopify is a real Shopify write that the operator must do before the pause. Only then can they be disposed (`closed-without-refund` checks CLOSED).
3. **S1=B blocks 4 Amphora records with no carrier number:** #311523, #311886, #311977, #312495.
   - These block 17 subjects (c) and the j item.
   - Option for Santi: `historical-settled` where every row is already refunded (#311886 and #312495 are paid-outside under F-R5-1). Otherwise someone records the evidence by hand.
4. **Pairing by an operator:** #313322 (2 returns, 2 Amphora records, 2 labels) and #36886 (2 returns, 1 record).
5. **Manifest mismatch** on order 13411730325830: return 59904655686, line 93288038726. Decide refuses the whole order.
6. **Payment binding:** 10 legacy submissions whose orders have no Stripe evidence were bound `free` (rule RR-BIND):
   13377770291526, 13397227012422, 13443297476934, 13446409716038, 13449772630342, 13452166594886, 13453806960966, 13459098698054, 13468684157254, 13469151691078.
   Confirm that free is the truth. Also, 64 unbound Stripe payments are listed for a person (17d).
7. **Notification histories:** 24 orders have one live registration but several subjects (l). Bind each history to its parcel, or dispose it as unbindable. 15 more wait for their blocked orders.
8. **Confirm or replace the rehearsal rules** below, especially:
   - D1=B on 29 unsettled rows that are not unpaid;
   - RR-H on 33 h rows;
   - RR-CANC (27, and the vocabulary gap);
   - the collection approval (42 planned).
9. **#310761:** the outcome word `aged-out` in the UPS observation is my reading. Confirm it.
10. **F-R5-1 orders not received:** #310972, #311280, #311287, #311437, #311595, #311814, #312354 and #312202 become live registrations through accepted suggestions, with their rows disposed no-payment. Confirm that live registrations, and not dispositions, are wanted.

## Santi's recorded decisions applied

- **D1:** 36 D1 returns decided `closed-without-refund` with the fixed ids from `d1-dispositions.csv` (SANTI Q1A).
- **The 53 old items:**
  - 51 rows `no-payment-decided`;
  - row 1083 (#311618) `paid-outside`, citing Refund/1192310571334;
  - row 1189 (#312201) `paid-outside`, citing Refund/1206829154630.
- **#310761:** independent UPS observation and `closed-return-parcel`, no payment.
- **S2=A:** #314165 is one AMPHORA parcel carrying R1, R2 and SHP.
- **S3=A:** the declined-17 list is pinned, checked at step 07 and again at 12c.
- **S1=B:** 4 records left blocked.
- **#312994:** registration live (SHP 13577356706118, CORREOS PQAZXT9800008250128110J, Amphora status APROVED).
- **F-R5-1:**
  - `no-shopify-return` for #311556, #311904 and #312108;
  - the paid-outside and no-payment rows as listed in the plan;
  - #311208 row 982 `no-payment-decided` and row 981 `paid-outside` (already refunded).
- **Holds:** Pau #313014 and Elena #313322 closed (part of the 26 manual holds on the roster).

## Rehearsal rules (not real decisions)

| Rule | Count | What it did |
|---|---|---|
| RR-ACCEPT | 429 | Took the decide sheet's suggestion (201 CORREOS, 197 AMPHORA, 31 SELF), except on orders with a D1 return |
| RR-HS | 406 | `historical-settled` for a Shopify return whose rows are all settled and admit nothing |
| RR-NOROWS | 18 | `historical-settled` for a CLOSED return with no rows |
| RR-CANC | 27 | `never-shipped` for a CANCELED request with no rows (vocabulary gap, F-R6-c) |
| RR-DECL | 3 | `declined-request` for a DECLINED request with no rows |
| RR-GROUP | 31 | One return and its physical subjects as one parcel, paired by carrier number using the sheet's own lane rule |
| RR-HS-PHYS | 4 | `historical-settled` for an extra physical subject whose rows are settled |
| D1=B (rows) | 29 | `no-payment-decided` on unsettled rows that are not unpaid, on D1 orders |
| RR-H | 33 | `no-payment-decided` on the h rows found by import-record |
| RR-BIND | 8 + 10 + 1060 | Copied `suggested_payment` (8); `free` where the order has no Stripe evidence (10); copied `suggested_notification` (1060 rows on 427 orders; 392 bound) |
| RR-L | 33 | `unbindable` for notification histories on orders with no live registration and no blocked subject |
| RR-COLLECT | 42 | Approved every `plan` entry of the collection census (`--approved-by rehearsal-6`) |
| RR-ROSTER | 26 | Protected list = every operator hold since 2026-11-25T17:39:24Z, from `settlement_holds` |
| RR-CORREOS | 2 phases | Correos reads allowed in both carrier phases (08 and 12a) |
| Left blocked | 75 subjects | Everything that needs a business decision (see "Decisions for Santi") |

## Network guard and netlog

**Self-test** (step 00, `out/00-selftest.txt`): **25/25 PASS**.
- Allowed classes reached: Neon branch, Shopify query, Stripe GET, Amphora GET, Correos GET inside the carrier step.
- 20 refused classes: Neon production, other Neon hosts, Shopify mutation, other Shopify calls, Stripe writes, Amphora writes, Correos outside the step, Correos unauthenticated, other Correos calls, Postmark, Vercel, other hosts, raw socket.

**Netlog** (`r6/netlog.txt`): 49,921 requests.

| Verdict | Class | Count | Host / method |
|---|---|---|---|
| ALLOW | neon-branch | 41,255 | api.eu-central-1.aws.neon.tech, POST, with the branch connection string only |
| ALLOW | shopify-query | 6,979 | shameless-collective-madrid.myshopify.com, POST GraphQL, no `mutation` |
| ALLOW | correos-get | 1,109 | localizador.correos.es, GET: 547 + 547 + 2 in steps 08a/b/c, 12 in step 12a, 1 in the self-test |
| ALLOW | stripe-get | 466 | api.stripe.com, GET |
| ALLOW | amphora-get | 92 | api.amphoralogistics.com, GET |
| REFUSE | (all classes) | 20 | **all in the self-test** |

**Refusals during the runbook: 0.**

psql connections are not Node, so they are not in the netlog. The kit checks them instead:
- `psql.sh` and `migrate.sh` refuse any host except `ep-gentle-frog`.
- Production was only reached by `prodsnap.sh` and `prodq.sh`, with `default_transaction_read_only=on` and `BEGIN READ ONLY`.
- The Postmark, Gmail and refresh-token secrets were blanked in every runbook process.

## Production before / mid / after (16 tables, count + md5, read-only)

Snapshots: before 18:54:02Z, mid 20:44:22Z, after 23:04:36Z (`out/prod-{before,mid,after}.tsv`).

Unchanged in all three snapshots (8 tables): return_labels, settlement_operations, settlement_holds, parcel_observations, parcel_state, pickup_proposals, pickup_attempts, legacy_replacement_orders.

Changed (before → mid → after):

| Table | Before | Mid | After |
|---|---|---|---|
| orders | 1149 | 1150 | 1151 |
| productsorder | 1791 | 1792 | 1793 |
| return_submissions | 878 | 880 | 882 |
| submission_lines | 1033 | 1035 | 1037 |
| ops_alerts | 342 | 343 | 343 |
| receipt_shortfalls | 8 | 8 (md5 changed) | 8 (md5 changed) |
| outbound_orders | 3280 | 3285 | 3287 |
| outbound_carrier_refs | 3517 | 3522 | 3524 |

Every new or updated row was read back read-only and matched to production's own activity:
- **Customer portal submissions**, on order 13684210958662 at 20:03:07Z and 20:04:54Z (one superseded, one accepted), and on order 13647468855622 at 20:57:47Z (cancelled). This explains orders, productsorder, return_submissions and submission_lines.
- **The outbound/pickup cron** on its quarter-hour pattern: first seen at 19:45:33, 20:00:33, 20:15:33, 20:30:33, 22:30:33 and 22:45:35 (#315240–#315245, #314724-REP), plus a batch update at 23:00:41.
- **One ops alert** at 20:00:45Z, and the receipt-shortfall sweep updating rows in place.

None of these can come from the rehearsal. All 0 of its Neon requests went to production (no `neon-prod` ALLOW in the netlog), and no psql write path points at production. The isolation claim therefore rests on attribution, not on identical snapshots (F-R6-2).

## Cleanup

- The Neon branch `b8-rehearsal-6` is kept.
- The temporary `main-wt` worktree has been removed.
- No process started by this rehearsal is still running.
- `r6/out`, `r6/kit` and this report are kept.
