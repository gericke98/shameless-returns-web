WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.
- To review requests yourself, run this turn from the TUI.
- To change the thread's saved reviewer, pass `--config 'approvals_reviewer="auto_review"'` to `codex exec resume`.
- To disable approval prompts for this and future turns, pass `--config 'approval_policy="never"'` to `codex exec resume`.
OpenAI Codex v0.177.4
--------
workdir: /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
model: gpt-6.3-astra
provider: openai
approval: on-request
sandbox: read-only
reasoning effort: medium
reasoning summaries: none
session id: 01a2827c-8e0f-7aa1-a1be-b2a856304aef
--------
user
Code review (read-only) of three commits on feat/f4-cutover in this repo: 50fb402 (records), 1e693ab (A6b residual payments), d585f6c (A7 notification dispositions, migration 0037). Diff: `git diff b1dad22..d585f6c`.

Spec: the "Rev 4" section of docs/superpowers/plans/2026-12-16-f4-merge-main.md (Santi's decisions A6b = B and A7 remainder = B), and the earlier whole-branch review findings A6/A7 in docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md.

Rules (repeat verbatim, judge each): Foundations, not patches — fix root causes; no heuristic, tie-breaker, special case, flag, retry or stopgap. Reuse what exists (official skills/docs). Identity, state and ownership are explicit data with stable ids, never derived from content, position, names or text. Read all inputs first; list every file you opened.

Phase A (independent): review the diff against the spec. Find correctness bugs (races, constraint gaps, migration ordering, gate holes where an unpaid accepted submission or an unbound/undisposed notification could pass activation, the bound-XOR-disposed invariant, dry-run vs --write, exit codes). For each mechanism say FOUNDATION or PATCH with code file:line.

Phase B: the implementer self-judged every mechanism FOUNDATION and flagged: the stray gate runs before 0017 so the check lives in the activation gate and postcondition l; only dispose-notification exits 1 on refusal. Agree / change / missed.

Final answer: verdict READY / NOT READY, findings ranked P0/P1/P2 with file:line and a concrete failure scenario, and the list of files opened. Keep it short.

2026-12-17T05:32:12.754328Z  WARN codex_mcp_startup: MCP server unavailable server_name="vercel" reason="authentication required; sign in to the MCP server"
warning: `[features].multi_agent` is deprecated. It still controls the V1 fallback. `[agents].enabled = false` disables subagent tools even when the model selects a subagent version, unless `[features].multi_agent_v2` is enabled.
warning: `[features].multi_agent` is deprecated. It still controls the V1 fallback. `[agents].enabled = false` disables subagent tools even when the model selects a subagent version, unless `[features].multi_agent_v2` is enabled.
codex
I’ll read the repo guidance, both review documents, and the full diff before tracing the activation and migration paths. I’ll keep the review read-only and assess the implementer’s conclusions separately.
exec
/bin/zsh -lc "ls .claude/skills; ls AGENTS.md; git diff --stat b1dad22..d585f6c; rg -n 'Rev 4|"'^## |A6|A7'"' docs/superpowers/plans/2026-12-16-f4-merge-main{.md,/codex_code_review.md} | cut -c1-190" in /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
 succeeded in 538ms:
ls: .claude/skills: No such file or directory
ls: AGENTS.md: No such file or directory
 db/schema.ts                                       |   2 +
 docs/superpowers/plans/2026-12-16-f4-merge-main.md | 110 ++-
 .../2026-12-16-f4-merge-main/codex_code_review.md  | 952 +++++++++++++++++++++
 drizzle/0037_notification_dispositions.sql         |  58 ++
 lib/cutover/activation.ts                          |  40 +-
 lib/cutover/runbook.ts                             |  38 +-
 lib/parcels/cutover.ts                             |  55 +-
 lib/parcels/ops.ts                                 |  61 +-
 scripts/registration-ops.ts                        |   8 +
 tests/activationInventory.test.ts                  |  19 +
 tests/cutoverRegistrations.test.ts                 | 137 ++-
 tests/cutoverRunbook.test.ts                       |  23 +-
 tests/support/settlementDb.ts                      |   1 +
 13 files changed, 1477 insertions(+), 27 deletions(-)
docs/superpowers/plans/2026-12-16-f4-merge-main.md:7:## Rules (Santi's HARD RULES, verbatim)
docs/superpowers/plans/2026-12-16-f4-merge-main.md:22:## Inputs
docs/superpowers/plans/2026-12-16-f4-merge-main.md:36:## Decisions
docs/superpowers/plans/2026-12-16-f4-merge-main.md:128:- At cutover it is set to 5 for the first armed F4 runs, then raised after the first runs are checked. *(Rev 4 R1-A11: set through the 
docs/superpowers/plans/2026-12-16-f4-merge-main.md:131:## Order of work, and the gates
docs/superpowers/plans/2026-12-16-f4-merge-main.md:139:   - ~~migrations 0017 → 0029 in the pause, before the code serves;~~ *superseded by Rev 4: migrations 0017 → 0037, in the runbook's or
docs/superpowers/plans/2026-12-16-f4-merge-main.md:146:   - ~~`AUTO_APPROVE_MAX_PER_RUN=5`;~~ *superseded by Rev 4 R1-A11: the recorded activation configuration (cap 5), checked by `scripts/
docs/superpowers/plans/2026-12-16-f4-merge-main.md:150:## Open for Santi
docs/superpowers/plans/2026-12-16-f4-merge-main.md:158:## Rev 2 (16 Dec, after Codex plan review round 1: NOT READY, 13 required changes)
docs/superpowers/plans/2026-12-16-f4-merge-main.md:177:- ~~An uncertain commit (the connection is lost after COMMIT is sent) is read back from the ledger by `submissionId` before the next ca
docs/superpowers/plans/2026-12-16-f4-merge-main.md:268:## Rev 3 — decisions (Santi, 16 Dec: "yes")
docs/superpowers/plans/2026-12-16-f4-merge-main.md:295:## Rev 4 — R1 corrections after the whole-branch Codex code review (17 Dec)
docs/superpowers/plans/2026-12-16-f4-merge-main.md:299:finding) corrects A1–A5 and A8–A13 and the first half of A6 and A7. Every statement below was checked against the code at
docs/superpowers/plans/2026-12-16-f4-merge-main.md:303:(`lib/cutover/runbook.ts`, checked against `drizzle/` by `tests/cutoverRunbook.test.ts`). Rev 4's A7 decision adds
docs/superpowers/plans/2026-12-16-f4-merge-main.md:334:**Residual decisions are two commands (R1-A6a).** `lib/settlement/reconcileArgs.ts` is the one argv contract of
docs/superpowers/plans/2026-12-16-f4-merge-main.md:342:**Census sheet decision ids (R1-A7, first half).** The sheet has a `decision_id` column. Once `decide` recorded a
docs/superpowers/plans/2026-12-16-f4-merge-main.md:354:**A6b = B: payment for a residual approval's new submission is bound after the approvals, through the existing
docs/superpowers/plans/2026-12-16-f4-merge-main.md:372:**A7 remainder = B: an unbindable historical notification gets an audited disposition.**
docs/superpowers/plans/2026-12-16-f4-merge-main.md:393:**Open after Rev 4:** none for Santi. Then: the B8 rehearsal on a Neon branch restored from prod.
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:10:## 1. Scope and reading record
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:189:## P0 — Money, orders and reservation ownership
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:335:## P1 — Wrong behaviour and cutover blockers
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:361:### A6. The runbook cannot execute its documented residual-approval sequence
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:367:**A6a. The documented command fails immediately.**
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:379:**A6b. Residual approval creates a submission after payment ownership has already been certified.**
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:403:### A7. The regenerated census sheet does not preserve stable parcel-decision identity
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:617:## P2 — Hygiene and documentation
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:628:## Money, orders and email paths that held up
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:676:The historical notification-binding weakness in A7 affects delivery suppression, not language selection.
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:680:## Migration assessment — 0017 through 0033
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:715:## Spec conformance
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:721:| R2-1 Migration dependency boundaries | PATCH | Historical split exists. Residual payment dependency and executable 
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:757:| D1 | PATCH | A6, A7. Historical import and residual approval do not form a complete executable graph. |
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:772:## Phase A verdict and per-mechanism judgement
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:811:## 1. `registrationUncontested` has no production consumer
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:823:## 2. Incomplete re-entry remains `dispatched`
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:843:## 3. Concurrent holds binding the same Amphora ID
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:857:## 4. Amphora-sync's unattempted count is a lower bound
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:871:## 5. `registration-ops decide` no longer records or binds
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:887:The more serious issue is that the separated binding stage reconstructs the sheet without preserving recorded parcel 
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:889:## 6. Dry evaluates all candidates and marks `capReached`
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:905:## 7. Production is armed at 25. Is five correct, and can main still run?
docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md:931:## 4. Required proof before B8

exec
/bin/zsh -lc "git rev-parse --short HEAD; sed -n '295,"'$p'"' docs/superpowers/plans/2026-12-16-f4-merge-main.md; sed -n '361,445p' docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md; git diff b1dad22..d585f6c -- db drizzle lib scripts tests" in /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
 succeeded in 249ms:
d585f6c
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
### A6. The runbook cannot execute its documented residual-approval sequence

**PATCH · R2-1, D1-A, R2-12**

There are two distinct defects.

**A6a. The documented command fails immediately.**

[runbook.ts:204–209](lib/cutover/runbook.ts#L204) invokes:

```sh
scripts/reconcile-legacy.ts --population residual-census --by <name> --write
```

[reconcile-legacy.ts:127–129](scripts/reconcile-legacy.ts#L127) requires `--out`.

The script also returns immediately from the census branch at [385–399](scripts/reconcile-legacy.ts#L385), before the approval-file handling at [484–526](scripts/reconcile-legacy.ts#L484). The subsequent approval invocation needs its own executable step and correctly selected population.

**A6b. Residual approval creates a submission after payment ownership has already been certified.**

Evidence:

- [runbook.ts:164–182](lib/cutover/runbook.ts#L164), [204–209](lib/cutover/runbook.ts#L204)
- [legacy.ts:177–189](lib/settlement/legacy.ts#L177)
- [legacyTerms.ts:189–199](lib/settlement/legacyTerms.ts#L189)
- [submissionStates.ts:129–132](lib/submissionStates.ts#L129)
- [cutover.ts:699–719](lib/parcels/cutover.ts#L699)

A residual approval creates an accepted legacy submission. Its insert does not establish `payment_id` or `payment_provenance`.

Postcondition j requires an accepted submission to have a payment or an explicit free decision. The binding phase has already ended.

**Failure scenario:** The rehearsal contains one residual requiring an actual approved payout. The approval creates its accepted submission. Final postconditions fail because that new submission has no payment decision.

The residual test at [cutoverRegistrations.test.ts:694–718](tests/cutoverRegistrations.test.ts#L694) exercises the no-payment-decided disposition. That does not prove the approved branch.

**Root fix:** Complete the dependency graph, including the actual CLI argument contract and payment ownership for every residual submission created after the first binding phase. Establish the correct evidenced payment decision when creating it, or explicitly run the binding authority after the last submission writer.

The integration test must invoke the actual commands through their argument parsers and exercise an approved residual.

---

### A7. The regenerated census sheet does not preserve stable parcel-decision identity

**PATCH · D1-A, D11-A, hard rule 4**

Evidence:

- [ops.ts:145–185](lib/parcels/ops.ts#L145)
- [ops.ts:270–276](lib/parcels/ops.ts#L270)
- [ops.ts:380–405](lib/parcels/ops.ts#L380)
- [registration-ops.ts:169–177](scripts/registration-ops.ts#L169)
- [cutover.ts:740–747](lib/parcels/cutover.ts#L740)

The sheet derives suggestions from order ID and row position. The later decision lookup uses:

```sql
payload @> ...
AND evidence ->> 'sheetParcel' = ...
```

The binding phase regenerates the sheet from evidence. It does not round-trip the actual recorded decision and registration IDs.

**Failure scenario**

An order has several Shopify returns and two physical parcels. The operator groups them manually and records the decisions. The later generated sheet reconstructs suggestions from evidence ordering, losing the operator's grouping.

Binding can refuse the parcel, or a subset payload can match a larger recorded JSON array through containment. Individual refusal results are printed without necessarily producing a nonzero exit.

Historical mapped notification rows left unbound are listed as nonblocking ops items. They can consequently lose their intended duplicate suppression.

**Root fix:** Once decisions exist, export their stable IDs, recorded membership and registration IDs. Bind by those IDs with exact membership validation. Preserve an explicit audited decision for each mapped historical notification that cannot be bound. Make the CLI fail on unresolved required bindings.

---

### A8. Collection can target an Amphora order contradicted by its own read-back

**PATCH · D5-A, D6-A, D7-A**

Evidence:

- [collection/cutover.ts:145–165](lib/collection/cutover.ts#L145)
- [collection/cutover.ts:208–221](lib/collection/cutover.ts#L208)
- [refresh.ts:528–534](lib/parcels/refresh.ts#L528)
- [amphoraPickup.ts:125–147](lib/lifecycle/providers/amphoraPickup.ts#L125)
diff --git a/db/schema.ts b/db/schema.ts
index c6ed2e2..3d790c4 100644
--- a/db/schema.ts
+++ b/db/schema.ts
@@ -812,6 +812,8 @@ export const parcelDispositions = pgTable("parcel_dispositions", {
   evidence: jsonb("evidence").notNull(),
   decidedBy: text("decided_by").notNull(),
   decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
+  // Rev 4 A7 (drizzle/0037): the notification_history row a `notification` disposition decides.
+  notificationOrderId: text("notification_order_id"),
 });
 
 export const cutoverEvidence = pgTable("cutover_evidence", {
diff --git a/drizzle/0037_notification_dispositions.sql b/drizzle/0037_notification_dispositions.sql
new file mode 100644
index 0000000..7567700
--- /dev/null
+++ b/drizzle/0037_notification_dispositions.sql
@@ -0,0 +1,58 @@
+-- F4 cutover Rev 4 (whole-branch review A7, remainder; Santi 17 Dec: B): an
+-- audited disposition for a historical notification that cannot be bound.
+--
+-- `notification_history` (drizzle/0018, one row per order: its primary key
+-- `order_id` is the row's id) holds what the legacy code last told the
+-- customer. A mapped key (lib/parcels/cutover.ts LEGACY_TRACKING_KEYS) is bound
+-- by a person to the ONE parcel it was about (`registration-ops bind`), which
+-- plans its `historical` effect and so suppresses a duplicate email. A row
+-- that cannot be bound to any parcel was, until now, only an ops item: its
+-- suppression was lost without any record of who decided that, or why.
+--
+-- It now gets a `parcel_dispositions` row of a new kind `notification`:
+--   subject_kind            'notification'
+--   notification_order_id   the history row it disposes (FK, NOT NULL for
+--                           this kind and NULL for every other kind: exactly
+--                           one target per kind)
+--   subject_id              that same id, so the existing UNIQUE
+--                           (subject_kind, subject_id) refuses a second
+--                           disposition of the row
+--   disposition             'unbindable' (only for this kind; the other
+--                           kinds keep their three values)
+--   decided_by, decided_at, evidence   who decided, when, why and on what.
+-- Postcondition l (lib/parcels/cutover.ts) and the activation gate count an
+-- unbound mapped notification as resolved only through such a row.
+--
+-- Census: none needed — no existing row is of the new kind, and every
+-- existing row satisfies the new CHECKs (its kind and disposition are among
+-- the old values, its new column NULL). Census query, for the record (any
+-- count is valid):
+--   SELECT subject_kind, disposition, count(*) FROM parcel_dispositions GROUP BY 1, 2;
+--
+-- Additive: one nullable column with its foreign key, CHECKs widened to the
+-- new kind. Run as one transaction, after 0036:
+--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0037_notification_dispositions.sql
+
+ALTER TABLE "parcel_dispositions" ADD COLUMN IF NOT EXISTS "notification_order_id" text;
+
+ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_notification_fk";
+ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_notification_fk"
+  FOREIGN KEY ("notification_order_id") REFERENCES "notification_history" ("order_id");
+
+ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_subject_kind_check";
+ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_subject_kind_check"
+  CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label', 'notification'));
+
+ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_disposition_check";
+ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_disposition_check"
+  CHECK (("subject_kind" = 'notification' AND "disposition" = 'unbindable')
+      OR ("subject_kind" <> 'notification' AND "disposition" IN ('never-shipped', 'historical-settled', 'duplicate-record')));
+
+-- Exactly one target per kind: a notification disposition names its history
+-- row (and only it); any other kind names a discovered subject and no row.
+ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_target_check";
+ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_target_check"
+  CHECK (CASE WHEN "subject_kind" = 'notification'
+              THEN "notification_order_id" IS NOT NULL
+                   AND "subject_id" = "notification_order_id" AND "order_id" = "notification_order_id"
+              ELSE "notification_order_id" IS NULL END);
diff --git a/lib/cutover/activation.ts b/lib/cutover/activation.ts
index 0a2dc70..fd0b551 100644
--- a/lib/cutover/activation.ts
+++ b/lib/cutover/activation.ts
@@ -22,6 +22,16 @@ import "server-only";
 // these populations like any other) and again immediately before resume
 // (lib/cutover/runbook.ts). Read-only: nothing here writes, sends or starts.
 //
+// Rev 4 (Santi 17 Dec, A6b = B): the gate also re-reads the OWNERSHIP
+// postconditions a person decides after the last writer — a submission in a
+// paid state with neither a bound payment nor `free` (postcondition j, the
+// one definition in lib/parcels/cutover.ts). A residual approval creates such
+// a submission; the runbook's `residual-payments` step binds it. And (A7
+// remainder = B) a mapped historical notification neither bound to a parcel
+// nor disposed as unbindable (postcondition l, drizzle/0037): an unbound one
+// counts as resolved only through its `notification` disposition. Any row
+// blocks resume, whatever the signed record says.
+//
 // NOT "use server".
 import { sql } from "drizzle-orm";
 import { readQuery } from "@/db/drizzle";
@@ -35,6 +45,7 @@ import { changeAwaitingPayment } from "@/lib/methodChange/states";
 import { undecidedConflicts } from "@/lib/server/identityConflicts";
 import { registrationsToObserve } from "@/lib/parcels/receipt";
 import { collectionTargetCurrent } from "@/lib/collection/predicates";
+import { POSTCONDITIONS } from "@/lib/parcels/cutover";
 
 const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
 
@@ -292,16 +303,32 @@ export const ALERT_PRODUCERS: Readonly<Record<string, readonly PopulationId[] |
 };
 
 export type PopulationRead = { id: PopulationId; cron: CronPath; authority: string; items: string[]; complete: boolean };
-export type Inventory = { takenAt: string; populations: PopulationRead[] };
 
-/** Read every population (read-only). A read that reaches `limit` is INCOMPLETE. */
+/**
+ * Rev 4: the cutover postconditions of OWNERSHIP a person decides (who paid
+ * for a submission; which parcel a past notification was about, or that none
+ * can be), re-read by the gate. Each is the postcondition's own
+ * query (lib/parcels/cutover.ts POSTCONDITIONS), never a second definition.
+ */
+export const OWNERSHIP_POSTCONDITIONS = ["j", "l"] as const satisfies ReadonlyArray<keyof typeof POSTCONDITIONS>;
+export type OwnershipGap = { postcondition: (typeof OWNERSHIP_POSTCONDITIONS)[number]; problem: string; id: string };
+
+export type Inventory = { takenAt: string; populations: PopulationRead[]; ownershipGaps: OwnershipGap[] };
+
+/** Read every population and every ownership postcondition (read-only). A read that reaches `limit` is INCOMPLETE. */
 export async function takeInventory(limit = INVENTORY_LIMIT, populations: readonly Population[] = POPULATIONS): Promise<Inventory> {
   const out: PopulationRead[] = [];
   for (const p of populations) {
     const items = Array.from(new Set(await p.read(limit)));
     out.push({ id: p.id, cron: p.cron, authority: p.authority, items, complete: items.length < limit });
   }
-  return { takenAt: new Date().toISOString(), populations: out };
+  const ownershipGaps: OwnershipGap[] = [];
+  for (const key of OWNERSHIP_POSTCONDITIONS) {
+    for (const r of rowsOf(await readQuery(POSTCONDITIONS[key].query()))) {
+      ownershipGaps.push({ postcondition: key, problem: String(r.problem), id: String(r.id) });
+    }
+  }
+  return { takenAt: new Date().toISOString(), populations: out, ownershipGaps };
 }
 
 /**
@@ -347,6 +374,8 @@ export type ActivationVerdict = {
   unexpected: Array<{ population: PopulationId; id: string; authority: string }>;
   /** Named items no longer in their population (disposed or finished): listed, never blocking. */
   gone: Array<{ population: PopulationId; id: string }>;
+  /** Rev 4: ownership a person has not decided yet (postconditions j, l): blocks, whatever the record names. */
+  ownershipGaps: OwnershipGap[];
 };
 
 /** D4-A: the inventory against the signed record. Pure. */
@@ -360,7 +389,8 @@ export function judgeActivation(inv: Inventory, record: CutoverRecord): Activati
     const present = new Set(p.items);
     for (const id of named) if (!present.has(id)) gone.push({ population: p.id, id });
   }
-  return { pass: incomplete.length === 0 && unexpected.length === 0, incomplete, unexpected, gone };
+  const ownershipGaps = inv.ownershipGaps;
+  return { pass: incomplete.length === 0 && unexpected.length === 0 && ownershipGaps.length === 0, incomplete, unexpected, gone, ownershipGaps };
 }
 
 /** Presentation only. */
@@ -374,6 +404,8 @@ export function renderActivation(inv: Inventory, verdict: ActivationVerdict | nu
     if (verdict.incomplete.length) lines.push("", `Incomplete (blocks): ${verdict.incomplete.join(", ")}`);
     lines.push("", `Unexpected executable items (block resume): ${verdict.unexpected.length}`);
     for (const u of verdict.unexpected) lines.push(`  ${u.population} ${u.id}`);
+    lines.push("", `Undecided ownership (blocks resume): ${verdict.ownershipGaps.length}`);
+    for (const g of verdict.ownershipGaps) lines.push(`  (${g.postcondition}) ${g.problem}: ${g.id}`);
     lines.push("", `Named but gone (listed only): ${verdict.gone.length}`);
     for (const g of verdict.gone) lines.push(`  ${g.population} ${g.id}`);
   }
diff --git a/lib/cutover/runbook.ts b/lib/cutover/runbook.ts
index 548b765..13bf0d9 100644
--- a/lib/cutover/runbook.ts
+++ b/lib/cutover/runbook.ts
@@ -14,7 +14,9 @@
 // writerSchema.ts): the registration import writes only drizzle/0018 schema;
 // payment ownership is bound after 0023; historical stock initialization has
 // ONE owner after 0029 (the backfill), whose own plan must be empty before
-// activation; residual decisions (admissions, holds) run on the final schema.
+// activation; residual decisions (admissions, holds) run on the final schema,
+// and the payments of the submissions they create are bound right after them
+// (`residual-payments`, Rev 4 A6b = B).
 //
 // D4-A / D5-A: nothing executes until activation. Collection apply plans
 // durable work and starts nothing; the activation inventory is taken after the
@@ -66,6 +68,7 @@ const M = {
   m0034: "0034_receipt_count_authority.sql",
   m0035: "0035_admission_run_slots.sql",
   m0036: "0036_recovery_rotation.sql",
+  m0037: "0037_notification_dispositions.sql",
 } as const;
 
 /** Every migration from 0017 on is applied in the pause (psql --single-transaction, ON_ERROR_STOP). */
@@ -205,6 +208,7 @@ export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
   migration(M.m0034, "exit 0; every registration with a stored count is `counted` (the census in its header)"),
   migration(M.m0035, "the census in its header returns 0 first"),
   migration(M.m0036),
+  migration(M.m0037),
   {
     kind: "step",
     id: "residual-decisions",
@@ -214,6 +218,32 @@ export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
     checks: "postconditions a and i empty (cutover-registrations --phase final shows them)",
     aborts: "an undecided residual",
   },
+  {
+    // Rev 4, Santi 17 Dec (A6b = B): an approved residual is a NEW accepted
+    // legacy submission with no payment decision, created after `bind`. Its
+    // payment is bound here, by the same sheet / bind / payments check — the
+    // approval file never names a payment. The activation gate (lib/cutover/
+    // activation.ts, postcondition j) refuses while any is unbound.
+    kind: "step",
+    id: "residual-payments",
+    sha: "f4@cutover",
+    runs: `${TSX} scripts/registration-ops.ts sheet --out <sheet-residual.csv> (it now lists the newly accepted submissions, each with its parcel's decision_id); a person fills payment on each new submission row (its PaymentIntent, or free); ${TSX} scripts/registration-ops.ts bind --file <sheet-residual.csv> --by <name> --write; then ${TSX} scripts/cutover-registrations.ts --phase payments until exit 0`,
+    needs: [M.m0020, M.m0023],
+    checks: "postconditions j and k empty: every submission in a paid state has a bound payment or an evidenced free",
+    aborts: "exit 1 (a refused binding, or j / k returns a row)",
+  },
+  {
+    // Rev 4, Santi 17 Dec (A7 remainder = B): a mapped historical notification
+    // `bind` could not attach to any parcel gets an audited disposition
+    // (parcel_dispositions kind `notification`, drizzle/0037).
+    kind: "step",
+    id: "notification-dispositions",
+    sha: "f4@cutover",
+    runs: `${TSX} scripts/cutover-registrations.ts --phase final (postcondition l lists every mapped notification neither bound nor disposed); per row that no parcel can be bound to: ${TSX} scripts/registration-ops.ts dispose-notification --notification <order id> --by <name> --evidence <why> (dry), then the same with --write`,
+    needs: [M.m0018, M.m0020, M.m0037],
+    checks: "postcondition l empty: every mapped notification bound to its parcel or disposed as unbindable, by whom and why",
+    aborts: "a refused disposition (exit 1): bind the row, or decide it again",
+  },
   {
     kind: "step",
     id: "stock-backfill",
@@ -238,7 +268,7 @@ export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
     sha: "f4@cutover",
     runs: `${TSX} scripts/cutover-registrations.ts --phase final`,
     needs: [M.m0033],
-    checks: "every postcondition a–k empty",
+    checks: "every postcondition a–l empty",
     aborts: "exit 1",
   },
   {
@@ -265,8 +295,8 @@ export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
     sha: "f4@cutover",
     runs: `${TSX} scripts/f4-activation-inventory.ts --draft <cutover-record.json>; a person reviews every item, removes what must not run (and gives it its native disposition), signs it (by, evidence); then --expected <cutover-record.json>`,
     needs: [M.m0033],
-    checks: "D4-A: every cron's executable population read completely; every item named in the signed record",
-    aborts: "exit ≠ 0: an unnamed executable item, or an incomplete population",
+    checks: "D4-A: every cron's executable population read completely; every item named in the signed record; Rev 4: no undecided ownership (postconditions j and l)",
+    aborts: "exit ≠ 0: an unnamed executable item, an incomplete population, a paid-state submission with no bound payment, or a mapped notification neither bound nor disposed",
   },
   {
     kind: "step",
diff --git a/lib/parcels/cutover.ts b/lib/parcels/cutover.ts
index ba159f0..ea571cd 100644
--- a/lib/parcels/cutover.ts
+++ b/lib/parcels/cutover.ts
@@ -19,7 +19,9 @@ import "server-only";
 //             `notification` columns are bound by `registration-ops bind`
 //             (needs 0020's binding columns and 0023's relation). Gate: j, k.
 //   final     AFTER every migration, the residual decisions and the stock
-//             backfill: EVERY postcondition a–k, read-only, before activation.
+//             backfill: EVERY postcondition a–l, read-only, before activation
+//             (l, Rev 4 A7: mapped notification history bound or disposed —
+//             the `notification` kind exists from drizzle/0037).
 //
 //   census       every order with any return state (confirmed rows, a
 //                shipment, a label, a locator) — enumerated from the tables,
@@ -42,11 +44,12 @@ import "server-only";
 //   history      (Q4) the census sheet's `notification` column binds an
 //                order's notification history to a registration; a mapped
 //                key becomes ONE `historical` effect (LEGACY_TRACKING_KEYS).
-//   postconditions a–k: SQL, every one must return zero rows; (i) reads the
+//   postconditions a–l: SQL, every one must return zero rows; (i) reads the
 //                persisted residual census (residual_census), never a file.
-//   ops items    unbound Stripe payments, unmapped / unbound notification
-//                history, legacy SELF returns awaiting tracking (A3): listed
-//                for a person, nothing sent.
+//   ops items    unbound Stripe payments, unmapped / unbound (undisposed)
+//                notification history, legacy SELF returns awaiting tracking
+//                (A3): listed for a person, nothing sent. Unbound MAPPED
+//                history also blocks at final (l) until bound or disposed.
 //
 // Providers are injected: the script passes the real Shopify/Amphora reads,
 // the tests pass fakes. `write: false` (the default) reads and reports and
@@ -452,6 +455,18 @@ export const LEGACY_TRACKING_KEYS = {
 
 export const isMappedTrackingKey = (key: string): key is TrackingKey => Object.hasOwn(LEGACY_TRACKING_KEYS, key);
 
+/** The mapped keys, as a SQL set (`n.key IN ${MAPPED_KEYS}`). */
+const MAPPED_KEYS = sql`(SELECT jsonb_array_elements_text(${JSON.stringify(Object.keys(LEGACY_TRACKING_KEYS))}::jsonb))`;
+
+/**
+ * Rev 4 A7 (drizzle/0037): a history row an operator disposed as unbindable.
+ * Read through `subject_id`, which 0037's target CHECK ties to
+ * `notification_order_id`, so readers at the 0018 boundary (the import's ops
+ * items, the binding) need no column 0018 lacks.
+ */
+const notificationDisposed = (orderId: SQL) =>
+  sql`EXISTS (SELECT 1 FROM parcel_dispositions d WHERE d.subject_kind = 'notification' AND d.subject_id = ${orderId})`;
+
 /**
  * The census sheet's `notification` confirmation → the order's notification
  * history bound to ONE registration (`bound_by`/`bound_at`), and, for a mapped
@@ -474,6 +489,10 @@ export async function bindNotificationHistory(
     : mapped.kind === "journey"
       ? sql`${milestoneKey(mapped.milestone)}::text`
       : sql`'incident:' || reg.fact_version::text`;
+  // Rev 4 A7: the history row is locked first, in its own statement, so this
+  // statement's fresh snapshot sees a disposition committed by
+  // `dispose-notification` (which takes the same lock): a row is bound XOR disposed.
+  const lock = sql`SELECT order_id FROM notification_history WHERE order_id = ${input.orderId} FOR UPDATE`;
   const statement = sql`
     WITH reg AS (
       SELECT r.id, r.order_id, r.fact_version FROM parcel_registrations r
@@ -483,6 +502,7 @@ export async function bindNotificationHistory(
       UPDATE notification_history n SET registration_id = reg.id, bound_by = ${input.by}, bound_at = now()
         FROM reg
        WHERE n.order_id = reg.order_id AND n.key = ${input.key} AND n.registration_id IS NULL
+         AND NOT ${notificationDisposed(sql`n.order_id`)}
       RETURNING n.order_id, n.key, n.locator, n.nudge_stage, n.copied_at),
     already AS (
       SELECT n.order_id, n.key, n.locator, n.nudge_stage, n.copied_at FROM notification_history n, reg
@@ -501,17 +521,19 @@ export async function bindNotificationHistory(
         FROM reg, h
       ON CONFLICT (registration_id, command_key) WHERE registration_id IS NOT NULL DO NOTHING
       RETURNING id)
-    SELECT assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`}),
+    SELECT assert_true(NOT ${notificationDisposed(sql`${input.orderId}`)}, ${`history-disposed:${input.orderId}`}),
+           assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`}),
            assert_true(EXISTS (SELECT 1 FROM ins)
                        OR EXISTS (SELECT 1 FROM shipment_effects e, reg
                                    WHERE e.registration_id = reg.id AND e.command_key = ${commandKey}
                                      AND e.state IN ('historical', 'confirmed')),
                        ${`history-milestone-already-planned:${input.orderId}`})`
         : sql`
-    SELECT assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`})`
+    SELECT assert_true(NOT ${notificationDisposed(sql`${input.orderId}`)}, ${`history-disposed:${input.orderId}`}),
+           assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`})`
     }`;
   try {
-    await writeDb(job).transact([statement]);
+    await writeDb(job).transact([lock, statement]);
     return mapped ? `bound (${mapped.kind === "journey" ? milestoneKey(mapped.milestone) : "incident"} historical)` : "bound (unmapped: raw, ops item)";
   } catch (error) {
     const refused = refusal(error);
@@ -718,6 +740,14 @@ export const POSTCONDITIONS: Record<string, { what: string; query: () => SQL }>
         JOIN return_submissions s ON s.id = sp.submission_id
        WHERE sp.role = 'original' AND s.payment_id IS DISTINCT FROM sp.payment_id`,
   },
+  l: {
+    what: "notification history (Q4; Rev 4 A7, drizzle/0037): a mapped key neither bound to a registration nor disposed as unbindable (registration-ops dispose-notification)",
+    query: () => sql`
+      SELECT 'mapped notification neither bound nor disposed' AS problem, n.order_id AS id FROM notification_history n
+       WHERE n.key IN ${MAPPED_KEYS} AND n.registration_id IS NULL
+         AND NOT EXISTS (SELECT 1 FROM parcel_dispositions d
+                          WHERE d.subject_kind = 'notification' AND d.notification_order_id = n.order_id)`,
+  },
 };
 
 /**
@@ -728,12 +758,13 @@ export const POSTCONDITIONS: Record<string, { what: string; query: () => SQL }>
  *             drizzle/0018 schema. (a) and (i) wait for the residual
  *             decisions, which write admissions and holds (0029/0031).
  *   payments  j, k: payment ownership (0020) and its relation (0023).
- *   final     every one, before activation.
+ *   final     every one, before activation; (l) only here — an unbindable
+ *             notification's disposition needs drizzle/0037.
  */
 export const PHASE_POSTCONDITIONS = {
   import: ["b", "c", "d", "e", "f", "g", "h"],
   payments: ["j", "k"],
-  final: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"],
+  final: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"],
 } as const satisfies Record<string, ReadonlyArray<keyof typeof POSTCONDITIONS>>;
 export type CutoverPhase = keyof typeof PHASE_POSTCONDITIONS;
 
@@ -749,7 +780,7 @@ export type CutoverPhase = keyof typeof PHASE_POSTCONDITIONS;
  * drizzle/0018 schema only (the import phase).
  */
 export async function importOpsItems(): Promise<Record<string, any[]>> {
-  const mapped = sql`(SELECT jsonb_array_elements_text(${JSON.stringify(Object.keys(LEGACY_TRACKING_KEYS))}::jsonb))`;
+  const mapped = MAPPED_KEYS;
   return {
     unmappedHistory: rowsOf(
       await readQuery(sql`
@@ -760,7 +791,7 @@ export async function importOpsItems(): Promise<Record<string, any[]>> {
     unboundHistory: rowsOf(
       await readQuery(sql`
         SELECT n.order_id, n.key, n.locator FROM notification_history n
-         WHERE n.key IN ${mapped} AND n.registration_id IS NULL
+         WHERE n.key IN ${mapped} AND n.registration_id IS NULL AND NOT ${notificationDisposed(sql`n.order_id`)}
          ORDER BY n.order_id`)
     ),
     legacySelfAwaitingTracking: rowsOf(
diff --git a/lib/parcels/ops.ts b/lib/parcels/ops.ts
index 67f1b61..9cbb041 100644
--- a/lib/parcels/ops.ts
+++ b/lib/parcels/ops.ts
@@ -14,6 +14,9 @@ import "server-only";
 //   link                   join a submission to an existing parcel (a decision)
 //   dispose                a row (`line_dispositions`) or a discovered subject
 //                          (`parcel_dispositions`) — terminal, with evidence
+//   dispose-notification   a mapped historical notification no parcel can be
+//                          bound to (`parcel_dispositions` kind `notification`,
+//                          drizzle/0037) — terminal, with evidence
 //   allocate               split a short SKU: explicit reservations (trigger-capped)
 //   awaiting-registration  starts the §4 investigation clock
 //   release-stale          a stale `awaiting_payment` holder, abandoned only on
@@ -42,7 +45,7 @@ import {
 } from "@/lib/submissionStates";
 import { rowNotHeldBySettlement } from "@/lib/server/submissionScope";
 import { recordParcelDecision, type ParcelDecisionPayload } from "./legacyParcel";
-import { bindLegacyPayment, bindNotificationHistory, recordPendingDecisions } from "./cutover";
+import { bindLegacyPayment, bindNotificationHistory, isMappedTrackingKey, recordPendingDecisions } from "./cutover";
 import { MEMBERSHIP_CHANGED, registrationLocks, registrationMembers, rowHolders, rowLocks, withFrozenMembers } from "./locks";
 import { cancellationHeld } from "@/lib/cancellation/held";
 import { targetLostAlerts, targetLostStatement } from "@/lib/methodChange/target";
@@ -591,6 +594,62 @@ export async function disposeSubject(
   return `disposed ${input.kind} ${input.subjectId} as ${input.disposition}`;
 }
 
+/**
+ * Rev 4 A7 (Santi 17 Dec: B): a mapped historical notification that cannot be
+ * bound to any parcel, disposed with who decided it and why — a
+ * `parcel_dispositions` row of kind `notification` referencing the
+ * `notification_history` row by its id (`order_id`, its primary key;
+ * drizzle/0037). Postcondition l and the activation gate count an unbound
+ * mapped notification as resolved only through such a row.
+ *
+ * Refused (nothing written): an unknown id; a row with no key or an unmapped
+ * key (it suppresses nothing, so it is no gate item); a row already bound;
+ * a row already disposed. The write locks the history row first, as the
+ * binding does (lib/parcels/cutover.ts bindNotificationHistory), and its
+ * insert re-checks under that lock, so a row is bound XOR disposed.
+ */
+export const NOTIFICATION_DISPOSITION = "unbindable" as const;
+
+export async function disposeNotification(
+  job: SystemTarget,
+  input: { notificationId: string; by: string; evidence: string },
+  opts: { write: boolean }
+): Promise<string> {
+  need(input.by, "--by");
+  need(input.evidence, "--evidence");
+  const id = need(input.notificationId, "--notification");
+  const [n] = rowsOf(await readQuery(sql`SELECT order_id, key, locator, nudge_stage, copied_at, registration_id FROM notification_history WHERE order_id = ${id}`));
+  if (!n) return `refused: no notification_history row ${id}`;
+  if (n.key === null || !isMappedTrackingKey(String(n.key))) {
+    return `refused: notification ${id} has ${n.key === null ? "no key" : `the unmapped key ${n.key}`}: it suppresses nothing, so there is nothing to dispose`;
+  }
+  if (n.registration_id !== null) return `refused: notification ${id} is bound to registration ${n.registration_id}`;
+  const [prior] = rowsOf(await readQuery(sql`
+    SELECT id, decided_by, decided_at FROM parcel_dispositions WHERE subject_kind = 'notification' AND notification_order_id = ${id}`));
+  if (prior) return `refused: notification ${id} is already disposed (${prior.id}, by ${prior.decided_by})`;
+  if (!opts.write) return `would dispose notification ${id} (key ${n.key}) as ${NOTIFICATION_DISPOSITION}`;
+  const evidence = { note: input.evidence, key: n.key, locator: n.locator, nudge_stage: n.nudge_stage, copied_at: n.copied_at };
+  try {
+    await writeDb(job).transact([
+      sql`SELECT order_id FROM notification_history WHERE order_id = ${id} FOR UPDATE`,
+      sql`
+        WITH ins AS (
+          INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by)
+          SELECT n.order_id, 'notification', n.order_id, n.order_id, ${NOTIFICATION_DISPOSITION}, ${JSON.stringify(evidence)}::jsonb, ${input.by}
+            FROM notification_history n
+           WHERE n.order_id = ${id} AND n.registration_id IS NULL
+          ON CONFLICT (subject_kind, subject_id) DO NOTHING
+          RETURNING id)
+        SELECT assert_true(EXISTS (SELECT 1 FROM ins), ${`notification-not-disposable:${id}`})`,
+    ]);
+  } catch (error: any) {
+    const pg = error?.cause?.code ? error.cause : error;
+    if (pg?.code === "RG001") return `refused: ${pg.message}`;
+    throw error;
+  }
+  return `disposed notification ${id} as ${NOTIFICATION_DISPOSITION}`;
+}
+
 /**
  * Split a short SKU by hand: one `allocation` reservation per named row, of
  * that row's WHOLE parcel quantity (a reservation is never partial — Codex
diff --git a/scripts/registration-ops.ts b/scripts/registration-ops.ts
index 4d0534d..a6bdba3 100644
--- a/scripts/registration-ops.ts
+++ b/scripts/registration-ops.ts
@@ -19,6 +19,9 @@
  *   dispose (a row)       --row <productsorder id> --disposition not-a-return|paid-outside|no-payment-decided --by --evidence
  *   dispose (a subject)   --order <id> --kind shopify_return|amphora_record|label --subject <id>
  *                         --disposition never-shipped|historical-settled|duplicate-record --by --evidence
+ *   dispose-notification  --notification <notification_history id = its order id> --by --evidence
+ *                         Rev 4 A7, after drizzle/0037: a mapped historical notification no
+ *                         parcel can be bound to (postcondition l); a refusal exits 1
  *   allocate              --registration <id> --sku <sku> --rows <po,po>  (each row's whole quantity) --by --evidence
  *   awaiting-registration --registration <id> --by
  *   release-stale         --submission <id> --by
@@ -64,6 +67,7 @@ async function main() {
       locator: { type: "string" },
       carrier: { type: "string" },
       investigation: { type: "string" },
+      notification: { type: "string" },
       resolution: { type: "string" },
       command: { type: "string" },
       confirmed: { type: "boolean" },
@@ -105,6 +109,10 @@ async function main() {
         ? await ops.disposeRow(job, { productsorderId: Number(v.row), disposition: need(v.disposition, "disposition"), by, evidence }, write)
         : await ops.disposeSubject(job, { orderId: need(v.order, "order"), kind: need(v.kind, "kind"), subjectId: need(v.subject, "subject"), disposition: need(v.disposition, "disposition"), by, evidence }, write);
       break;
+    case "dispose-notification":
+      result = await ops.disposeNotification(job, { notificationId: need(v.notification, "notification"), by, evidence }, write);
+      if (typeof result === "string" && result.startsWith("refused")) process.exitCode = 1;
+      break;
     case "allocate":
       result = await ops.allocate(job, {
         registrationId: need(v.registration, "registration"),
diff --git a/tests/activationInventory.test.ts b/tests/activationInventory.test.ts
index 9b60733..4e4488e 100644
--- a/tests/activationInventory.test.ts
+++ b/tests/activationInventory.test.ts
@@ -88,9 +88,28 @@ describe("activation inventory (D4-A)", () => {
       incomplete: [],
       unexpected: [],
       gone: [],
+      ownershipGaps: [],
     });
   });
 
+  it("Rev 4 (A6b = B): a paid-state submission with no bound payment blocks resume, whatever the record names; binding it lets it pass", async () => {
+    const { judgeActivation, takeInventory } = await activation();
+    const s = await seedSubmission(env.pg);
+    // What a residual approval leaves: an accepted legacy submission with no payment decision.
+    await q(`UPDATE return_submissions SET provenance = 'legacy', payment_provenance = NULL WHERE id = $1`, [s.id]);
+    const inv = await takeInventory();
+    expect(inv.ownershipGaps).toEqual([{ postcondition: "j", problem: "paid-state submission with no payment and not free", id: s.id }]);
+    const verdict = judgeActivation(inv, await signed());
+    expect(verdict.pass).toBe(false);
+    expect(verdict.unexpected).toEqual([]);
+    expect(verdict.ownershipGaps).toHaveLength(1);
+    const { renderActivation } = await activation();
+    expect(renderActivation(inv, verdict)).toContain(`(j) paid-state submission with no payment and not free: ${s.id}`);
+    // The runbook's residual-payments step binds it (`free` here).
+    await q(`UPDATE return_submissions SET payment_provenance = 'free' WHERE id = $1`, [s.id]);
+    expect(judgeActivation(await takeInventory(), await signed()).pass).toBe(true);
+  });
+
   it("an approval with NO operation yet is listed (an inventory of operations alone cannot see it) and blocks unless named", async () => {
     const { judgeActivation, takeInventory } = await activation();
     const s = await seedSubmission(env.pg);
diff --git a/tests/cutoverRegistrations.test.ts b/tests/cutoverRegistrations.test.ts
index 98ae14c..4ccf01b 100644
--- a/tests/cutoverRegistrations.test.ts
+++ b/tests/cutoverRegistrations.test.ts
@@ -33,6 +33,28 @@ vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphor
 vi.mock("@/lib/lifecycle/variantSkus", () => ({
   variantSkus: async (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, `SKU-${id.split("/").pop()}`])),
 }));
+// A residual approval's terms (lib/settlement/legacyTerms.ts approvedTerms) read the Shopify return by id.
+vi.mock("@/lib/settlement/facts", async (importOriginal) => {
+  const actual = await importOriginal<typeof import("@/lib/settlement/facts")>();
+  return {
+    ...actual,
+    readReturnFacts: async (returnGid: string) => {
+      const orderId = Object.keys(world.returns).find((o) => world.returns[o].some((r) => r.id === returnGid));
+      if (!orderId) return { ok: false as const, error: "no such return" };
+      const lines = world.returns[orderId].find((r) => r.id === returnGid)!.lines;
+      return {
+        ok: true as const,
+        value: {
+          returnGid, status: "OPEN", hasExchangeLineItems: false,
+          returnLines: new Map(lines.map((l) => [l.returnLineItemId, { quantity: l.quantity, processedQuantity: l.quantity }])),
+          reverseByFulfillment: new Map(),
+          fulfillmentByReturnLine: new Map(lines.map((l) => [l.returnLineItemId, `gid://shopify/FulfillmentLineItem/${l.returnLineItemId.split("/").pop()}`])),
+          orderGid: `gid://shopify/Order/${orderId}`, customerGid: null, presentment: null,
+        },
+      };
+    },
+  };
+});
 vi.mock("@/lib/settlement/legacyTerms", async (importOriginal) => {
   const actual = await importOriginal<typeof import("@/lib/settlement/legacyTerms")>();
   return {
@@ -292,7 +314,7 @@ describe("cutover-registrations — the decided cutover", () => {
     expect(gate.postconditions).toEqual({ b: [], c: [], d: [], e: [], f: [], g: [], h: [] });
     expect(gate.ok).toBe(true);
     expect(paid.postconditions).toEqual({ j: [], k: [] });
-    expect(report.postconditions).toEqual({ a: [], b: [], c: [], d: [], e: [], f: [], g: [], h: [], i: [], j: [], k: [] });
+    expect(report.postconditions).toEqual({ a: [], b: [], c: [], d: [], e: [], f: [], g: [], h: [], i: [], j: [], k: [], l: [] });
     expect(report.ok).toBe(true);
 
     const s = await state();
@@ -555,7 +577,10 @@ describe("cutover-registrations — the decided cutover", () => {
     const rows = parseSheet(await operatorSheet()).map((r) => (r.order_id === "300" ? { ...r, notification: "" } : r));
     expect(parseSheet(await sheet()).filter((r) => r.order_id === "300" && r.subject_kind !== "submission").map((r) => r.notification)).toEqual(["received", "received"]);
     await bind(sys as any, await csvOf(rows), "santi", { write: true });
+    // The final check runs on the final schema (D1-A; postcondition l needs drizzle/0037).
+    await advanceThrough(lastMigration());
     const report = await final();
+    expect(report.postconditions.l).toEqual([{ problem: "mapped notification neither bound nor disposed", id: "300" }]);
     expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE registration_id IS NOT NULL`)).toEqual([{ n: 0 }]);
     expect(report.opsItems.unmappedHistory).toEqual([
       { order_id: "200", key: "devuelto", locator: "PQ200", registration_id: expect.any(String) },
@@ -565,6 +590,67 @@ describe("cutover-registrations — the decided cutover", () => {
     expect(await q(`SELECT key, nudge_stage FROM notification_history WHERE order_id = '400'`)).toEqual([{ key: null, nudge_stage: 1 }]);
   });
 
+  it("Rev 4 (A7 = B): a mapped notification no parcel can be bound to blocks (l) and the gate until disposed — audited, once, never with a binding", async () => {
+    await q(`UPDATE orders SET last_tracking_key = 'received', last_tracking_locator = 'X' WHERE id = '300'`);
+    await q(`UPDATE orders SET last_tracking_key = 'devuelto' WHERE id = '410'`);
+    await decideAndImport();
+    await (await ops()).disposeRow(sys as any, { productsorderId: 51, disposition: "not-a-return", by: "santi", evidence: "e" }, { write: true });
+    await (await ops()).disposeRow(sys as any, { productsorderId: 71, disposition: "paid-outside", by: "santi", evidence: "e" }, { write: true });
+    await (await ops()).disposeSubject(sys as any, { orderId: "700", kind: "shopify_return", subjectId: gid("700"), disposition: "historical-settled", by: "santi", evidence: "e" }, { write: true });
+    await toPayments();
+    const { bind, parseSheet, disposeNotification } = await ops();
+    // 300's history is not bound (the operator cleared the prefilled confirmation).
+    await bind(sys as any, await csvOf(parseSheet(await operatorSheet()).map((r) => (r.order_id === "300" ? { ...r, notification: "" } : r))), "santi", { write: true });
+    await advanceThrough(lastMigration());
+    const L = { problem: "mapped notification neither bound nor disposed", id: "300" };
+    expect((await final()).postconditions.l).toEqual([L]);
+    const { judgeActivation, takeInventory, draftRecord } = await import("@/lib/cutover/activation");
+    const record = { ...draftRecord(await takeInventory()), signedBy: "santi", evidence: "e" };
+    for (const e of Object.values(record.expected)) e!.why = "reviewed";
+    expect(judgeActivation(await takeInventory(), record).ownershipGaps).toEqual([{ postcondition: "l", ...L }]);
+
+    const dispose = (notificationId: string, write = true) =>
+      disposeNotification(sys as any, { notificationId, by: "santi", evidence: "two parcels, customer told about neither by number" }, { write });
+    // Refusals: unknown id, an unmapped key, a bound row — nothing written.
+    expect(await dispose("999")).toBe("refused: no notification_history row 999");
+    expect(await dispose("410")).toMatch(/^refused: notification 410 has the unmapped key devuelto/);
+    expect(await dispose("200")).toMatch(/^refused: notification 200 is bound to registration /);
+    // Dry by default.
+    expect(await dispose("300", false)).toBe("would dispose notification 300 (key received) as unbindable");
+    expect(await q(`SELECT count(*)::int AS n FROM parcel_dispositions WHERE subject_kind = 'notification'`)).toEqual([{ n: 0 }]);
+    expect(await dispose("300")).toBe("disposed notification 300 as unbindable");
+    expect(await q(`SELECT order_id, subject_id, notification_order_id, disposition, decided_by, evidence ->> 'note' AS note, evidence ->> 'key' AS key
+                      FROM parcel_dispositions WHERE subject_kind = 'notification'`)).toEqual([
+      { order_id: "300", subject_id: "300", notification_order_id: "300", disposition: "unbindable", decided_by: "santi",
+        note: "two parcels, customer told about neither by number", key: "received" },
+    ]);
+    // A duplicate is refused.
+    expect(await dispose("300")).toMatch(/^refused: notification 300 is already disposed/);
+    expect((await final()).postconditions.l).toEqual([]);
+    expect((await final()).opsItems.unboundHistory).toEqual([]);
+    expect(judgeActivation(await takeInventory(), record).pass).toBe(true);
+    // Bound XOR disposed: the disposed row can no longer be bound.
+    const [reg] = await q(`SELECT id FROM parcel_registrations WHERE order_id = '300'`);
+    const { bindNotificationHistory } = await import("@/lib/parcels/cutover");
+    expect(await bindNotificationHistory(sys as any, { orderId: "300", registrationId: reg.id, key: "received", by: "bea" })).toBe("refused: history-disposed:300");
+    expect(await q(`SELECT registration_id FROM notification_history WHERE order_id = '300'`)).toEqual([{ registration_id: null }]);
+  }, 30_000);
+
+  it("Rev 4 (0037): a disposition has exactly one target per kind", async () => {
+    await advanceThrough(lastMigration());
+    await q(`INSERT INTO notification_history (order_id, key, nudge_stage, source) VALUES ('300', 'received', 0, 'orders')`);
+    const bad = (sql: string) => expect(q(sql)).rejects.toThrow(/parcel_dispositions_(target|disposition|notification)/);
+    // A notification disposition must name its row, as its subject too.
+    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by) VALUES ('300', 'notification', '300', 'unbindable', '{}', 's')`);
+    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by) VALUES ('300', 'notification', '301', '300', 'unbindable', '{}', 's')`);
+    // Another kind names no notification, and only its own dispositions.
+    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by) VALUES ('300', 'label', '7', '300', 'never-shipped', '{}', 's')`);
+    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by) VALUES ('300', 'label', '7', 'unbindable', '{}', 's')`);
+    // The reference is a real history row.
+    await bad(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by) VALUES ('999', 'notification', '999', '999', 'unbindable', '{}', 's')`);
+    await q(`INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by) VALUES ('300', 'notification', '300', '300', 'unbindable', '{}', 's')`);
+  }, 30_000);
+
   it("Q4: history bound to one parcel cannot be bound to another of the order", async () => {
     await cutOver();
     const [d] = await q(`INSERT INTO parcel_decisions (order_id, payload, decided_by, evidence) VALUES ('200', '{"kind":"test"}', 'santi', '{}') RETURNING id`);
@@ -827,6 +913,55 @@ describe("D1-A: the cutover sequence, step by step", () => {
     expect(judgeActivation(await takeInventory(), { ...record, signedBy: "santi", evidence: "e" }).pass).toBe(true);
   });
 
+  it("Rev 4 (A6b = B): an APPROVED residual's new submission blocks the gate until residual-payments re-prints the sheet and binds it", async () => {
+    // A refunded sibling in 200's parcel: the import leaves it unowned (a residual).
+    await row(22, "200", gid("200"));
+    await q(`UPDATE productsorder SET refunded = true WHERE id = 22`);
+    world.returns["200"] = [{ id: gid("200"), status: "OPEN", lines: manifestOf([21, 22]) }];
+    await decideAndImport();
+    await (await ops()).disposeRow(sys as any, { productsorderId: 51, disposition: "not-a-return", by: "santi", evidence: "e" }, { write: true });
+    await (await ops()).disposeRow(sys as any, { productsorderId: 71, disposition: "paid-outside", by: "santi", evidence: "e" }, { write: true });
+    await (await ops()).disposeSubject(sys as any, { orderId: "700", kind: "shopify_return", subjectId: gid("700"), disposition: "historical-settled", by: "santi", evidence: "e" }, { write: true });
+    expect((await cutover(true)).ok).toBe(true);
+    await toPayments();
+    await (await ops()).bind(sys as any, await operatorSheet(), "santi", { write: true });
+    expect((await payments(true)).ok).toBe(true);
+    await advanceThrough(lastMigration());
+
+    // residual-decisions: the census admits row 22, Santi approves it (the approval file names no payment).
+    const { recordResidualCensus } = await import("@/lib/parcels/cutover");
+    await recordResidualCensus(sys as any, [{ productsorderId: 22, orderId: "200", admits: true, basis: "unpaid", capCents: 5000, cls: "unpaid", reason: null }], "santi");
+    const { recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
+    const approved = await recordApprovedLegacySubmission(sys as any, [{ productsorderId: 22, basis: "unpaid", amountCents: 3000, capCents: 5000, approvedBy: "santi" }]);
+    expect(approved).toEqual({ ok: true, submissionId: expect.any(String) });
+    const residual = (approved as { ok: true; submissionId: string }).submissionId;
+
+    // Unbound: postcondition j and the activation gate both refuse.
+    expect((await final()).postconditions.j).toEqual([{ problem: "paid-state submission with no payment and not free", id: residual }]);
+    const { judgeActivation, takeInventory, draftRecord } = await import("@/lib/cutover/activation");
+    const record = draftRecord(await takeInventory());
+    for (const e of Object.values(record.expected)) e!.why = "reviewed";
+    const signedRecord = { ...record, signedBy: "santi", evidence: "e" };
+    const blocked = judgeActivation(await takeInventory(), signedRecord);
+    expect(blocked.pass).toBe(false);
+    expect(blocked.ownershipGaps).toEqual([{ postcondition: "j", problem: "paid-state submission with no payment and not free", id: residual }]);
+
+    // residual-payments: the re-printed sheet lists the new submission with its parcel's decision_id; a person fills its payment.
+    const { sheet, parseSheet, bind } = await ops();
+    const rows = parseSheet(await sheet("200"));
+    const newRow = rows.find((r) => r.subject_kind === "submission" && r.subject_id === residual)!;
+    const [reg] = await q(`SELECT decision_id FROM parcel_registrations WHERE order_id = '200'`);
+    expect(newRow).toMatchObject({ parcel: "200-1", decision_id: String(reg.decision_id), payment: "" });
+    const filled = rows.map((r) => (r.subject_id === residual ? { ...r, payment: "free" } : r));
+    const bound = await bind(sys as any, await csvOf(filled), "santi", { write: true });
+    expect((await ops()).unresolvedOf(bound)).toEqual([]);
+    expect(await q(`SELECT payment_provenance, payment_bound_by FROM return_submissions WHERE id = $1`, [residual]))
+      .toEqual([{ payment_provenance: "free", payment_bound_by: "santi" }]);
+    expect((await payments(true)).ok).toBe(true);
+    expect((await final()).ok).toBe(true);
+    expect(judgeActivation(await takeInventory(), signedRecord).pass).toBe(true);
+  }, 30_000);
+
   it("a tracking collision under 0021's canonical key stops 0021 (nothing changed); releasing the number by hand lets it apply", async () => {
     await decideAndImport();
     await advanceThrough("0020");
diff --git a/tests/cutoverRunbook.test.ts b/tests/cutoverRunbook.test.ts
index ea22aa8..9c9ffd6 100644
--- a/tests/cutoverRunbook.test.ts
+++ b/tests/cutoverRunbook.test.ts
@@ -30,10 +30,31 @@ describe("the F4 cutover runbook (D1-A)", () => {
     }
   });
 
+  it("Rev 4 (A6b = B): the residual approvals' payments are bound right after them, before the final check and the activation gate", () => {
+    expect(stepAt("residual-payments")).toBe(stepAt("residual-decisions") + 1);
+    expect(stepAt("residual-payments")).toBeLessThan(stepAt("final-postconditions"));
+    expect(stepAt("residual-payments")).toBeLessThan(stepAt("activation-inventory"));
+    const step = CUTOVER_RUNBOOK[stepAt("residual-payments")] as Extract<RunbookStep, { kind: "step" }>;
+    // The existing commands, in order: re-print the sheet, bind, the payments check.
+    const at = (text: string) => step.runs.indexOf(text);
+    expect(at("registration-ops.ts sheet --out")).toBeGreaterThanOrEqual(0);
+    expect(at("registration-ops.ts sheet --out")).toBeLessThan(at("registration-ops.ts bind --file"));
+    expect(at("registration-ops.ts bind --file")).toBeLessThan(at("cutover-registrations.ts --phase payments"));
+    expect(step.runs).not.toMatch(/approve-file/);
+  });
+
+  it("Rev 4 (A7 = B): notification dispositions run after 0037 and before the final check and the activation gate", () => {
+    expect(stepAt("notification-dispositions")).toBeGreaterThan(migrationAt("0037_notification_dispositions.sql"));
+    expect(stepAt("notification-dispositions")).toBeLessThan(stepAt("final-postconditions"));
+    expect(stepAt("notification-dispositions")).toBeLessThan(stepAt("activation-inventory"));
+    const step = CUTOVER_RUNBOOK[stepAt("notification-dispositions")] as Extract<RunbookStep, { kind: "step" }>;
+    expect(step.runs).toMatch(/registration-ops\.ts dispose-notification --notification/);
+  });
+
   it("D4-A: the activation inventory runs after the last authorized writer and again immediately before resume", () => {
     const ids = CUTOVER_RUNBOOK.flatMap((s) => (s.kind === "step" ? [s.id] : []));
     expect(ids.slice(-5)).toEqual(["activation-inventory", "verify-activation", "deploy", "activation-inventory-final", "resume"]);
-    for (const writer of ["residual-decisions", "stock-backfill", "collection"]) {
+    for (const writer of ["residual-decisions", "residual-payments", "stock-backfill", "collection"]) {
       expect(stepAt(writer)).toBeLessThan(stepAt("activation-inventory"));
     }
   });
diff --git a/tests/support/settlementDb.ts b/tests/support/settlementDb.ts
index 8f62d17..44a948e 100644
--- a/tests/support/settlementDb.ts
+++ b/tests/support/settlementDb.ts
@@ -62,6 +62,7 @@ export const MIGRATIONS = [
   "drizzle/0034_receipt_count_authority.sql",
   "drizzle/0035_admission_run_slots.sql",
   "drizzle/0036_recovery_rotation.sql",
+  "drizzle/0037_notification_dispositions.sql",
 ];
 
 /**

exec
/bin/zsh -lc 'git diff b1dad22..d585f6c -- lib scripts; git diff b1dad22..d585f6c -- docs/*.md | head -50; ls drizzle' in /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
 succeeded in 104ms:
diff --git a/lib/cutover/activation.ts b/lib/cutover/activation.ts
index 0a2dc70..fd0b551 100644
--- a/lib/cutover/activation.ts
+++ b/lib/cutover/activation.ts
@@ -22,6 +22,16 @@ import "server-only";
 // these populations like any other) and again immediately before resume
 // (lib/cutover/runbook.ts). Read-only: nothing here writes, sends or starts.
 //
+// Rev 4 (Santi 17 Dec, A6b = B): the gate also re-reads the OWNERSHIP
+// postconditions a person decides after the last writer — a submission in a
+// paid state with neither a bound payment nor `free` (postcondition j, the
+// one definition in lib/parcels/cutover.ts). A residual approval creates such
+// a submission; the runbook's `residual-payments` step binds it. And (A7
+// remainder = B) a mapped historical notification neither bound to a parcel
+// nor disposed as unbindable (postcondition l, drizzle/0037): an unbound one
+// counts as resolved only through its `notification` disposition. Any row
+// blocks resume, whatever the signed record says.
+//
 // NOT "use server".
 import { sql } from "drizzle-orm";
 import { readQuery } from "@/db/drizzle";
@@ -35,6 +45,7 @@ import { changeAwaitingPayment } from "@/lib/methodChange/states";
 import { undecidedConflicts } from "@/lib/server/identityConflicts";
 import { registrationsToObserve } from "@/lib/parcels/receipt";
 import { collectionTargetCurrent } from "@/lib/collection/predicates";
+import { POSTCONDITIONS } from "@/lib/parcels/cutover";
 
 const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
 
@@ -292,16 +303,32 @@ export const ALERT_PRODUCERS: Readonly<Record<string, readonly PopulationId[] |
 };
 
 export type PopulationRead = { id: PopulationId; cron: CronPath; authority: string; items: string[]; complete: boolean };
-export type Inventory = { takenAt: string; populations: PopulationRead[] };
 
-/** Read every population (read-only). A read that reaches `limit` is INCOMPLETE. */
+/**
+ * Rev 4: the cutover postconditions of OWNERSHIP a person decides (who paid
+ * for a submission; which parcel a past notification was about, or that none
+ * can be), re-read by the gate. Each is the postcondition's own
+ * query (lib/parcels/cutover.ts POSTCONDITIONS), never a second definition.
+ */
+export const OWNERSHIP_POSTCONDITIONS = ["j", "l"] as const satisfies ReadonlyArray<keyof typeof POSTCONDITIONS>;
+export type OwnershipGap = { postcondition: (typeof OWNERSHIP_POSTCONDITIONS)[number]; problem: string; id: string };
+
+export type Inventory = { takenAt: string; populations: PopulationRead[]; ownershipGaps: OwnershipGap[] };
+
+/** Read every population and every ownership postcondition (read-only). A read that reaches `limit` is INCOMPLETE. */
 export async function takeInventory(limit = INVENTORY_LIMIT, populations: readonly Population[] = POPULATIONS): Promise<Inventory> {
   const out: PopulationRead[] = [];
   for (const p of populations) {
     const items = Array.from(new Set(await p.read(limit)));
     out.push({ id: p.id, cron: p.cron, authority: p.authority, items, complete: items.length < limit });
   }
-  return { takenAt: new Date().toISOString(), populations: out };
+  const ownershipGaps: OwnershipGap[] = [];
+  for (const key of OWNERSHIP_POSTCONDITIONS) {
+    for (const r of rowsOf(await readQuery(POSTCONDITIONS[key].query()))) {
+      ownershipGaps.push({ postcondition: key, problem: String(r.problem), id: String(r.id) });
+    }
+  }
+  return { takenAt: new Date().toISOString(), populations: out, ownershipGaps };
 }
 
 /**
@@ -347,6 +374,8 @@ export type ActivationVerdict = {
   unexpected: Array<{ population: PopulationId; id: string; authority: string }>;
   /** Named items no longer in their population (disposed or finished): listed, never blocking. */
   gone: Array<{ population: PopulationId; id: string }>;
+  /** Rev 4: ownership a person has not decided yet (postconditions j, l): blocks, whatever the record names. */
+  ownershipGaps: OwnershipGap[];
 };
 
 /** D4-A: the inventory against the signed record. Pure. */
@@ -360,7 +389,8 @@ export function judgeActivation(inv: Inventory, record: CutoverRecord): Activati
     const present = new Set(p.items);
     for (const id of named) if (!present.has(id)) gone.push({ population: p.id, id });
   }
-  return { pass: incomplete.length === 0 && unexpected.length === 0, incomplete, unexpected, gone };
+  const ownershipGaps = inv.ownershipGaps;
+  return { pass: incomplete.length === 0 && unexpected.length === 0 && ownershipGaps.length === 0, incomplete, unexpected, gone, ownershipGaps };
 }
 
 /** Presentation only. */
@@ -374,6 +404,8 @@ export function renderActivation(inv: Inventory, verdict: ActivationVerdict | nu
     if (verdict.incomplete.length) lines.push("", `Incomplete (blocks): ${verdict.incomplete.join(", ")}`);
     lines.push("", `Unexpected executable items (block resume): ${verdict.unexpected.length}`);
     for (const u of verdict.unexpected) lines.push(`  ${u.population} ${u.id}`);
+    lines.push("", `Undecided ownership (blocks resume): ${verdict.ownershipGaps.length}`);
+    for (const g of verdict.ownershipGaps) lines.push(`  (${g.postcondition}) ${g.problem}: ${g.id}`);
     lines.push("", `Named but gone (listed only): ${verdict.gone.length}`);
     for (const g of verdict.gone) lines.push(`  ${g.population} ${g.id}`);
   }
diff --git a/lib/cutover/runbook.ts b/lib/cutover/runbook.ts
index 548b765..13bf0d9 100644
--- a/lib/cutover/runbook.ts
+++ b/lib/cutover/runbook.ts
@@ -14,7 +14,9 @@
 // writerSchema.ts): the registration import writes only drizzle/0018 schema;
 // payment ownership is bound after 0023; historical stock initialization has
 // ONE owner after 0029 (the backfill), whose own plan must be empty before
-// activation; residual decisions (admissions, holds) run on the final schema.
+// activation; residual decisions (admissions, holds) run on the final schema,
+// and the payments of the submissions they create are bound right after them
+// (`residual-payments`, Rev 4 A6b = B).
 //
 // D4-A / D5-A: nothing executes until activation. Collection apply plans
 // durable work and starts nothing; the activation inventory is taken after the
@@ -66,6 +68,7 @@ const M = {
   m0034: "0034_receipt_count_authority.sql",
   m0035: "0035_admission_run_slots.sql",
   m0036: "0036_recovery_rotation.sql",
+  m0037: "0037_notification_dispositions.sql",
 } as const;
 
 /** Every migration from 0017 on is applied in the pause (psql --single-transaction, ON_ERROR_STOP). */
@@ -205,6 +208,7 @@ export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
   migration(M.m0034, "exit 0; every registration with a stored count is `counted` (the census in its header)"),
   migration(M.m0035, "the census in its header returns 0 first"),
   migration(M.m0036),
+  migration(M.m0037),
   {
     kind: "step",
     id: "residual-decisions",
@@ -214,6 +218,32 @@ export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
     checks: "postconditions a and i empty (cutover-registrations --phase final shows them)",
     aborts: "an undecided residual",
   },
+  {
+    // Rev 4, Santi 17 Dec (A6b = B): an approved residual is a NEW accepted
+    // legacy submission with no payment decision, created after `bind`. Its
+    // payment is bound here, by the same sheet / bind / payments check — the
+    // approval file never names a payment. The activation gate (lib/cutover/
+    // activation.ts, postcondition j) refuses while any is unbound.
+    kind: "step",
+    id: "residual-payments",
+    sha: "f4@cutover",
+    runs: `${TSX} scripts/registration-ops.ts sheet --out <sheet-residual.csv> (it now lists the newly accepted submissions, each with its parcel's decision_id); a person fills payment on each new submission row (its PaymentIntent, or free); ${TSX} scripts/registration-ops.ts bind --file <sheet-residual.csv> --by <name> --write; then ${TSX} scripts/cutover-registrations.ts --phase payments until exit 0`,
+    needs: [M.m0020, M.m0023],
+    checks: "postconditions j and k empty: every submission in a paid state has a bound payment or an evidenced free",
+    aborts: "exit 1 (a refused binding, or j / k returns a row)",
+  },
+  {
+    // Rev 4, Santi 17 Dec (A7 remainder = B): a mapped historical notification
+    // `bind` could not attach to any parcel gets an audited disposition
+    // (parcel_dispositions kind `notification`, drizzle/0037).
+    kind: "step",
+    id: "notification-dispositions",
+    sha: "f4@cutover",
+    runs: `${TSX} scripts/cutover-registrations.ts --phase final (postcondition l lists every mapped notification neither bound nor disposed); per row that no parcel can be bound to: ${TSX} scripts/registration-ops.ts dispose-notification --notification <order id> --by <name> --evidence <why> (dry), then the same with --write`,
+    needs: [M.m0018, M.m0020, M.m0037],
+    checks: "postcondition l empty: every mapped notification bound to its parcel or disposed as unbindable, by whom and why",
+    aborts: "a refused disposition (exit 1): bind the row, or decide it again",
+  },
   {
     kind: "step",
     id: "stock-backfill",
@@ -238,7 +268,7 @@ export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
     sha: "f4@cutover",
     runs: `${TSX} scripts/cutover-registrations.ts --phase final`,
     needs: [M.m0033],
-    checks: "every postcondition a–k empty",
+    checks: "every postcondition a–l empty",
     aborts: "exit 1",
   },
   {
@@ -265,8 +295,8 @@ export const CUTOVER_RUNBOOK: readonly RunbookStep[] = [
     sha: "f4@cutover",
     runs: `${TSX} scripts/f4-activation-inventory.ts --draft <cutover-record.json>; a person reviews every item, removes what must not run (and gives it its native disposition), signs it (by, evidence); then --expected <cutover-record.json>`,
     needs: [M.m0033],
-    checks: "D4-A: every cron's executable population read completely; every item named in the signed record",
-    aborts: "exit ≠ 0: an unnamed executable item, or an incomplete population",
+    checks: "D4-A: every cron's executable population read completely; every item named in the signed record; Rev 4: no undecided ownership (postconditions j and l)",
+    aborts: "exit ≠ 0: an unnamed executable item, an incomplete population, a paid-state submission with no bound payment, or a mapped notification neither bound nor disposed",
   },
   {
     kind: "step",
diff --git a/lib/parcels/cutover.ts b/lib/parcels/cutover.ts
index ba159f0..ea571cd 100644
--- a/lib/parcels/cutover.ts
+++ b/lib/parcels/cutover.ts
@@ -19,7 +19,9 @@ import "server-only";
 //             `notification` columns are bound by `registration-ops bind`
 //             (needs 0020's binding columns and 0023's relation). Gate: j, k.
 //   final     AFTER every migration, the residual decisions and the stock
-//             backfill: EVERY postcondition a–k, read-only, before activation.
+//             backfill: EVERY postcondition a–l, read-only, before activation
+//             (l, Rev 4 A7: mapped notification history bound or disposed —
+//             the `notification` kind exists from drizzle/0037).
 //
 //   census       every order with any return state (confirmed rows, a
 //                shipment, a label, a locator) — enumerated from the tables,
@@ -42,11 +44,12 @@ import "server-only";
 //   history      (Q4) the census sheet's `notification` column binds an
 //                order's notification history to a registration; a mapped
 //                key becomes ONE `historical` effect (LEGACY_TRACKING_KEYS).
-//   postconditions a–k: SQL, every one must return zero rows; (i) reads the
+//   postconditions a–l: SQL, every one must return zero rows; (i) reads the
 //                persisted residual census (residual_census), never a file.
-//   ops items    unbound Stripe payments, unmapped / unbound notification
-//                history, legacy SELF returns awaiting tracking (A3): listed
-//                for a person, nothing sent.
+//   ops items    unbound Stripe payments, unmapped / unbound (undisposed)
+//                notification history, legacy SELF returns awaiting tracking
+//                (A3): listed for a person, nothing sent. Unbound MAPPED
+//                history also blocks at final (l) until bound or disposed.
 //
 // Providers are injected: the script passes the real Shopify/Amphora reads,
 // the tests pass fakes. `write: false` (the default) reads and reports and
@@ -452,6 +455,18 @@ export const LEGACY_TRACKING_KEYS = {
 
 export const isMappedTrackingKey = (key: string): key is TrackingKey => Object.hasOwn(LEGACY_TRACKING_KEYS, key);
 
+/** The mapped keys, as a SQL set (`n.key IN ${MAPPED_KEYS}`). */
+const MAPPED_KEYS = sql`(SELECT jsonb_array_elements_text(${JSON.stringify(Object.keys(LEGACY_TRACKING_KEYS))}::jsonb))`;
+
+/**
+ * Rev 4 A7 (drizzle/0037): a history row an operator disposed as unbindable.
+ * Read through `subject_id`, which 0037's target CHECK ties to
+ * `notification_order_id`, so readers at the 0018 boundary (the import's ops
+ * items, the binding) need no column 0018 lacks.
+ */
+const notificationDisposed = (orderId: SQL) =>
+  sql`EXISTS (SELECT 1 FROM parcel_dispositions d WHERE d.subject_kind = 'notification' AND d.subject_id = ${orderId})`;
+
 /**
  * The census sheet's `notification` confirmation → the order's notification
  * history bound to ONE registration (`bound_by`/`bound_at`), and, for a mapped
@@ -474,6 +489,10 @@ export async function bindNotificationHistory(
     : mapped.kind === "journey"
       ? sql`${milestoneKey(mapped.milestone)}::text`
       : sql`'incident:' || reg.fact_version::text`;
+  // Rev 4 A7: the history row is locked first, in its own statement, so this
+  // statement's fresh snapshot sees a disposition committed by
+  // `dispose-notification` (which takes the same lock): a row is bound XOR disposed.
+  const lock = sql`SELECT order_id FROM notification_history WHERE order_id = ${input.orderId} FOR UPDATE`;
   const statement = sql`
     WITH reg AS (
       SELECT r.id, r.order_id, r.fact_version FROM parcel_registrations r
@@ -483,6 +502,7 @@ export async function bindNotificationHistory(
       UPDATE notification_history n SET registration_id = reg.id, bound_by = ${input.by}, bound_at = now()
         FROM reg
        WHERE n.order_id = reg.order_id AND n.key = ${input.key} AND n.registration_id IS NULL
+         AND NOT ${notificationDisposed(sql`n.order_id`)}
       RETURNING n.order_id, n.key, n.locator, n.nudge_stage, n.copied_at),
     already AS (
       SELECT n.order_id, n.key, n.locator, n.nudge_stage, n.copied_at FROM notification_history n, reg
@@ -501,17 +521,19 @@ export async function bindNotificationHistory(
         FROM reg, h
       ON CONFLICT (registration_id, command_key) WHERE registration_id IS NOT NULL DO NOTHING
       RETURNING id)
-    SELECT assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`}),
+    SELECT assert_true(NOT ${notificationDisposed(sql`${input.orderId}`)}, ${`history-disposed:${input.orderId}`}),
+           assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`}),
            assert_true(EXISTS (SELECT 1 FROM ins)
                        OR EXISTS (SELECT 1 FROM shipment_effects e, reg
                                    WHERE e.registration_id = reg.id AND e.command_key = ${commandKey}
                                      AND e.state IN ('historical', 'confirmed')),
                        ${`history-milestone-already-planned:${input.orderId}`})`
         : sql`
-    SELECT assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`})`
+    SELECT assert_true(NOT ${notificationDisposed(sql`${input.orderId}`)}, ${`history-disposed:${input.orderId}`}),
+           assert_true(EXISTS (SELECT 1 FROM h), ${`history-not-bindable:${input.orderId}`})`
     }`;
   try {
-    await writeDb(job).transact([statement]);
+    await writeDb(job).transact([lock, statement]);
     return mapped ? `bound (${mapped.kind === "journey" ? milestoneKey(mapped.milestone) : "incident"} historical)` : "bound (unmapped: raw, ops item)";
   } catch (error) {
     const refused = refusal(error);
@@ -718,6 +740,14 @@ export const POSTCONDITIONS: Record<string, { what: string; query: () => SQL }>
         JOIN return_submissions s ON s.id = sp.submission_id
        WHERE sp.role = 'original' AND s.payment_id IS DISTINCT FROM sp.payment_id`,
   },
+  l: {
+    what: "notification history (Q4; Rev 4 A7, drizzle/0037): a mapped key neither bound to a registration nor disposed as unbindable (registration-ops dispose-notification)",
+    query: () => sql`
+      SELECT 'mapped notification neither bound nor disposed' AS problem, n.order_id AS id FROM notification_history n
+       WHERE n.key IN ${MAPPED_KEYS} AND n.registration_id IS NULL
+         AND NOT EXISTS (SELECT 1 FROM parcel_dispositions d
+                          WHERE d.subject_kind = 'notification' AND d.notification_order_id = n.order_id)`,
+  },
 };
 
 /**
@@ -728,12 +758,13 @@ export const POSTCONDITIONS: Record<string, { what: string; query: () => SQL }>
  *             drizzle/0018 schema. (a) and (i) wait for the residual
  *             decisions, which write admissions and holds (0029/0031).
  *   payments  j, k: payment ownership (0020) and its relation (0023).
- *   final     every one, before activation.
+ *   final     every one, before activation; (l) only here — an unbindable
+ *             notification's disposition needs drizzle/0037.
  */
 export const PHASE_POSTCONDITIONS = {
   import: ["b", "c", "d", "e", "f", "g", "h"],
   payments: ["j", "k"],
-  final: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"],
+  final: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"],
 } as const satisfies Record<string, ReadonlyArray<keyof typeof POSTCONDITIONS>>;
 export type CutoverPhase = keyof typeof PHASE_POSTCONDITIONS;
 
@@ -749,7 +780,7 @@ export type CutoverPhase = keyof typeof PHASE_POSTCONDITIONS;
  * drizzle/0018 schema only (the import phase).
  */
 export async function importOpsItems(): Promise<Record<string, any[]>> {
-  const mapped = sql`(SELECT jsonb_array_elements_text(${JSON.stringify(Object.keys(LEGACY_TRACKING_KEYS))}::jsonb))`;
+  const mapped = MAPPED_KEYS;
   return {
     unmappedHistory: rowsOf(
       await readQuery(sql`
@@ -760,7 +791,7 @@ export async function importOpsItems(): Promise<Record<string, any[]>> {
     unboundHistory: rowsOf(
       await readQuery(sql`
         SELECT n.order_id, n.key, n.locator FROM notification_history n
-         WHERE n.key IN ${mapped} AND n.registration_id IS NULL
+         WHERE n.key IN ${mapped} AND n.registration_id IS NULL AND NOT ${notificationDisposed(sql`n.order_id`)}
          ORDER BY n.order_id`)
     ),
     legacySelfAwaitingTracking: rowsOf(
diff --git a/lib/parcels/ops.ts b/lib/parcels/ops.ts
index 67f1b61..9cbb041 100644
--- a/lib/parcels/ops.ts
+++ b/lib/parcels/ops.ts
@@ -14,6 +14,9 @@ import "server-only";
 //   link                   join a submission to an existing parcel (a decision)
 //   dispose                a row (`line_dispositions`) or a discovered subject
 //                          (`parcel_dispositions`) — terminal, with evidence
+//   dispose-notification   a mapped historical notification no parcel can be
+//                          bound to (`parcel_dispositions` kind `notification`,
+//                          drizzle/0037) — terminal, with evidence
 //   allocate               split a short SKU: explicit reservations (trigger-capped)
 //   awaiting-registration  starts the §4 investigation clock
 //   release-stale          a stale `awaiting_payment` holder, abandoned only on
@@ -42,7 +45,7 @@ import {
 } from "@/lib/submissionStates";
 import { rowNotHeldBySettlement } from "@/lib/server/submissionScope";
 import { recordParcelDecision, type ParcelDecisionPayload } from "./legacyParcel";
-import { bindLegacyPayment, bindNotificationHistory, recordPendingDecisions } from "./cutover";
+import { bindLegacyPayment, bindNotificationHistory, isMappedTrackingKey, recordPendingDecisions } from "./cutover";
 import { MEMBERSHIP_CHANGED, registrationLocks, registrationMembers, rowHolders, rowLocks, withFrozenMembers } from "./locks";
 import { cancellationHeld } from "@/lib/cancellation/held";
 import { targetLostAlerts, targetLostStatement } from "@/lib/methodChange/target";
@@ -591,6 +594,62 @@ export async function disposeSubject(
   return `disposed ${input.kind} ${input.subjectId} as ${input.disposition}`;
 }
 
+/**
+ * Rev 4 A7 (Santi 17 Dec: B): a mapped historical notification that cannot be
+ * bound to any parcel, disposed with who decided it and why — a
+ * `parcel_dispositions` row of kind `notification` referencing the
+ * `notification_history` row by its id (`order_id`, its primary key;
+ * drizzle/0037). Postcondition l and the activation gate count an unbound
+ * mapped notification as resolved only through such a row.
+ *
+ * Refused (nothing written): an unknown id; a row with no key or an unmapped
+ * key (it suppresses nothing, so it is no gate item); a row already bound;
+ * a row already disposed. The write locks the history row first, as the
+ * binding does (lib/parcels/cutover.ts bindNotificationHistory), and its
+ * insert re-checks under that lock, so a row is bound XOR disposed.
+ */
+export const NOTIFICATION_DISPOSITION = "unbindable" as const;
+
+export async function disposeNotification(
+  job: SystemTarget,
+  input: { notificationId: string; by: string; evidence: string },
+  opts: { write: boolean }
+): Promise<string> {
+  need(input.by, "--by");
+  need(input.evidence, "--evidence");
+  const id = need(input.notificationId, "--notification");
+  const [n] = rowsOf(await readQuery(sql`SELECT order_id, key, locator, nudge_stage, copied_at, registration_id FROM notification_history WHERE order_id = ${id}`));
+  if (!n) return `refused: no notification_history row ${id}`;
+  if (n.key === null || !isMappedTrackingKey(String(n.key))) {
+    return `refused: notification ${id} has ${n.key === null ? "no key" : `the unmapped key ${n.key}`}: it suppresses nothing, so there is nothing to dispose`;
+  }
+  if (n.registration_id !== null) return `refused: notification ${id} is bound to registration ${n.registration_id}`;
+  const [prior] = rowsOf(await readQuery(sql`
+    SELECT id, decided_by, decided_at FROM parcel_dispositions WHERE subject_kind = 'notification' AND notification_order_id = ${id}`));
+  if (prior) return `refused: notification ${id} is already disposed (${prior.id}, by ${prior.decided_by})`;
+  if (!opts.write) return `would dispose notification ${id} (key ${n.key}) as ${NOTIFICATION_DISPOSITION}`;
+  const evidence = { note: input.evidence, key: n.key, locator: n.locator, nudge_stage: n.nudge_stage, copied_at: n.copied_at };
+  try {
+    await writeDb(job).transact([
+      sql`SELECT order_id FROM notification_history WHERE order_id = ${id} FOR UPDATE`,
+      sql`
+        WITH ins AS (
+          INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, notification_order_id, disposition, evidence, decided_by)
+          SELECT n.order_id, 'notification', n.order_id, n.order_id, ${NOTIFICATION_DISPOSITION}, ${JSON.stringify(evidence)}::jsonb, ${input.by}
+            FROM notification_history n
+           WHERE n.order_id = ${id} AND n.registration_id IS NULL
+          ON CONFLICT (subject_kind, subject_id) DO NOTHING
+          RETURNING id)
+        SELECT assert_true(EXISTS (SELECT 1 FROM ins), ${`notification-not-disposable:${id}`})`,
+    ]);
+  } catch (error: any) {
+    const pg = error?.cause?.code ? error.cause : error;
+    if (pg?.code === "RG001") return `refused: ${pg.message}`;
+    throw error;
+  }
+  return `disposed notification ${id} as ${NOTIFICATION_DISPOSITION}`;
+}
+
 /**
  * Split a short SKU by hand: one `allocation` reservation per named row, of
  * that row's WHOLE parcel quantity (a reservation is never partial — Codex
diff --git a/scripts/registration-ops.ts b/scripts/registration-ops.ts
index 4d0534d..a6bdba3 100644
--- a/scripts/registration-ops.ts
+++ b/scripts/registration-ops.ts
@@ -19,6 +19,9 @@
  *   dispose (a row)       --row <productsorder id> --disposition not-a-return|paid-outside|no-payment-decided --by --evidence
  *   dispose (a subject)   --order <id> --kind shopify_return|amphora_record|label --subject <id>
  *                         --disposition never-shipped|historical-settled|duplicate-record --by --evidence
+ *   dispose-notification  --notification <notification_history id = its order id> --by --evidence
+ *                         Rev 4 A7, after drizzle/0037: a mapped historical notification no
+ *                         parcel can be bound to (postcondition l); a refusal exits 1
  *   allocate              --registration <id> --sku <sku> --rows <po,po>  (each row's whole quantity) --by --evidence
  *   awaiting-registration --registration <id> --by
  *   release-stale         --submission <id> --by
@@ -64,6 +67,7 @@ async function main() {
       locator: { type: "string" },
       carrier: { type: "string" },
       investigation: { type: "string" },
+      notification: { type: "string" },
       resolution: { type: "string" },
       command: { type: "string" },
       confirmed: { type: "boolean" },
@@ -105,6 +109,10 @@ async function main() {
         ? await ops.disposeRow(job, { productsorderId: Number(v.row), disposition: need(v.disposition, "disposition"), by, evidence }, write)
         : await ops.disposeSubject(job, { orderId: need(v.order, "order"), kind: need(v.kind, "kind"), subjectId: need(v.subject, "subject"), disposition: need(v.disposition, "disposition"), by, evidence }, write);
       break;
+    case "dispose-notification":
+      result = await ops.disposeNotification(job, { notificationId: need(v.notification, "notification"), by, evidence }, write);
+      if (typeof result === "string" && result.startsWith("refused")) process.exitCode = 1;
+      break;
     case "allocate":
       result = await ops.allocate(job, {
         registrationId: need(v.registration, "registration"),
0001_return_tracking_state.sql
0002_delivery_address.sql
0003_exchange_of.sql
0004_ops_alerts.sql
0005_receipt_shortfalls.sql
0006_return_submissions.sql
0007_settlement_operations.sql
0008_settlement_lease_generation.sql
0009_settlement_reconciliation.sql
0010_settlement_approvals.sql
0011_reconciliation_identity.sql
0012_reconciliation_void.sql
0013_tracking_verification.sql
0014_settlement_holds.sql
0015_no_exchange_reservation.sql
0016_operator_hold.sql
0016a_submission_cancel_audit.sql
0017_return_lifecycle.sql
0018_parcel_registrations.sql
0019_parcel_registrations_validate.sql
0020_customer_paths_and_observation.sql
0021_track17_auto_check.sql
0022_self_woken_attempt.sql
0023_submission_payments.sql
0024_payment_refunds.sql
0025_method_changes.sql
0026_cancel_commands_and_collection.sql
0027_collection_requests.sql
0028_gateway_key_fences.sql
0029_amphora_stock_holds.sql
0030_email_language_and_command_payload.sql
0031_settlement_admissions.sql
0032_provider_identity.sql
0033_identity_conflict_resolution.sql
0034_receipt_count_authority.sql
0035_admission_run_slots.sql
0036_recovery_rotation.sql
0037_notification_dispositions.sql

exec
/bin/zsh -lc "rg -n 'notification_history|parcel_dispositions|payment_provenance|payment_id' drizzle/00{18,20,23}*; nl -ba lib/parcels/ops.ts | sed -n '125,225p;335,457p'; nl -ba lib/parcels/cutover.ts | sed -n '374,445p;718,743p'; rg -n 'notification_history' lib scripts -l; rg -n 'transact|isolation' db/drizzle.ts; rg -n 'exit|refused|need\\(' scripts/{registration-ops,cutover-registrations,f4-activation-inventory}.ts" in /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
 succeeded in 476ms:
drizzle/0020_customer_paths_and_observation.sql:32:ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "payment_id" uuid;
drizzle/0020_customer_paths_and_observation.sql:33:-- 'paid' (a payment_id) | 'free' (none, nothing was charged). NULL before acceptance.
drizzle/0020_customer_paths_and_observation.sql:34:ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "payment_provenance" text;
drizzle/0020_customer_paths_and_observation.sql:37:  FOREIGN KEY ("payment_id", "order_id") REFERENCES "order_payments" ("id", "order_id");
drizzle/0020_customer_paths_and_observation.sql:38:CREATE INDEX IF NOT EXISTS "return_submissions_payment_idx" ON "return_submissions" ("payment_id")
drizzle/0020_customer_paths_and_observation.sql:39:  WHERE "payment_id" IS NOT NULL;
drizzle/0020_customer_paths_and_observation.sql:63:   SET "payment_id" = p."id", "payment_provenance" = 'paid'
drizzle/0020_customer_paths_and_observation.sql:66:   AND s."provenance" <> 'legacy' AND s."payment_id" IS NULL;
drizzle/0020_customer_paths_and_observation.sql:67:UPDATE "return_submissions" s SET "payment_provenance" = 'free'
drizzle/0020_customer_paths_and_observation.sql:68: WHERE s."provenance" <> 'legacy' AND s."payment_id" IS NULL AND s."stripe_charge_cents" = 0
drizzle/0020_customer_paths_and_observation.sql:69:   AND s."state" NOT IN ('awaiting_payment', 'superseded', 'abandoned') AND s."payment_provenance" IS NULL;
drizzle/0020_customer_paths_and_observation.sql:71:ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_payment_provenance_check";
drizzle/0020_customer_paths_and_observation.sql:72:ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_payment_provenance_check"
drizzle/0020_customer_paths_and_observation.sql:73:  CHECK ("payment_provenance" IS NULL OR "payment_provenance" IN ('paid', 'free'));
drizzle/0020_customer_paths_and_observation.sql:77:  CHECK (("payment_provenance" IS DISTINCT FROM 'paid' OR "payment_id" IS NOT NULL)
drizzle/0020_customer_paths_and_observation.sql:78:     AND ("payment_provenance" IS DISTINCT FROM 'free' OR "payment_id" IS NULL));
drizzle/0020_customer_paths_and_observation.sql:85:         OR ("stripe_charge_cents" = 0) = ("payment_id" IS NULL));
drizzle/0020_customer_paths_and_observation.sql:204:ALTER TABLE "notification_history" ADD COLUMN IF NOT EXISTS "bound_by" text;
drizzle/0020_customer_paths_and_observation.sql:205:ALTER TABLE "notification_history" ADD COLUMN IF NOT EXISTS "bound_at" timestamp with time zone;
drizzle/0020_customer_paths_and_observation.sql:206:ALTER TABLE "notification_history" DROP CONSTRAINT IF EXISTS "notification_history_bound_check";
drizzle/0020_customer_paths_and_observation.sql:207:ALTER TABLE "notification_history" ADD CONSTRAINT "notification_history_bound_check"
drizzle/0020_customer_paths_and_observation.sql:226:     AND ("payment_bound_by" IS NULL OR "payment_provenance" IS NOT NULL));
drizzle/0023_submission_payments.sql:5:-- payment_id`, drizzle/0020 Q1). A method change can add a second one (the
drizzle/0023_submission_payments.sql:11:--                    row `return_submissions.payment_id` points at, which stays
drizzle/0023_submission_payments.sql:19:-- changes. Old code keeps writing `payment_id` only — so this migration ships
drizzle/0023_submission_payments.sql:26:  "payment_id" uuid NOT NULL,
drizzle/0023_submission_payments.sql:31:  PRIMARY KEY ("submission_id", "payment_id"),
drizzle/0023_submission_payments.sql:36:    FOREIGN KEY ("payment_id", "order_id") REFERENCES "order_payments" ("id", "order_id"),
drizzle/0023_submission_payments.sql:45:CREATE INDEX IF NOT EXISTS "submission_payments_payment_idx" ON "submission_payments" ("payment_id");
drizzle/0023_submission_payments.sql:48:INSERT INTO "submission_payments" ("submission_id", "payment_id", "order_id", "role")
drizzle/0023_submission_payments.sql:49:SELECT s."id", s."payment_id", s."order_id", 'original'
drizzle/0023_submission_payments.sql:51: WHERE s."payment_id" IS NOT NULL
drizzle/0023_submission_payments.sql:52:ON CONFLICT ("submission_id", "payment_id") DO NOTHING;
drizzle/0023_submission_payments.sql:58:              WHERE s.payment_id IS NOT NULL
drizzle/0023_submission_payments.sql:60:                                 WHERE sp.submission_id = s.id AND sp.payment_id = s.payment_id
drizzle/0023_submission_payments.sql:62:    RAISE EXCEPTION '0023: a submission payment_id has no original submission_payments row';
drizzle/0018_parcel_registrations.sql:17:--   parcel_dispositions
drizzle/0018_parcel_registrations.sql:19:--   notification_history   the verbatim order-level notification evidence.
drizzle/0018_parcel_registrations.sql:260:CREATE TABLE IF NOT EXISTS "notification_history" (
drizzle/0018_parcel_registrations.sql:268:  CONSTRAINT "notification_history_registration_fk"
drizzle/0018_parcel_registrations.sql:402:CREATE TABLE IF NOT EXISTS "parcel_dispositions" (
drizzle/0018_parcel_registrations.sql:411:  CONSTRAINT "parcel_dispositions_subject_uq" UNIQUE ("subject_kind", "subject_id")
drizzle/0018_parcel_registrations.sql:536:ALTER TABLE "notification_history" DROP CONSTRAINT IF EXISTS "notification_history_registration_fk";
drizzle/0018_parcel_registrations.sql:537:ALTER TABLE "notification_history" ADD CONSTRAINT "notification_history_registration_fk"
   125	export async function sheet(order?: string): Promise<string> {
   126	  const evidence = rowsOf(
   127	    await readQuery(sql`
   128	      SELECT order_id, subject_kind, subject_id, payload FROM cutover_evidence
   129	       WHERE subject_kind IN ('shopify_return', 'amphora_record', 'label')
   130	         ${order ? sql`AND order_id = ${order}` : sql``}
   131	       ORDER BY order_id, subject_kind, subject_id`)
   132	  );
   133	  const byOrder = new Map<string, any[]>();
   134	  for (const e of evidence) byOrder.set(String(e.order_id), [...(byOrder.get(String(e.order_id)) ?? []), e]);
   135	  const payments = new Map<string, string[]>();
   136	  for (const p of rowsOf(
   137	    await readQuery(sql`SELECT order_id, subject_id FROM cutover_evidence WHERE subject_kind = 'stripe_payment'
   138	                          ${order ? sql`AND order_id = ${order}` : sql``} ORDER BY subject_id`)
   139	  )) {
   140	    payments.set(String(p.order_id), [...(payments.get(String(p.order_id)) ?? []), String(p.subject_id)]);
   141	  }
   142	  const history = new Map(
   143	    rowsOf(
   144	      await readQuery(sql`SELECT order_id, key FROM notification_history WHERE key IS NOT NULL
   145	                            ${order ? sql`AND order_id = ${order}` : sql``}`)
   146	    ).map((h) => [String(h.order_id), String(h.key)])
   147	  );
   148	  // F4: the legacy submissions recorded so far, by the Shopify return they
   149	  // travel in — and (R1-A7) the parcel decision of the registration they are
   150	  // linked to.
   151	  const legacySubs = new Map<string, Array<{ id: string; returnId: string; decisionId: string | null }>>();
   152	  for (const r of rowsOf(
   153	    await readQuery(sql`
   154	      SELECT DISTINCT s.order_id, s.id, k.shopify_return_id, pr.decision_id FROM return_submissions s
   155	        JOIN registration_links k ON k.submission_id = s.id AND k.order_id = s.order_id
   156	        LEFT JOIN parcel_registrations pr ON pr.id = k.registration_id AND pr.order_id = k.order_id
   157	       WHERE s.provenance = 'legacy' ${order ? sql`AND s.order_id = ${order}` : sql``}
   158	       ORDER BY s.order_id, k.shopify_return_id, s.id`)
   159	  )) {
   160	    const o = String(r.order_id);
   161	    legacySubs.set(o, [
   162	      ...(legacySubs.get(o) ?? []),
   163	      { id: String(r.id), returnId: String(r.shopify_return_id), decisionId: r.decision_id ? String(r.decision_id) : null },
   164	    ]);
   165	  }
   166	  // R1-A7: the operator's recorded decisions (`decide`), by the subjects they
   167	  // name — the sheet round-trips their grouping and ids, never re-derives it.
   168	  const decisions = new Map<string, { id: string; sheetParcel: string }>();
   169	  const decisionById = new Map<string, { id: string; sheetParcel: string }>();
   170	  for (const d of rowsOf(
   171	    await readQuery(sql`
   172	      SELECT id, order_id, evidence FROM parcel_decisions
   173	       WHERE evidence ? 'sheetParcel' AND evidence ? 'subjects' ${order ? sql`AND order_id = ${order}` : sql``}`)
   174	  )) {
   175	    const ev = typeof d.evidence === "string" ? JSON.parse(d.evidence) : d.evidence;
   176	    const entry = { id: String(d.id), sheetParcel: String(ev.sheetParcel) };
   177	    decisionById.set(entry.id, entry);
   178	    for (const subject of (ev.subjects ?? []) as string[]) decisions.set(`${d.order_id}|${subject}`, entry);
   179	  }
   180	  const lines = [SHEET_COLUMNS.join(",")];
   181	  for (const [orderId, items] of Array.from(byOrder)) {
   182	    const count = (k: string) => items.filter((i) => i.subject_kind === k).length;
   183	    const single = count("shopify_return") === 1 && count("amphora_record") <= 1 && count("label") <= 1;
   184	    const amphora = items.find((i) => i.subject_kind === "amphora_record");
   185	    const label = items.find((i) => i.subject_kind === "label");
   186	    items.forEach((item, n) => {
   187	      const recorded = decisions.get(`${orderId}|${item.subject_kind}:${item.subject_id}`) ?? null;
   188	      const suggestion = recorded ? recorded.sheetParcel : single ? `${orderId}-1` : `${orderId}-${n + 1}`;
   189	      const ret = single ? amphora?.payload : item.subject_kind === "amphora_record" ? item.payload : null;
   190	      lines.push(
   191	        [
   192	          orderId,
   193	          item.subject_kind,
   194	          item.subject_id,
   195	          suggestion,
   196	          recorded ? recorded.sheetParcel : "",
   197	          // Suggested lane: an Amphora record → AMPHORA; a Correos label alone → CORREOS.
   198	          ret ? "AMPHORA" : label || item.subject_kind === "label" ? "CORREOS" : "",
   199	          ret?.id ?? "",
   200	          single ? label?.subject_id ?? "" : item.subject_kind === "label" ? item.subject_id : "",
   201	          item.subject_kind === "label" ? item.payload?.trackingNumber ?? "" : "",
   202	          item.subject_kind === "label" ? "CORREOS" : ret?.carrier ?? "",
   203	          "",
   204	          ret?.internal_status ?? "",
   205	          "",
   206	          single ? history.get(orderId) ?? "" : "",
   207	          "",
   208	          recorded ? recorded.id : "",
   209	        ]
   210	          .map(csvCell)
   211	          .join(",")
   212	      );
   213	    });
   214	    const subs = legacySubs.get(orderId) ?? [];
   215	    for (const sub of subs) {
   216	      // R1-A7: a submission row names the decision of the parcel it is linked to.
   217	      const recorded = sub.decisionId ? decisionById.get(sub.decisionId) ?? null : null;
   218	      const n = items.findIndex((i) => i.subject_kind === "shopify_return" && String(i.subject_id) === sub.returnId);
   219	      const suggestion = recorded ? recorded.sheetParcel : single ? `${orderId}-1` : n >= 0 ? `${orderId}-${n + 1}` : "";
   220	      const prefill = subs.length === 1 && payments.get(orderId)?.length === 1 ? payments.get(orderId)![0] : "";
   221	      lines.push(
   222	        [orderId, "submission", sub.id, suggestion, recorded ? recorded.sheetParcel : "", "", "", "", "", "", "", "", prefill, "", "", recorded ? recorded.id : ""]
   223	          .map(csvCell)
   224	          .join(",")
   225	      );
   335	  payload: ParcelDecisionPayload
   336	): Promise<{ decisionId: string | null; problems: string[] }> {
   337	  const ids = distinct(members, "decision_id");
   338	  if (ids.length === 0) return { decisionId: null, problems: ["no decision_id on its rows (regenerate the sheet after the parcel was decided and recorded)"] };
   339	  if (ids.length > 1) return { decisionId: null, problems: [`several decision_id values (${ids.join(", ")})`] };
   340	  if (members.some((m) => !m.decision_id)) return { decisionId: null, problems: ["a row without the parcel's decision_id"] };
   341	  const [d] = rowsOf(await readQuery(sql`SELECT id, order_id, payload, evidence FROM parcel_decisions WHERE id::text = ${ids[0]}`));
   342	  if (!d) return { decisionId: null, problems: [`decision ${ids[0]} is not recorded`] };
   343	  const problems: string[] = [];
   344	  const ev = typeof d.evidence === "string" ? JSON.parse(d.evidence) : d.evidence ?? {};
   345	  const recordedPayload = typeof d.payload === "string" ? JSON.parse(d.payload) : d.payload;
   346	  if (String(d.order_id) !== orderId) problems.push(`decision ${ids[0]} is order ${d.order_id}'s`);
   347	  if (String(ev.sheetParcel) !== parcel) problems.push(`decision ${ids[0]} was recorded as parcel ${ev.sheetParcel}, not ${parcel}`);
   348	  const canon = (v: unknown) => JSON.stringify(v, Object.keys(v as object).sort());
   349	  if (canon(recordedPayload) !== canon(payload)) problems.push(`the rows' parcel differs from decision ${ids[0]} as recorded`);
   350	  const recordedSubjects = ((ev.subjects ?? []) as string[]).filter((x) => !x.startsWith("submission:")).sort();
   351	  const sheetSubjects = members.filter((m) => m.subject_kind !== "submission").map((m) => `${m.subject_kind}:${m.subject_id}`).sort();
   352	  if (JSON.stringify(recordedSubjects) !== JSON.stringify(sheetSubjects)) {
   353	    problems.push(`membership differs from decision ${ids[0]}: recorded ${recordedSubjects.join(" ") || "(none)"}, sheet ${sheetSubjects.join(" ") || "(none)"}`);
   354	  }
   355	  return { decisionId: String(d.id), problems };
   356	}
   357	
   358	/**
   359	 * The operator's sheet → decisions (F4 cutover B6, D1-A: deciding is
   360	 * separated from recording and from binding). Rows sharing a `parcel` value
   361	 * are ONE parcel: its Shopify returns, and at most one Amphora record, label,
   362	 * method. One decision per parcel; a parcel whose rows disagree refuses.
   363	 * Nothing is recorded here: inside the cutover pause the import phase
   364	 * records every pending decision through the historical import writer
   365	 * (`cutover-registrations --phase import --write`); after the cutover,
   366	 * `record` does it through the live writer. drizzle/0018 schema only.
   367	 */
   368	export async function decide(job: SystemTarget, text: string, by: string, opts: { write: boolean }): Promise<DecideOutcome[]> {
   369	  need(by, "--by");
   370	  const out: DecideOutcome[] = [];
   371	  for (const [parcel, members] of Array.from(sheetParcels(text))) {
   372	    const decided = payloadOf(members);
   373	    if (!decided.ok) {
   374	      out.push({ parcel, orderId: decided.orderId, decisionId: null, result: `refused: ${decided.problems.join("; ")}` });
   375	      continue;
   376	    }
   377	    const { orderId, payload } = decided;
   378	    if (!opts.write) {
   379	      out.push({ parcel, orderId, decisionId: null, result: `would decide ${JSON.stringify(payload)}` });
   380	      continue;
   381	    }
   382	    // Idempotent per sheet parcel: the same parcel decided again is found, not duplicated.
   383	    const decisionId =
   384	      (await decisionOfSheetParcel(orderId, payload, parcel)) ??
   385	      (await recordParcelDecision(job as any, {
   386	        orderId,
   387	        payload,
   388	        decidedBy: by,
   389	        evidence: { sheetParcel: parcel, subjects: members.map((m) => `${m.subject_kind}:${m.subject_id}`), note: distinct(members, "evidence_note") },
   390	      }));
   391	    out.push({ parcel, orderId, decisionId, result: "decided" });
   392	  }
   393	  return out;
   394	}
   395	
   396	/** After the cutover (final schema): every pending decision recorded through the LIVE writer. */
   397	export async function record(job: SystemTarget, only?: string): Promise<Array<{ decisionId: string; outcome: string }>> {
   398	  return recordPendingDecisions(job, only);
   399	}
   400	
   401	/**
   402	 * The sheet's human bindings, AFTER drizzle/0023 (D1-A: payment ownership
   403	 * needs 0020's columns and 0023's relation; a notification's historical
   404	 * effect needs 0020's registration-owned effects):
   405	 *   `payment`       on a `submission` row (one per legacy submission, listed
   406	 *                   by `sheet` once the import recorded the parcels): the
   407	 *                   PaymentIntent (cutover evidence) THAT submission was paid
   408	 *                   with, or `free` (Q1/F4);
   409	 *   `notification`  the order's notification-history key, on the rows of the
   410	 *                   ONE parcel the customer was told about (Q4).
   411	 * The parcel must already be recorded (its decision has a registration).
   412	 */
   413	export async function bind(job: SystemTarget, text: string, by: string, opts: { write: boolean }): Promise<DecideOutcome[]> {
   414	  need(by, "--by");
   415	  const out: DecideOutcome[] = [];
   416	  for (const [parcel, members] of Array.from(sheetParcels(text))) {
   417	    const decided = payloadOf(members);
   418	    if (!decided.ok) {
   419	      out.push({ parcel, orderId: decided.orderId, decisionId: null, result: `refused: ${decided.problems.join("; ")}` });
   420	      continue;
   421	    }
   422	    const { orderId, payload } = decided;
   423	    const problems: string[] = [];
   424	    // Q1 / F4: a payment is bound per SUBMISSION, on its own row (its id):
   425	    // `free` or a PaymentIntent this order's Stripe evidence holds. The
   426	    // submission must be a legacy one travelling in one of THIS parcel's
   427	    // Shopify returns.
   428	    const intents = new Set(
   429	      rowsOf(await readQuery(sql`SELECT subject_id FROM cutover_evidence WHERE subject_kind = 'stripe_payment' AND order_id = ${orderId}`))
   430	        .map((r) => String(r.subject_id))
   431	    );
   432	    const subRows = members.filter((m) => m.subject_kind === "submission");
   433	    const ofParcel = new Set(
   434	      subRows.length === 0
   435	        ? []
   436	        : rowsOf(
   437	            await readQuery(sql`
   438	              SELECT s.id FROM return_submissions s
   439	                JOIN registration_links k ON k.submission_id = s.id AND k.order_id = s.order_id
   440	               WHERE s.order_id = ${orderId} AND s.provenance = 'legacy'
   441	                 AND k.shopify_return_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(payload.returns)}::jsonb))`)
   442	          ).map((r) => String(r.id))
   443	    );
   444	    for (const m of members) {
   445	      if (m.subject_kind === "submission" && !ofParcel.has(m.subject_id)) {
   446	        problems.push(`submission ${m.subject_id} is not a legacy submission of this parcel's Shopify returns`);
   447	      }
   448	      if (!m.payment) continue;
   449	      if (m.subject_kind !== "submission") problems.push(`payment on a ${m.subject_kind} row (decide it on its submission row)`);
   450	      else if (m.payment !== "free" && !intents.has(m.payment)) problems.push(`payment ${m.payment} is not a Stripe payment read for order ${orderId}`);
   451	    }
   452	    // Q4: the notification confirmation names the order's recorded key exactly.
   453	    const notified = distinct(members, "notification");
   454	    if (notified.length > 1) problems.push("several notification values");
   455	    if (notified.length === 1) {
   456	      const [h] = rowsOf(await readQuery(sql`SELECT key FROM notification_history WHERE order_id = ${orderId}`));
   457	      if (!h || h.key !== notified[0]) problems.push(`notification ${notified[0]} is not order ${orderId}'s recorded key`);
   374	  if (!input.by.trim()) throw new Error("a payment binding names who decided it");
   375	  const sub = sql`
   376	    sub AS (
   377	      SELECT s.id, s.payment_id, s.payment_provenance FROM return_submissions s
   378	       WHERE s.id = ${input.submissionId}::uuid AND s.order_id = ${input.orderId}
   379	         AND EXISTS (SELECT 1 FROM registration_links k WHERE k.submission_id = s.id AND k.order_id = s.order_id)
   380	       FOR UPDATE)`;
   381	  const one = sql`assert_true((SELECT count(*) FROM sub) = 1, ${`payment-no-such-legacy-submission:${input.submissionId}`})`;
   382	  const statement =
   383	    input.payment === "free"
   384	      ? sql`
   385	          WITH ${sub},
   386	          upd AS (
   387	            UPDATE return_submissions s
   388	               SET payment_provenance = 'free', payment_bound_by = ${input.by},
   389	                   payment_evidence = ${JSON.stringify({ ...input.evidence, decision: "free" })}::jsonb
   390	              FROM sub WHERE s.id = sub.id AND sub.payment_provenance IS NULL
   391	            RETURNING s.id)
   392	          SELECT ${one},
   393	                 assert_true(EXISTS (SELECT 1 FROM upd) OR EXISTS (SELECT 1 FROM sub WHERE sub.payment_provenance = 'free'),
   394	                             ${`payment-bound-otherwise:${input.submissionId}`})`
   395	      : sql`
   396	          WITH ${sub},
   397	          ev AS (
   398	            SELECT e.payload FROM cutover_evidence e
   399	             WHERE e.subject_kind = 'stripe_payment' AND e.subject_id = ${input.payment} AND e.order_id = ${input.orderId}
   400	               AND e.payload ->> 'status' = 'succeeded'),
   401	          ins AS (
   402	            INSERT INTO order_payments (order_id, stripe_payment_intent, provenance, evidence)
   403	            SELECT ${input.orderId}, ${input.payment}, 'legacy_evidence',
   404	                   jsonb_build_object('source', 'cutover_evidence:stripe_payment', 'stripe', ev.payload)
   405	              FROM ev WHERE (SELECT count(*) FROM sub) = 1
   406	            ON CONFLICT (stripe_payment_intent) DO NOTHING
   407	            RETURNING id),
   408	          pay AS (
   409	            SELECT id FROM ins
   410	            UNION ALL
   411	            SELECT p.id FROM order_payments p WHERE p.stripe_payment_intent = ${input.payment} AND p.order_id = ${input.orderId}),
   412	          upd AS (
   413	            UPDATE return_submissions s
   414	               SET payment_id = (SELECT id FROM pay LIMIT 1), payment_provenance = 'paid', payment_bound_by = ${input.by},
   415	                   payment_evidence = ${JSON.stringify({ ...input.evidence, decision: "paid", stripePaymentIntent: input.payment })}::jsonb
   416	              FROM sub WHERE s.id = sub.id AND sub.payment_provenance IS NULL AND EXISTS (SELECT 1 FROM ev)
   417	                         AND EXISTS (SELECT 1 FROM pay)
   418	            RETURNING s.id, s.payment_id),
   419	          -- R3-1 (change-method B1): the bound payment is the submission's
   420	          -- original row of the authoritative relation, in this statement.
   421	          sp AS (
   422	            INSERT INTO submission_payments (submission_id, payment_id, order_id, role)
   423	            SELECT upd.id, upd.payment_id, ${input.orderId}, 'original' FROM upd
   424	            RETURNING 1)
   425	          SELECT ${one},
   426	                 assert_true(EXISTS (SELECT 1 FROM ev), ${`payment-no-succeeded-stripe-evidence:${input.payment}`}),
   427	                 assert_true(EXISTS (SELECT 1 FROM upd) OR EXISTS (SELECT 1 FROM sub JOIN pay ON pay.id = sub.payment_id),
   428	                             ${`payment-bound-otherwise:${input.submissionId}`})`;
   429	  try {
   430	    await writeDb(job).transact([statement]);
   431	    return input.payment === "free" ? "free" : `paid ${input.payment}`;
   432	  } catch (error) {
   433	    const refused = refusal(error);
   434	    if (refused) return refused;
   435	    throw error;
   436	  }
   437	}
   438	
   439	// ── Q4: legacy notification history → milestones ─────────────────────────
   440	
   441	/**
   442	 * EVERY legacy `orders.last_tracking_key` value the old tracking code wrote
   443	 * (lib/trackingUpdate.ts `TrackingKey`; `satisfies` makes a value added
   444	 * there fail to compile here), mapped to what it told the customer in the
   445	 * new vocabulary: a journey milestone, or an incident. A stored value not in
   718	                          WHERE d.productsorder_id = c.productsorder_id AND d.disposition = 'no-payment-decided')`,
   719	  },
   720	  j: {
   721	    what: "payment ownership (Q1): a submission in a paid state with neither a payment nor an evidenced no-payment; an order's frozen PaymentIntent with no Stripe evidence",
   722	    query: () => sql`
   723	      SELECT 'paid-state submission with no payment and not free' AS problem, s.id::text AS id FROM return_submissions s
   724	       WHERE ${paymentTaken(sql`s`)} AND s.payment_id IS NULL AND s.payment_provenance IS DISTINCT FROM 'free'
   725	      UNION ALL
   726	      SELECT 'snapshot PaymentIntent with no Stripe evidence', o.order_id FROM order_return_snapshots o
   727	       WHERE o.order_columns ->> 'stripe_payment_intent' IS NOT NULL
   728	         AND NOT EXISTS (SELECT 1 FROM cutover_evidence e
   729	                          WHERE e.subject_kind = 'stripe_payment' AND e.subject_id = o.order_columns ->> 'stripe_payment_intent')`,
   730	  },
   731	  k: {
   732	    what: "payment relation (change-method R3-1): a submission's payment_id without its original submission_payments row, or an original row that is not its payment_id",
   733	    query: () => sql`
   734	      SELECT 'payment_id without its original row' AS problem, s.id::text AS id FROM return_submissions s
   735	       WHERE s.payment_id IS NOT NULL
   736	         AND NOT EXISTS (SELECT 1 FROM submission_payments sp
   737	                          WHERE sp.submission_id = s.id AND sp.payment_id = s.payment_id AND sp.role = 'original')
   738	      UNION ALL
   739	      SELECT 'original row that is not the payment_id', sp.submission_id::text FROM submission_payments sp
   740	        JOIN return_submissions s ON s.id = sp.submission_id
   741	       WHERE sp.role = 'original' AND s.payment_id IS DISTINCT FROM sp.payment_id`,
   742	  },
   743	  l: {
scripts/registration-ops.ts
lib/parcels/cutover.ts
lib/parcels/ops.ts
4:import { transactionsOver, type RunTransaction } from "./transactions";
38: * builder has update/insert/delete), not `execute`, `transaction`, `batch`,
59: * Neon's driver-level transaction: its non-interactive `sql.transaction`,
61: * The only piece of `transact` / `readQuery` that tests substitute.
64:  const results: any[] = await sql.transaction(
68:    { fullResults: true, isolationLevel: mode.isolationLevel, readOnly: mode.readOnly }
73:const transactions = transactionsOver(neonTransaction);
76: * A handle that can write: the full drizzle handle, plus `transact`, which
77: * runs `statements` as ONE non-interactive Postgres transaction and returns
80: * neon-http cannot hold a transaction open across round trips, so there is no
81: * interactive `db.transaction(async tx => …)` here, ever. What it can do is
89:export type WriteDb = typeof full & { transact(statements: SQL[]): Promise<any[][]> };
92:  transact: (statements: SQL[]) => transactions.transact(statements),
110: * there is no execute, transaction or session to reach anything else.
125: * own transaction — and takes no SQL, so it reaches nothing but ops_alerts.
130:    (await transactions.transact([opsAlertInsert(alert)]))[0] ?? [],
137: * Run ONE raw statement inside a Postgres `READ ONLY` transaction (the Neon
138: * driver's own `transaction([...], { readOnly: true })`) and return
144: * ("cannot execute … in a read-only transaction"). The boundary test (rule 6,
146: * Built by db/transactions.ts, the same code the Postgres tests run.
149:  return transactions.readQuery(statement);
scripts/cutover-registrations.ts:69:    process.exit(1);
scripts/cutover-registrations.ts:76:  process.exit(1);
scripts/f4-activation-inventory.ts:33:    process.exitCode = inventory.populations.every((p) => p.complete) ? 0 : 2;
scripts/f4-activation-inventory.ts:39:    process.exitCode = 2;
scripts/f4-activation-inventory.ts:44:  process.exitCode = verdict.pass ? 0 : 2;
scripts/f4-activation-inventory.ts:48:  .then(() => process.exit(process.exitCode ?? 0))
scripts/f4-activation-inventory.ts:51:    process.exit(1);
scripts/registration-ops.ts:24: *                         parcel can be bound to (postcondition l); a refusal exits 1
scripts/registration-ops.ts:90:      writeFileSync(need(v.out, "out"), await ops.sheet(v.order));
scripts/registration-ops.ts:94:      result = await ops.decide(job, readFileSync(need(v.file, "file"), "utf8"), by, write);
scripts/registration-ops.ts:102:      result = await ops.bind(job, readFileSync(need(v.file, "file"), "utf8"), by, write);
scripts/registration-ops.ts:105:      result = await ops.link(job, { registrationId: need(v.registration, "registration"), submissionId: need(v.submission, "submission"), shopifyReturnId: need(v.return, "return"), by, evidence }, write);
scripts/registration-ops.ts:109:        ? await ops.disposeRow(job, { productsorderId: Number(v.row), disposition: need(v.disposition, "disposition"), by, evidence }, write)
scripts/registration-ops.ts:110:        : await ops.disposeSubject(job, { orderId: need(v.order, "order"), kind: need(v.kind, "kind"), subjectId: need(v.subject, "subject"), disposition: need(v.disposition, "disposition"), by, evidence }, write);
scripts/registration-ops.ts:113:      result = await ops.disposeNotification(job, { notificationId: need(v.notification, "notification"), by, evidence }, write);
scripts/registration-ops.ts:114:      if (typeof result === "string" && result.startsWith("refused")) process.exitCode = 1;
scripts/registration-ops.ts:118:        registrationId: need(v.registration, "registration"),
scripts/registration-ops.ts:119:        sku: need(v.sku, "sku"),
scripts/registration-ops.ts:120:        rows: need(v.rows, "rows").split(",").map((po) => {
scripts/registration-ops.ts:129:      result = await ops.awaitingRegistration(job, { registrationId: need(v.registration, "registration"), by }, write);
scripts/registration-ops.ts:133:      result = await ops.releaseStale({ submissionId: need(v.submission, "submission"), by }, staleSettler((id) => systemTarget(id, "registration-ops")), write);
scripts/registration-ops.ts:137:      result = await ops.releaseFailed(job, { submissionId: need(v.submission, "submission"), by, evidence }, write);
scripts/registration-ops.ts:141:      const order = need(v.order, "order");
scripts/registration-ops.ts:142:      const attempt = need(v.attempt, "attempt");
scripts/registration-ops.ts:149:      result = released ? `released the number of attempt ${attempt}` : `refused: attempt ${attempt} holds no number of order ${order}`;
scripts/registration-ops.ts:153:      result = await ops.resolveShortfall(job, { shortfallId: need(v.shortfall, "shortfall"), by, evidence }, write);
scripts/registration-ops.ts:156:      result = await ops.bindShortfall(job, { shortfallId: need(v.shortfall, "shortfall"), registrationId: need(v.registration, "registration"), by }, write);
scripts/registration-ops.ts:159:      result = await ops.reissue(job, { registrationId: need(v.registration, "registration"), labelId: v.label ? Number(v.label) : null, locator: v.locator ?? null, carrier: v.carrier ?? null, by, evidence }, write);
scripts/registration-ops.ts:164:      result = await ops.cancelRegistration(job, { registrationId: need(v.registration, "registration"), by }, { ...cancelProviders, finish }, write);
scripts/registration-ops.ts:170:      result = await ops.resolveCancel(job, { commandId: need(v.command, "command"), verdict, by, evidence: evidence ?? "" }, write);
scripts/registration-ops.ts:174:      result = await ops.resolveInvestigation(job, { investigationId: need(v.investigation, "investigation"), resolution: need(v.resolution, "resolution"), by, evidence }, write);
scripts/registration-ops.ts:181:  // R1-A7: a refused parcel is an unresolved required decision or binding —
scripts/registration-ops.ts:182:  // the runbook's step aborts on it, so the command exits non-zero.
scripts/registration-ops.ts:184:  const refused = unresolvedOf(result);
scripts/registration-ops.ts:185:  if (refused.length > 0) {
scripts/registration-ops.ts:186:    console.error(`${refused.length} parcel(s) refused: ${refused.join(", ")}`);
scripts/registration-ops.ts:187:    process.exitCode = 1;
scripts/registration-ops.ts:192:  .then(() => process.exit(process.exitCode ?? 0))
scripts/registration-ops.ts:195:    process.exit(1);

exec
/bin/zsh -lc "rg -n 'isolation|Committed' db/transactions.ts; nl -ba lib/parcels/ops.ts | sed -n '250,310p;458,506p'; rg -n 'notification_history|postconditions|ok:' lib/parcels/cutover.ts; sed -n '200,228p' drizzle/0020*; sed -n '402,412p' drizzle/0018*; nl -ba lib/cutover/runbook.ts | sed -n '151,185p;211,219p'; rg -n 'residual|approveFile|exit' scripts/reconcile-legacy.ts; rg -n 'paymentTaken' lib/submissionStates.ts; git diff b1dad22..d585f6c -- docs/superpowers/plans/2026-12-16-f4-merge-main.md | head -35" in /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
 succeeded in 283ms:
12:export type TransactionMode = { isolationLevel: "ReadCommitted"; readOnly: boolean };
37:      run(statements.map(compile), { isolationLevel: "ReadCommitted", readOnly: false }),
40:      const [rows] = await run([compile(statement)], { isolationLevel: "ReadCommitted", readOnly: true });
   250	      if (ch === "\r" && text[i + 1] === "\n") i += 1;
   251	      row.push(cell);
   252	      cell = "";
   253	      if (row.some((c) => c !== "")) records.push(row);
   254	      row = [];
   255	    } else cell += ch;
   256	  }
   257	  if (cell !== "" || row.length) {
   258	    row.push(cell);
   259	    if (row.some((c) => c !== "")) records.push(row);
   260	  }
   261	  const [header, ...body] = records;
   262	  if (!header || header.join(",") !== SHEET_COLUMNS.join(",")) throw new Error(`sheet header must be ${SHEET_COLUMNS.join(",")}`);
   263	  return body.map((cells, n) => {
   264	    if (cells.length !== SHEET_COLUMNS.length) throw new Error(`sheet line ${n + 2}: expected ${SHEET_COLUMNS.length} columns`);
   265	    return Object.fromEntries(SHEET_COLUMNS.map((c, i) => [c, cells[i].trim()])) as any;
   266	  });
   267	}
   268	
   269	export type DecideOutcome = { parcel: string; orderId: string; decisionId: string | null; result: string };
   270	
   271	/** The operator's sheet, grouped by its `parcel` column (rows with no parcel are not decided). */
   272	function sheetParcels(text: string): Map<string, Array<Record<(typeof SHEET_COLUMNS)[number], string>>> {
   273	  const rows = parseSheet(text);
   274	  const parcels = new Map<string, typeof rows>();
   275	  for (const r of rows) if (r.parcel) parcels.set(r.parcel, [...(parcels.get(r.parcel) ?? []), r]);
   276	  return parcels as any;
   277	}
   278	
   279	const distinct = (members: Array<Record<string, string>>, k: (typeof SHEET_COLUMNS)[number]) =>
   280	  Array.from(new Set(members.map((m) => m[k]).filter(Boolean)));
   281	
   282	/** One sheet parcel's decision payload, or why the rows disagree. */
   283	function payloadOf(members: Array<Record<string, string>>): { ok: true; orderId: string; payload: ParcelDecisionPayload } | { ok: false; orderId: string; problems: string[] } {
   284	  const orders = new Set(members.map((m) => m.order_id));
   285	  const one = (k: (typeof SHEET_COLUMNS)[number]) => distinct(members, k);
   286	  const problems: string[] = [];
   287	  if (orders.size !== 1) problems.push("rows of several orders");
   288	  // locator / carrier / carrier_url / status are shown for the operator only:
   289	  // the registration's facts come from the evidence (R3-4, Codex F16).
   290	  for (const k of ["method", "amphora_return_id", "label_id"] as const) {
   291	    if (one(k).length > 1) problems.push(`several ${k} values`);
   292	  }
   293	  const method = one("method")[0];
   294	  if (!method || !["CORREOS", "AMPHORA", "SELF"].includes(method)) problems.push(`method ${method ?? "(none)"}`);
   295	  const returns = members.filter((m) => m.subject_kind === "shopify_return").map((m) => m.subject_id);
   296	  if (returns.length === 0) problems.push("no Shopify return");
   297	  const orderId = members[0].order_id;
   298	  if (problems.length) return { ok: false, orderId, problems };
   299	  return {
   300	    ok: true,
   301	    orderId,
   302	    payload: {
   303	      returns: returns.sort(),
   304	      method: method as ParcelDecisionPayload["method"],
   305	      amphoraReturnId: one("amphora_return_id")[0] ?? null,
   306	      labelId: one("label_id")[0] ? Number(one("label_id")[0]) : null,
   307	    },
   308	  };
   309	}
   310	
   458	    }
   459	    const recorded = await recordedDecisionOf(parcel, members, orderId, payload);
   460	    problems.push(...recorded.problems);
   461	    const decisionId = recorded.problems.length === 0 ? recorded.decisionId : null;
   462	    const [registration] = decisionId
   463	      ? rowsOf(await readQuery(sql`SELECT id FROM parcel_registrations WHERE decision_id = ${decisionId}::uuid`))
   464	      : [];
   465	    if (decisionId && !registration) problems.push("the parcel is not recorded yet (decide, then the import phase or `record`)");
   466	    if (problems.length) {
   467	      out.push({ parcel, orderId, decisionId, result: `refused: ${problems.join("; ")}` });
   468	      continue;
   469	    }
   470	    const paymentsOf = members.filter((m) => m.payment).map((m) => ({ submissionId: m.subject_id, payment: m.payment }));
   471	    if (!opts.write) {
   472	      const extra = [
   473	        ...paymentsOf.map((p) => `payment ${p.submissionId}: would bind ${p.payment}`),
   474	        ...notified.map((k) => `notification: would bind ${k}`),
   475	      ];
   476	      out.push({ parcel, orderId, decisionId, result: extra.join("; ") || "nothing to bind" });
   477	      continue;
   478	    }
   479	    const bindings: string[] = [];
   480	    for (const p of paymentsOf) {
   481	      const evidence = { sheetParcel: parcel, decisionId, note: distinct(members, "evidence_note")[0] ?? null };
   482	      bindings.push(`payment ${p.submissionId}: ${await bindLegacyPayment(job, { orderId, submissionId: p.submissionId, payment: p.payment, by, evidence })}`);
   483	    }
   484	    if (notified.length === 1) {
   485	      bindings.push(`notification: ${await bindNotificationHistory(job, { orderId, registrationId: String(registration.id), key: notified[0], by })}`);
   486	    }
   487	    out.push({ parcel, orderId, decisionId, result: bindings.join("; ") || "nothing to bind" });
   488	  }
   489	  return out;
   490	}
   491	
   492	// ── link / dispose / allocate / awaiting ─────────────────────────────────────
   493	
   494	/** Join a submission to an existing live parcel (an operator decision, with its Shopify return). */
   495	export async function link(
   496	  job: SystemTarget,
   497	  input: { registrationId: string; submissionId: string; shopifyReturnId: string; by: string; evidence: string },
   498	  opts: { write: boolean }
   499	): Promise<string> {
   500	  need(input.by, "--by");
   501	  need(input.evidence, "--evidence");
   502	  const [reg] = rowsOf(await readQuery(sql`SELECT id, order_id, state FROM parcel_registrations WHERE id = ${input.registrationId}`));
   503	  if (!reg || reg.state !== "live") return `refused: registration ${input.registrationId} is not live`;
   504	  if (!opts.write) return `would link submission ${input.submissionId} to ${input.registrationId}`;
   505	  const decisionId = randomUUID();
   506	  const linked = await withFrozenMembers(() => registrationMembers(input.registrationId), (members) => writeDb(job).transact([
15://             binding. Gate: postconditions b–h (f is what 0019 validates).
34://                `notification_history` verbatim, unbound — BEFORE decisions;
47://   postconditions a–l: SQL, every one must return zero rows; (i) reads the
83:  orderReturns(orderGid: string): Promise<{ ok: true; returns: ShopifyReturnRead[] } | { ok: false; error: string }>;
91:  paymentIntent(id: string): Promise<{ ok: true; intent: StripePaymentRead } | { ok: false; error: string }>;
214:      INSERT INTO notification_history (order_id, registration_id, key, locator, nudge_stage, source)
343:// ── postconditions ──────────────────────────────────────────────────────────
495:  const lock = sql`SELECT order_id FROM notification_history WHERE order_id = ${input.orderId} FOR UPDATE`;
502:      UPDATE notification_history n SET registration_id = reg.id, bound_by = ${input.by}, bound_at = now()
508:      SELECT n.order_id, n.key, n.locator, n.nudge_stage, n.copied_at FROM notification_history n, reg
519:             jsonb_build_object('source', 'notification_history', 'legacy_key', h.key, 'locator', h.locator,
691:         AND NOT EXISTS (SELECT 1 FROM notification_history n WHERE n.order_id = o.id)`,
746:      SELECT 'mapped notification neither bound nor disposed' AS problem, n.order_id AS id FROM notification_history n
754: * Which postconditions each phase gates on (D1-A): only those whose schema
787:        SELECT n.order_id, n.key, n.locator, n.registration_id FROM notification_history n
793:        SELECT n.order_id, n.key, n.locator FROM notification_history n
830:/** The postconditions one phase gates on, each read on its own. */
846:  postconditions: Record<string, any[]>;
849:  ok: boolean;
852:const verdict = (postconditions: Record<string, any[]>) => Object.values(postconditions).every((rows) => rows.length === 0);
886:  const postconditions = await checkPostconditions("import");
888:    phase: "import", orders: orders.length, evidenceRead, evidenceWritten, decisions, shortfalls, postconditions,
889:    opsItems: await importOpsItems(), ok: verdict(postconditions),
907:  const postconditions = await checkPostconditions("payments");
910:    postconditions, opsItems: await paymentOpsItems(), ok: verdict(postconditions),
916:  const postconditions = await checkPostconditions("final");
918:    phase: "final", orders: 0, evidenceRead: 0, evidenceWritten: 0, decisions: [], shortfalls: null, postconditions,
919:    opsItems: { ...(await importOpsItems()), ...(await paymentOpsItems()) }, ok: verdict(postconditions),
    -- F2 (Codex whole-branch review): a live parcel with no stored Amphora return.
    'no_amphora_link'));

-- ── notification history: the human binding to a registration (R8, Q4) ───
ALTER TABLE "notification_history" ADD COLUMN IF NOT EXISTS "bound_by" text;
ALTER TABLE "notification_history" ADD COLUMN IF NOT EXISTS "bound_at" timestamp with time zone;
ALTER TABLE "notification_history" DROP CONSTRAINT IF EXISTS "notification_history_bound_check";
ALTER TABLE "notification_history" ADD CONSTRAINT "notification_history_bound_check"
  CHECK (("bound_by" IS NULL) = ("bound_at" IS NULL)
     AND ("bound_by" IS NULL OR "registration_id" IS NOT NULL));

-- ── cutover: legacy payment ownership from evidence (Q1, T10) ────────────
-- The cutover reads each order's frozen PaymentIntent at Stripe, BY ID, and
-- stores the read write-once as evidence like every other provider read.
ALTER TABLE "cutover_evidence" DROP CONSTRAINT IF EXISTS "cutover_evidence_subject_kind_check";
ALTER TABLE "cutover_evidence" ADD CONSTRAINT "cutover_evidence_subject_kind_check"
  CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label', 'order_returns', 'stripe_payment'));
-- A legacy submission's payment is a human decision on the census sheet's
-- `payment` column: who bound it, and the evidence they bound it on (the
-- Stripe read, or the evidenced no-payment). Portal submissions own theirs
-- through the paid-acceptance statement and leave these NULL.
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "payment_bound_by" text;
ALTER TABLE "return_submissions" ADD COLUMN IF NOT EXISTS "payment_evidence" jsonb;
ALTER TABLE "return_submissions" DROP CONSTRAINT IF EXISTS "return_submissions_payment_bound_check";
ALTER TABLE "return_submissions" ADD CONSTRAINT "return_submissions_payment_bound_check"
  CHECK (("payment_bound_by" IS NULL) = ("payment_evidence" IS NULL)
     AND ("payment_bound_by" IS NULL OR "payment_provenance" IS NOT NULL));
CREATE TABLE IF NOT EXISTS "parcel_dispositions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" text NOT NULL,
  "subject_kind" text NOT NULL CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label')),
  "subject_id" text NOT NULL,
  "disposition" text NOT NULL CHECK ("disposition" IN ('never-shipped', 'historical-settled', 'duplicate-record')),
  "evidence" jsonb NOT NULL,
  "decided_by" text NOT NULL,
  "decided_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "parcel_dispositions_subject_uq" UNIQUE ("subject_kind", "subject_id")
);
   151	    before: M.m0019,
   152	    checks: "every pending decision recorded through the HISTORICAL IMPORT writer (no language, no stock hold); postconditions b–h empty (f is what 0019 validates)",
   153	    aborts: "exit 1 (a postcondition returns a row)",
   154	  },
   155	  migration(M.m0019, "exit 0 (every open shortfall bound)", "an open shortfall is unbound: back to import-record"),
   156	  migration(M.m0020),
   157	  {
   158	    kind: "step",
   159	    id: "tracking-collisions",
   160	    sha: "none",
   161	    runs: "drizzle/0021's guard query, read-only: attempts claiming one carrier number under the canonical key",
   162	    needs: [M.m0017, M.m0020],
   163	    before: M.m0021,
   164	    checks: "zero rows",
   165	    aborts: "a collision: release or decide the number by hand (registration-ops release-number) before 0021",
   166	  },
   167	  migration(M.m0021),
   168	  migration(M.m0022),
   169	  migration(M.m0023),
   170	  {
   171	    kind: "step",
   172	    id: "payment-evidence",
   173	    sha: "f4@cutover",
   174	    runs: `${TSX} scripts/cutover-registrations.ts --phase payments (dry), then --write`,
   175	    needs: [M.m0020, M.m0023],
   176	    checks: "every census order's frozen PaymentIntent read at Stripe by id and stored",
   177	    aborts: "a PaymentIntent unreadable (no partial evidence)",
   178	  },
   179	  {
   180	    kind: "step",
   181	    id: "bind",
   182	    sha: "f4@cutover",
   183	    runs: `${TSX} scripts/registration-ops.ts sheet --out <sheet.csv> (now one row per legacy submission); a person fills payment / notification; registration-ops.ts bind --file <sheet.csv> --by <name> --write; then cutover-registrations --phase payments until exit 0`,
   184	    needs: [M.m0020, M.m0023],
   185	    checks: "postconditions j and k empty; unbound payments listed for a person",
   211	  migration(M.m0037),
   212	  {
   213	    kind: "step",
   214	    id: "residual-decisions",
   215	    sha: "f4@cutover",
   216	    runs: `${TSX} scripts/reconcile-legacy.ts --population residual-census --out <residual.csv> --by <name> --write; a person writes approvals.csv for the admitted rows they approve; ${TSX} scripts/reconcile-legacy.ts --population residual-census --out <residual-approved.csv> --approve-file <approvals.csv> --by <name> --write; every other admitted row: registration-ops dispose --disposition no-payment-decided`,
   217	    needs: [M.m0018, M.m0029, M.m0030, M.m0031, M.m0034, M.m0035],
   218	    checks: "postconditions a and i empty (cutover-registrations --phase final shows them)",
   219	    aborts: "an undecided residual",
65: *     --out <file.csv> [--population settled|unrefunded-unowned|residual-census] [--write]
119:    "approve-file": args.approveFile ?? undefined,
211:  const census = values.population === "residual-census";
213:    ? rec.residualCensusPopulation(facts, await terminalStates())
369:    // The residual listing: what each unowned row still needs (postcondition a).
370:    const residual = [["productsorder_id", "order_id", "order_number", "class", "needs"].join(",")];
372:      residual.push([line.productsorderId, line.orderId, line.orderNumber, c.cls, rec.residualNeed(line, c)].map(csvCell).join(","));
374:    writeFileSync(`${values.out}.residual.csv`, residual.join("\n") + "\n");
375:    console.error(`residual (unrefunded-unowned): ${values.out}.residual.csv — ${out.length}`);
381:  // reads. Run by the R1 populations at the end, and by the residual census's
440:    const records = out.map(({ line, c }) => rec.residualCensusRecord(line, c));
442:    console.error(`residual census: ${records.length} rows classified, ${admitting.length} admit a payment`);
445:      // The approval invocation (runbook residual-decisions, second command):
453:      console.error(`residual census recorded: ${n} rows`);
544:  .then(() => process.exit(process.exitCode ?? 0))
547:    process.exit(1);
131:export const paymentTaken = (s: SQL) =>
diff --git a/docs/superpowers/plans/2026-12-16-f4-merge-main.md b/docs/superpowers/plans/2026-12-16-f4-merge-main.md
index 5cc586d..1e38c39 100644
--- a/docs/superpowers/plans/2026-12-16-f4-merge-main.md
+++ b/docs/superpowers/plans/2026-12-16-f4-merge-main.md
@@ -125,7 +125,7 @@ FOUNDATION; keeping two paths would be the PATCH.
 - `amphoraListing` tests cover the by-id and /orders readers.
 
 **M14. `AUTO_APPROVE_MAX_PER_RUN`** counts lines on main and submissions under F4. Prod is 25 (read 16 Dec).
-- At cutover it is set to 5 for the first armed F4 runs, then raised after the first runs are checked.
+- At cutover it is set to 5 for the first armed F4 runs, then raised after the first runs are checked. *(Rev 4 R1-A11: set through the activation record, `lib/cutover/activationConfig.ts`.)*
 - Per-run "threw" alerts get deduplicated by run day (follow-up F-E, not a cutover gate).
 
 ## Order of work, and the gates
@@ -136,14 +136,14 @@ FOUNDATION; keeping two paths would be the PATCH.
 3. ONE whole-branch Codex code review against this plan, judging FOUNDATION or PATCH per mechanism.
 4. Cutover gates, carried from the F4 records:
    - the stray command from main before 0017;
-   - migrations 0017 → 0029 in the pause, before the code serves;
+   - ~~migrations 0017 → 0029 in the pause, before the code serves;~~ *superseded by Rev 4: migrations 0017 → 0037, in the runbook's order (lib/cutover/runbook.ts);*
    - drain the registration commands before 0026;
    - TRACK17_TOKEN and its quota;
    - a live check of approve-without-carrier;
    - the stock-hold backfill (dry, then `--write`);
    - a Neon-branch E2E of the `#RSV-` read-back;
    - the M4 roster check;
-   - `AUTO_APPROVE_MAX_PER_RUN=5`;
+   - ~~`AUTO_APPROVE_MAX_PER_RUN=5`;~~ *superseded by Rev 4 R1-A11: the recorded activation configuration (cap 5), checked by `scripts/f4-verify-config.ts`;*
    - arm.
 5. Santi's go for every production step.
 
@@ -174,7 +174,7 @@ The exact sequence is proven end to end on a Neon branch restored from prod (sch
 **R2-2 (P0-2, the cap).**
 - `admit` returns a typed result: `{submissionId, admittedLineIds, operationIds, disposition}`.
 - The cap counts committed admissions at commit time, before dispatch. A later rejection, hold or throw does not return capacity.
-- An uncertain commit (the connection is lost after COMMIT is sent) is read back from the ledger by `submissionId` before the next candidate.

web search: 
web search: 'successive' in https://www.postgresql.org/docs/current/transaction-iso.html
web search: 
web search: 'successive' in https://www.postgresql.org/docs/current/transaction-iso.html
exec
/bin/zsh -lc "nl -ba scripts/cutover-registrations.ts | tail -51; nl -ba lib/parcels/cutover.ts | sed -n '210,224p;889,912p'; rg -n 'unresolvedOf|refused.*test|function need' lib/parcels/ops.ts; sed -n '127,135p' lib/submissionStates.ts; rg -n 'SELF|notification: \"\"|operatorSheet|method:' tests/cutoverRegistrations.test.ts | head -36; nl -ba scripts/reconcile-legacy.ts | sed -n '437,460p;486,542p'; rg -n 'stray|0017|inventory-final' lib/cutover/runbook.ts; sed -n '75,91p;178,190p' scripts/registration-ops.ts" in /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
 succeeded in 162ms:
    27	 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cutover-registrations.ts \
    28	 *     --phase import|payments|final [--write] [--order <orders.id>]
    29	 */
    30	import "dotenv/config";
    31	import { parseArgs } from "node:util";
    32	import { describeErrorWithStack } from "@/lib/describeError";
    33	
    34	async function main() {
    35	  const { values } = parseArgs({
    36	    options: {
    37	      phase: { type: "string" },
    38	      write: { type: "boolean", default: false },
    39	      order: { type: "string" },
    40	    },
    41	  });
    42	  const cutover = await import("@/lib/parcels/cutover");
    43	  const { cutoverProviders } = await import("@/lib/parcels/providers");
    44	  const { systemTarget } = await import("@/lib/server/identity");
    45	  const job = systemTarget("cutover-registrations");
    46	  const opts = { write: values.write ?? false, order: values.order };
    47	  const report =
    48	    values.phase === "import"
    49	      ? await cutover.runRegistrationImport(job, cutoverProviders, opts)
    50	      : values.phase === "payments"
    51	        ? await cutover.runPaymentEvidence(job, cutoverProviders, opts)
    52	        : values.phase === "final" && !values.write
    53	          ? await cutover.checkFinal()
    54	          : null;
    55	  if (!report) throw new Error("--phase import|payments|final is required (final is read-only)");
    56	  console.log(`${report.phase.toUpperCase()} ${values.write ? "WRITE" : "DRY RUN"}: ${report.orders} orders, ${report.evidenceRead} evidence items read, ${report.evidenceWritten} stored`);
    57	  for (const d of report.decisions) console.log(`decision ${d.decisionId}: ${d.outcome}`);
    58	  if (report.shortfalls) console.log(`shortfalls bound: ${report.shortfalls.bound}; unmatched: ${report.shortfalls.unmatched.join(", ") || "none"}`);
    59	  for (const [key, rows] of Object.entries(report.postconditions)) {
    60	    console.log(`(${key}) ${cutover.POSTCONDITIONS[key].what}: ${rows.length}`);
    61	    for (const row of rows.slice(0, 50)) console.log(`    ${JSON.stringify(row)}`);
    62	  }
    63	  for (const [key, rows] of Object.entries(report.opsItems)) {
    64	    console.log(`ops item ${key}: ${rows.length}`);
    65	    for (const row of rows) console.log(`    ${JSON.stringify(row)}`);
    66	  }
    67	  if (!report.ok) {
    68	    console.error(`POSTCONDITIONS FAIL (${report.phase}) — fix each item with its registration-ops command and run again.`);
    69	    process.exit(1);
    70	  }
    71	  console.log(`all ${report.phase} postconditions hold`);
    72	}
    73	
    74	main().catch((error) => {
    75	  console.error(describeErrorWithStack(error));
    76	  process.exit(1);
    77	});
   210	      ON CONFLICT (order_id) DO NOTHING`);
   211	    // Verbatim, and UNBOUND (Codex F16): which parcel a past notification was
   212	    // about is not inferred from a locator match — no decision binds it here.
   213	    await writeDb(job).execute(sql`
   214	      INSERT INTO notification_history (order_id, registration_id, key, locator, nudge_stage, source)
   215	      SELECT o.id, NULL::uuid, o.last_tracking_key, o.last_tracking_locator, COALESCE(o.tracking_nudge_stage, 0), 'orders'
   216	        FROM orders o
   217	       WHERE o.id = ${orderId} AND (o.last_tracking_key IS NOT NULL OR o.tracking_nudge_stage > 0)
   218	      ON CONFLICT (order_id) DO NOTHING`);
   219	  }
   220	}
   221	
   222	/**
   223	 * Legacy SELF tracking → an attempt on the order's ONE live SELF shipment,
   224	 * write-once, keeping what was recorded (Codex F8): the attempt id is
   889	    opsItems: await importOpsItems(), ok: verdict(postconditions),
   890	  };
   891	}
   892	
   893	/**
   894	 * PAYMENTS phase — after drizzle/0023: every census order's frozen
   895	 * PaymentIntent read at Stripe by id and stored write-once; then j and k.
   896	 * The bindings themselves are the operator's (`registration-ops bind`).
   897	 */
   898	export async function runPaymentEvidence(
   899	  job: SystemTarget,
   900	  providers: PaymentProviders,
   901	  opts: { write: boolean; order?: string }
   902	): Promise<PhaseReport> {
   903	  const orders = await censusOrders(opts.order);
   904	  const items: EvidenceItem[] = [];
   905	  for (const order of orders) items.push(...(await readPaymentEvidence(providers, order)));
   906	  const evidenceWritten = opts.write ? await storeEvidence(job, items) : 0;
   907	  const postconditions = await checkPostconditions("payments");
   908	  return {
   909	    phase: "payments", orders: orders.length, evidenceRead: items.length, evidenceWritten, decisions: [], shortfalls: null,
   910	    postconditions, opsItems: await paymentOpsItems(), ok: verdict(postconditions),
   911	  };
   912	}
1361:export function unresolvedOf(result: unknown): string[] {
export const mayBeConfirmed = (s: SQL) => stateIn(s, CONF);

/** PAID: a payment was taken for it (a Stripe redelivery is a no-op). A
 *  cancelled submission counts only when it stored the PaymentIntent it took. */
export const paymentTaken = (s: SQL) =>
  sql`(${stateIn(s, PAID_WITHOUT_INTENT)} OR (${stateIn(s, CANCELLED)} AND ${s}.stripe_payment_intent IS NOT NULL))`;

/** SETTLE: settlement may admit, plan, hold, demand and pay it. */
export const settlementEligible = (s: SQL) => stateIn(s, SETTLE);
7:// CORREOS (label), AMPHORA, SELF with an Amphora ticket and an order-level
153:  // SELF: an Amphora ticket and the customer's tracking on the order —
156:  await order("400", { method: "SELF", locator: "TRK400", carrier: "NACEX", attempt: ATTEMPT_400, verifiedBy: "ops" });
159:  await order("410", { method: "SELF", locator: "TRK410", carrier: "DHL", attempt: ATTEMPT_410 });
162:  await order("420", { method: "SELF", locator: "TRK420", carrier: "UPS", attempt: null, verifiedBy: "amphora" });
209:  const decided = await (await ops()).decide(sys as any, await operatorSheet(), "santi", { write: true });
224:async function operatorSheet(): Promise<string> {
233:    if (["400", "410", "420"].includes(r.order_id)) r.method = "SELF";
270:  const bound = await (await ops()).bind(sys as any, await operatorSheet(), "santi", { write: true });
329:    // SELF (Codex F8): each order's tracking became an attempt on its SELF
347:    // The SELF parcels take the carrier from the Amphora read; Amphora's record carries none here.
455:    const onReturn = parseSheet(await operatorSheet()).filter((r) => r.order_id === "300");
458:    const rows = parseSheet(await operatorSheet()).filter((r) => r.order_id === "300");
506:    await (await ops()).decide(sys as any, await operatorSheet(), "santi", { write: true });
508:    const [out] = await (await ops()).bind(sys as any, await csvOf((await ops()).parseSheet(await operatorSheet()).filter((r) => r.order_id === "300")), "santi", { write: true });
527:    const rows = parseSheet(await operatorSheet()).map((r) => (r.order_id === "400" && r.subject_kind === "submission" ? { ...r, payment: "free" } : r));
577:    const rows = parseSheet(await operatorSheet()).map((r) => (r.order_id === "300" ? { ...r, notification: "" } : r));
603:    await bind(sys as any, await csvOf(parseSheet(await operatorSheet()).map((r) => (r.order_id === "300" ? { ...r, notification: "" } : r))), "santi", { write: true });
664:  it("A3: a legacy SELF return submitted with no tracking is an ops item, nothing sent", async () => {
881:    await (await ops()).bind(sys as any, await operatorSheet(), "santi", { write: true });
927:    await (await ops()).bind(sys as any, await operatorSheet(), "santi", { write: true });
   437	    // classified; --write persists the census the cutover's postcondition (i)
   438	    // validates. It writes nothing else: each admitting row is then decided by
   439	    // --approve-file or `registration-ops dispose --disposition no-payment-decided`.
   440	    const records = out.map(({ line, c }) => rec.residualCensusRecord(line, c));
   441	    const admitting = records.filter((r) => r.admits);
   442	    console.error(`residual census: ${records.length} rows classified, ${admitting.length} admit a payment`);
   443	    for (const r of admitting) console.error(`  row ${r.productsorderId} (order ${r.orderId}): ${r.basis}, up to ${r.capCents} cents`);
   444	    if (approvalRows.length > 0) {
   445	      // The approval invocation (runbook residual-decisions, second command):
   446	      // the census was recorded by the first; this one decides admitted rows.
   447	      await runApprovals();
   448	      return;
   449	    }
   450	    if (values.write) {
   451	      const { recordResidualCensus } = await import("@/lib/parcels/cutover");
   452	      const n = await recordResidualCensus(job, records, by);
   453	      console.error(`residual census recorded: ${n} rows`);
   454	    }
   455	    return;
   456	  }
   457	
   458	  // #8: the PENDING null-action lines (outside R1: never classified, never
   459	  // written) listed read-only with what Shopify shows, for D3.
   460	  {
   486	          const stripe = (await import("@/lib/stripe")).stripeClient();
   487	          const sessions: import("@/lib/settlement/legacyFunding").StripeSession[] = [];
   488	          for await (const s of stripe.checkout.sessions.list({ limit: 100 })) {
   489	            sessions.push({ id: s.id, payment_status: s.payment_status ?? null, metadata: (s.metadata ?? null) as any });
   490	          }
   491	          stripeRead = { ok: true, sessions };
   492	        } catch (e: any) {
   493	          stripeRead = { ok: false, error: describeError(e) };
   494	        }
   495	      }
   496	      return stripeRead;
   497	    };
   498	    const orderOfLine = new Map(facts.map((f) => [f.productsorderId, f.orderId]));
   499	    for (const members of Array.from(groups.values())) {
   500	      // An already-recorded exchange is listed for R2 only: never recorded twice.
   501	      // Only on a return Shopify confirmed is this order's (returnOwnership).
   502	      const recorded = members.filter(
   503	        (m) =>
   504	          (m.c.cls === "paid" || m.c.cls === "ambiguous") &&
   505	          !swapCandidates.has(m.line.productsorderId) &&
   506	          rec.returnOwnedRead(m.line, returnReads.get(m.line.returnId ?? "") ?? { ok: false, error: "not read" })
   507	      );
   508	      if (recorded.length === 0) continue;
   509	      const t = await termsFor(recorded);
   510	      const label = `${members[0].line.orderNumber} ${members[0].line.returnId}`;
   511	      if (!t.ok) {
   512	        console.error(`NOT recorded ${label}: ${t.held}`);
   513	        continue;
   514	      }
   515	      const funding = new Map<number, import("@/lib/settlement/reconcileLedger").LineFunding>();
   516	      for (const m of recorded) {
   517	        if (m.c.cls === "paid" && m.c.evidence?.lane === "exchange") {
   518	          funding.set(
   519	            m.line.productsorderId,
   520	            legacyFundingOf(m.line.orderId, await stripeSessions(), decisions, (po) => orderOfLine.get(po) ?? null)
   521	          );
   522	        }
   523	      }
   524	      const record = reconciliationRecord(
   525	        t.terms,
   526	        recorded.map((m) => ({ line: m.line, classification: m.c, customerGid: m.customerGid })),
   527	        by,
   528	        undefined,
   529	        funding
   530	      );
   531	      const done = await recordReconciliation(job, t.order, t.terms, record);
   532	      console.error(
   533	        `${done.recorded ? "recorded" : "already recorded / refused"} ${label}: ` +
   534	          `${record.ops.filter((o) => o.state === "done").length} done, ` +
   535	          `${record.ops.filter((o) => o.state === "unresolved").length} unresolved; settled ${done.settled.join(",") || "-"}`
   536	      );
   537	    }
   538	  }
   539	
   540	  await runApprovals();
   541	}
   542	
11:// tests/strayCancelMigration.test.ts runs main → 0016a → stray gate → 0017+.
51:  m0017: "0017_return_lifecycle.sql",
74:/** Every migration from 0017 on is applied in the pause (psql --single-transaction, ON_ERROR_STOP). */
105:    id: "stray-command",
107:    runs: `${TSX} scripts/cancel-stray-submission.ts --list; per order to cancel: --order <id> --by --evidence (dry), then the same with --barrier "<pause evidence>" --write; keep every output`,
109:    before: M.m0017,
115:    id: "stray-gate",
117:    runs: `${TSX} scripts/f4-stray-gate.ts --dispositions <stray dispositions.json>`,
119:    before: M.m0017,
120:    checks: "D10-A: main's COMPLETE census (every accepted submission lacking complete return identity, every lane) has zero rows or a named disposition for each; every operator-cancelled submission keeps both audit columns and its stray-cancelled alert; 0017's one-holder and (order_id, line_item) duplicate checks are empty",
123:  migration(M.m0017),
130:    needs: [M.m0017, M.m0018],
150:    needs: [M.m0017, M.m0018],
162:    needs: [M.m0017, M.m0020],
321:    id: "activation-inventory-final",
345: *   - every F4 migration on disk (0017 on) is applied exactly once, in file order;
352:  const f4OnDisk = onDisk.filter((f) => f >= "0017").sort();
355:    problems.push(`the runbook applies [${applied.join(", ")}] but drizzle/ holds [${f4OnDisk.join(", ")}] from 0017 on`);
357:  const preApplied = new Set<MigrationFile>(onDisk.filter((f) => f < "0017"));
    },
  });
  const ops = await import("@/lib/parcels/ops");
  const { systemTarget } = await import("@/lib/server/identity");
  const job = systemTarget("registration-ops");
  const write = { write: v.write ?? false };
  const by = v.by ?? "";
  const evidence = v.evidence ?? "";
  const need = (x: string | undefined, name: string) => {
    if (!x) throw new Error(`${command}: --${name} is required`);
    return x;
  };
  let result: unknown;
  switch (command) {
    case "sheet":
      writeFileSync(need(v.out, "out"), await ops.sheet(v.order));
      result = `sheet written to ${v.out}`;
  }
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  if (!write.write && command !== "sheet") console.log("(dry run — add --write to apply)");
  // R1-A7: a refused parcel is an unresolved required decision or binding —
  // the runbook's step aborts on it, so the command exits non-zero.
  const { unresolvedOf } = await import("@/lib/parcels/ops");
  const refused = unresolvedOf(result);
  if (refused.length > 0) {
    console.error(`${refused.length} parcel(s) refused: ${refused.join(", ")}`);
    process.exitCode = 1;
  }
}


codex
I found a failure in the second binding pass. The regenerated sheet can restore a notification the operator cleared and replace a recorded SELF method with a suggestion. I’ll check how the tests handle those cases and whether the database enforces the same rules as the CLI.
exec
/bin/zsh -lc "nl -ba lib/parcels/ops.ts | tail -20; sed -n '224,245p;568,582p;949,964p' tests/cutoverRegistrations.test.ts; sed -n '675,704p' lib/parcels/cutover.ts; sed -n '380,436p' scripts/reconcile-legacy.ts; rg -n 'PAID_WITHOUT_INTENT|accepted:' lib/submissionStates.ts; nl -ba lib/cutover/runbook.ts | sed -n '319,328p'; rg -n 'need =|refused:' lib/parcels/ops.ts | head -15; rg -n 'registration_links|submission|admit' lib/settlement/legacy.ts | tail -25" in /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
 succeeded in 182ms:
  1347	  if (!opts.write) return `would resolve ${input.investigationId} as ${input.resolution}`;
  1348	  const rows = rowsOf(
  1349	    await writeDb(job).execute(sql`
  1350	      UPDATE parcel_investigations
  1351	         SET resolved_at = now(), resolution = ${kind}, resolution_ref = ${ref ?? null}, resolved_by = ${input.by},
  1352	             resolution_evidence = ${JSON.stringify({ note: input.evidence })}::jsonb
  1353	       WHERE id = ${input.investigationId} AND resolved_at IS NULL
  1354	      RETURNING id`)
  1355	  );
  1356	  return rows.length ? `resolved ${input.investigationId} as ${input.resolution}` : `not open: ${input.investigationId}`;
  1357	}
  1358	
  1359	/** The parcels a decide / bind result refused (rows whose `result` starts with "refused"). */
  1360	/** R1-A7: registration-ops exits 1 on any of these. */
  1361	export function unresolvedOf(result: unknown): string[] {
  1362	  if (!Array.isArray(result)) return [];
  1363	  return result
  1364	    .filter((r) => r && typeof r === "object" && typeof (r as any).result === "string" && (r as any).result.startsWith("refused"))
  1365	    .map((r) => String((r as any).parcel ?? (r as any).decisionId ?? "?"));
  1366	}
async function operatorSheet(): Promise<string> {
  const { sheet, parseSheet, SHEET_COLUMNS } = await ops();
  const rows = parseSheet(await sheet());
  for (const r of rows) {
    r.parcel = r.order_id === "600" ? "600-1" : r.suggested_parcel;
    if (r.order_id === "600") {
      r.method = "AMPHORA";
      r.amphora_return_id = "RET 600";
    }
    if (["400", "410", "420"].includes(r.order_id)) r.method = "SELF";
    // No record and no label: the operator names the lane (no suggestion exists).
    if (r.order_id === "700") r.method = "CORREOS";
    // Q1 / F4: every other legacy submission took no portal payment (the
    // order recorded no PaymentIntent): the operator says so on its row.
    if (r.subject_kind === "submission" && !r.payment) r.payment = "free";
  }
  return [SHEET_COLUMNS.join(","), ...rows.map((r) => SHEET_COLUMNS.map((c) => r[c]).join(","))].join("\n") + "\n";
}

/** Everything the cutover writes, for the twice-identical check. */
const state = async () => ({
  evidence: await q(`SELECT subject_kind, subject_id, payload FROM cutover_evidence ORDER BY subject_kind, subject_id`),

  it("Q4: an unmapped key is bound raw (no effect) and listed; unbound history is listed; nudge-only stays raw", async () => {
    await q(`UPDATE orders SET last_tracking_key = 'devuelto' WHERE id = '200'`);
    await q(`UPDATE orders SET last_tracking_key = 'received', last_tracking_locator = 'X' WHERE id = '300'`);
    await q(`UPDATE orders SET tracking_nudge_stage = 1 WHERE id = '400'`);
    await decideAndImport();
    await toPayments();
    const { bind, sheet, parseSheet } = await ops();
    // 300's prefilled confirmation is cleared by the operator: left unbound.
    const rows = parseSheet(await operatorSheet()).map((r) => (r.order_id === "300" ? { ...r, notification: "" } : r));
    expect(parseSheet(await sheet()).filter((r) => r.order_id === "300" && r.subject_kind !== "submission").map((r) => r.notification)).toEqual(["received", "received"]);
    await bind(sys as any, await csvOf(rows), "santi", { write: true });
    // The final check runs on the final schema (D1-A; postcondition l needs drizzle/0037).
    await advanceThrough(lastMigration());
    const report = await final();
    // residual-payments: the re-printed sheet lists the new submission with its parcel's decision_id; a person fills its payment.
    const { sheet, parseSheet, bind } = await ops();
    const rows = parseSheet(await sheet("200"));
    const newRow = rows.find((r) => r.subject_kind === "submission" && r.subject_id === residual)!;
    const [reg] = await q(`SELECT decision_id FROM parcel_registrations WHERE order_id = '200'`);
    expect(newRow).toMatchObject({ parcel: "200-1", decision_id: String(reg.decision_id), payment: "" });
    const filled = rows.map((r) => (r.subject_id === residual ? { ...r, payment: "free" } : r));
    const bound = await bind(sys as any, await csvOf(filled), "santi", { write: true });
    expect((await ops()).unresolvedOf(bound)).toEqual([]);
    expect(await q(`SELECT payment_provenance, payment_bound_by FROM return_submissions WHERE id = $1`, [residual]))
      .toEqual([{ payment_provenance: "free", payment_bound_by: "santi" }]);
    expect((await payments(true)).ok).toBe(true);
    expect((await final()).ok).toBe(true);
    expect(judgeActivation(await takeInventory(), signedRecord).pass).toBe(true);
  }, 30_000);

    query: () => sql`
      SELECT 'no snapshot' AS problem, o.id FROM orders o
       WHERE (EXISTS (SELECT 1 FROM productsorder p WHERE p.order_id = o.id AND p.confirmed = true)
              OR EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.order_id = o.id)
              OR EXISTS (SELECT 1 FROM return_labels l WHERE l.order_id = o.id)
              OR o.locator IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM order_return_snapshots s WHERE s.order_id = o.id)
      UNION ALL
      SELECT 'SELF locator with no attempt', o.id FROM orders o
       WHERE o.return_method = 'SELF' AND o.locator IS NOT NULL
         AND EXISTS (SELECT 1 FROM return_shipments sh WHERE sh.order_id = o.id AND sh.method = 'SELF' AND sh.cancelled_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM tracking_attempts t JOIN return_shipments sh ON sh.id = t.shipment_id
                          WHERE sh.order_id = o.id)
      UNION ALL
      SELECT 'tracking key with no notification history', o.id FROM orders o
       WHERE o.last_tracking_key IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM notification_history n WHERE n.order_id = o.id)`,
  },
  h: {
    what: "unresolved (ambiguous) reconciliation op on a row with no other terminal state",
    query: () => sql`
      SELECT o.id, m AS productsorder_id FROM settlement_operations o, unnest(o.members) AS m
       WHERE o.state = 'unresolved'
         AND NOT EXISTS (SELECT 1 FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
                          WHERE sl.productsorder_id = m AND ${live(sql`s`)})
         AND NOT EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = m)`,
  },
  i: {
    what: "residual census: an unowned, undisposed confirmed row never classified, or one approvalBasisOf admits with neither an approval nor a no-payment-decided disposition",
    query: () => sql`
  // The approval file's rows, decided on THIS run's population and fresh
  // reads. Run by the R1 populations at the end, and by the residual census's
  // approval invocation (R1-A6a), never after its census branch has returned.
  const runApprovals = async () => {
    if (approvalRows.length > 0) {
      const { approvalProblem, recordApprovedLegacySubmission } = await import("@/lib/settlement/legacy");
      const byId = new Map(out.map((o) => [o.line.productsorderId, o]));
      type Approval = import("@/lib/settlement/legacy").ApprovalInput;
      const approvals: Approval[] = [];
      const refused: string[] = [];
      for (const a of approvalRows) {
        const o = byId.get(a.productsorderId);
        if (!o) {
          refused.push(`${a.productsorderId}: not in this run's population`);
          continue;
        }
        const basis = rec.approvalBasisOf(o.line, o.c);
        if (!basis.ok) {
          refused.push(`${a.productsorderId}: ${basis.reason}`);
          continue;
        }
        const approval: Approval = { ...a, basis: basis.basis, capCents: basis.capCents };
        const problem = approvalProblem(approval);
        if (problem) refused.push(`${a.productsorderId}: ${problem}`);
        else approvals.push(approval);
      }
      if (refused.length > 0) throw new Error(`--approve-file refused, nothing approved:\n  ${refused.join("\n  ")}`);

      const byGroup = new Map<string, Approval[]>();
      for (const a of approvals) {
        const k = rec.groupKey(byId.get(a.productsorderId)!.line);
        (byGroup.get(k) ?? byGroup.set(k, []).get(k)!).push(a);
      }
      const { admit, renderRefusal } = await import("@/lib/settlement/admission");
      for (const group of Array.from(byGroup.values())) {
        const ids = group.map((a) => a.productsorderId);
        const label = group.map((a) => `${a.productsorderId}=${a.amountCents} (${a.basis}, by ${a.approvedBy})`).join(", ");
        if (!values.write) {
          console.error(`DRY: would record and admit ${label}`);
          continue;
        }
        const sub = await recordApprovedLegacySubmission(job, group);
        if (!sub.ok) {
          console.error(`approved ${label} NOT recorded: ${sub.held}`);
          continue;
        }
        const admitted = await admit(job, sub.submissionId, ids);
        console.error(
          `approved ${label}: submission ${sub.submissionId}, ` +
            (admitted.ok ? `admitted ${admitted.admitted.join(",")} — recovery sends it` : `held: ${renderRefusal(admitted.refusal)}`)
        );
      }
    }
  };

  if (census) {
    // F4-4a R3-3 / S2 (Codex F3): every unowned, undisposed confirmed row,
65:const PAID_WITHOUT_INTENT: States = ["processing", "accepted", "failed"];
132:  sql`(${stateIn(s, PAID_WITHOUT_INTENT)} OR (${stateIn(s, CANCELLED)} AND ${s}.stripe_payment_intent IS NOT NULL))`;
241:  member(PAID_WITHOUT_INTENT)(state) || (member(CANCELLED)(state) && stripePaymentIntent !== null);
   319	  {
   320	    kind: "step",
   321	    id: "activation-inventory-final",
   322	    sha: "f4@cutover",
   323	    runs: `${TSX} scripts/f4-activation-inventory.ts --expected <cutover-record.json> — after the LAST authorized writer, immediately before resume`,
   324	    needs: [M.m0033],
   325	    checks: "D4-A: still nothing executable outside the signed record",
   326	    aborts: "exit ≠ 0",
   327	  },
   328	  {
57:const need = (value: string | undefined | null, what: string): string => {
63:const REFUSED_MEMBERSHIP = `refused: ${MEMBERSHIP_CHANGED} — a submission joined the parcel meanwhile; nothing was written, run it again`;
374:      out.push({ parcel, orderId: decided.orderId, decisionId: null, result: `refused: ${decided.problems.join("; ")}` });
419:      out.push({ parcel, orderId: decided.orderId, decisionId: null, result: `refused: ${decided.problems.join("; ")}` });
467:      out.push({ parcel, orderId, decisionId, result: `refused: ${problems.join("; ")}` });
503:  if (!reg || reg.state !== "live") return `refused: registration ${input.registrationId} is not live`;
543:    return `refused: --disposition must be one of ${LINE_DISPOSITIONS.join(", ")}`;
547:  if (!row) return `refused: no row ${po}`;
570:    if (pg?.code === "RG001") return `refused: ${pg.message}`;
585:  if (!["shopify_return", "amphora_record", "label"].includes(input.kind)) return `refused: --kind ${input.kind}`;
587:    return `refused: --disposition must be one of ${PARCEL_DISPOSITIONS.join(", ")}`;
622:  if (!n) return `refused: no notification_history row ${id}`;
624:    return `refused: notification ${id} has ${n.key === null ? "no key" : `the unmapped key ${n.key}`}: it suppresses nothing, so there is nothing to dispose`;
626:  if (n.registration_id !== null) return `refused: notification ${id} is bound to registration ${n.registration_id}`;
629:  if (prior) return `refused: notification ${id} is already disposed (${prior.id}, by ${prior.decided_by})`;
172:      // The approval IS the human decision that links this submission to the parcel.
182:        submissionId,
187:          INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
192:          INSERT INTO return_shipments (submission_id, order_id, method, registration_id)
198:                                     JOIN registration_links k ON k.registration_id = o.registration_id
199:                                      AND k.submission_id = o.submission_id AND k.decided_by = 'lifecycle'
207:        -- The approved submission becomes the rows' owner in the parcel (R3-7:
208:        -- a row no submission owned until now; never re-owned).
210:          UPDATE parcel_lines pl SET submission_id = ins.id
213:             AND pl.productsorder_id IN ${idListOf(ids)} AND pl.submission_id IS NULL
217:          INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
224:      holdStartStatement(submissionId, order.id, replacements, sql`true`),
230:  const recorded = await submissionOfRow(ids[0]);
231:  return recorded === submissionId ? { ok: true, submissionId } : { ok: false, held: "legacy-not-recorded" };
236:  submission_id: string;
245:    SELECT productsorder_id, submission_id::text AS submission_id, basis, amount_cents, cap_cents, approved_by
249:    submission_id: String(r.submission_id),
257:/** The identical approval, already recorded with ONE submission that holds
258: *  exactly these lines → that submission; anything else is refused. */
273:  const submissions = new Set(prior.map((p) => p.submission_id));
274:  if (submissions.size !== 1) return { ok: false, held: "approval-spans-submissions" };
275:  const submissionId = Array.from(submissions)[0];
276:  const all = await approvalsOf(submissionId);
277:  if (all.size !== approvals.length) return { ok: false, held: "approval-submission-holds-other-lines" };
278:  return { ok: true, submissionId };

exec
/bin/zsh -lc "rg -n 'refusal|refused:' lib/parcels/cutover.ts; nl -ba lib/parcels/cutover.ts | sed -n '703,719p'; nl -ba lib/settlement/legacy.ts | sed -n '155,192p'; sed -n '55,62p' lib/parcels/ops.ts; nl -ba drizzle/0037* | tail -23; nl -ba scripts/reconcile-legacy.ts | sed -n '418,432p'" in /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover
 succeeded in 88ms:
348:const refusal = (error: any): string | null => {
350:  if (pg?.code === "RG001") return `refused: ${pg.message}`;
351:  if (pg?.code === "23514") return `refused: ${pg.constraint ?? "a CHECK"} (${pg.message})`;
433:    const refused = refusal(error);
539:    const refused = refusal(error);
   703	    what: "residual census: an unowned, undisposed confirmed row never classified, or one approvalBasisOf admits with neither an approval nor a no-payment-decided disposition",
   704	    query: () => sql`
   705	      SELECT 'not classified' AS problem, p.id FROM productsorder p
   706	       WHERE p.confirmed = true
   707	         AND NOT EXISTS (SELECT 1 FROM submission_lines sl JOIN return_submissions s ON s.id = sl.submission_id
   708	                          WHERE sl.productsorder_id = p.id AND ${live(sql`s`)})
   709	         AND NOT EXISTS (SELECT 1 FROM line_dispositions d WHERE d.productsorder_id = p.id)
   710	         AND NOT EXISTS (SELECT 1 FROM residual_census c WHERE c.productsorder_id = p.id)
   711	      UNION ALL
   712	      SELECT 'admitted residual undecided', c.productsorder_id FROM residual_census c
   713	       WHERE c.admits
   714	         AND NOT EXISTS (SELECT 1 FROM settlement_approvals a
   715	                          JOIN return_submissions s ON s.id = a.submission_id AND ${live(sql`s`)}
   716	                         WHERE a.productsorder_id = c.productsorder_id)
   717	         AND NOT EXISTS (SELECT 1 FROM line_dispositions d
   718	                          WHERE d.productsorder_id = c.productsorder_id AND d.disposition = 'no-payment-decided')`,
   719	  },
   155	    basis: a.basis,
   156	    amount_cents: a.amountCents,
   157	    cap_cents: a.capCents,
   158	    approved_by: a.approvedBy,
   159	  }));
   160	  // Every approved line held by a standing record, but for the swap exception.
   161	  const stillHeld = sql`NOT EXISTS (
   162	           SELECT 1 FROM settlement_operations o
   163	             JOIN return_submissions rs ON rs.id = o.submission_id AND ${isReconciled(sql`rs`)}
   164	             JOIN jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS a(productsorder_id integer, basis text)
   165	               ON a.productsorder_id = ANY (o.members)
   166	            WHERE o.state <> 'rejected'
   167	              AND NOT (a.basis = 'swap' AND o.state = 'done' AND o.kind = 'exchange_order'))`;
   168	  try {
   169	    await writeDb(cap).transact([
   170	      sql`SELECT id FROM productsorder WHERE id IN ${idListOf(ids)} FOR UPDATE`,
   171	      sql`SELECT id FROM parcel_registrations WHERE id = ${registrationId} AND state = 'live' FOR UPDATE`,
   172	      // The approval IS the human decision that links this submission to the parcel.
   173	      sql`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
   174	          VALUES (${decisionId}, ${order.id},
   175	                  ${JSON.stringify({ kind: "approval", registrationId, rows: ids, returns: [returnId] })}::jsonb,
   176	                  ${approvedBy}, ${JSON.stringify({ approvals: records })}::jsonb)`,
   177	      sql`WITH ${legacySubmissionCtes(
   178	        order,
   179	        built.terms,
   180	        "accepted",
   181	        sql`${noOwningSubmission(ids)} AND ${stillHeld} AND ${noLineDisposition(ids)}`,
   182	        submissionId,
   183	        // A residual approval runs after drizzle/0031 (lib/cutover/runbook.ts): the final schema.
   184	        "final"
   185	      )},
   186	        link AS (
   187	          INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
   188	          SELECT ${registrationId}::uuid, ins.id, ${order.id}, ${returnId}, ${approvedBy}, ${decisionId}::uuid FROM ins
   189	          RETURNING 1
   190	        ),
   191	        sh AS (
   192	          INSERT INTO return_shipments (submission_id, order_id, method, registration_id)

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const need = (value: string | undefined | null, what: string): string => {
  if (!value || !value.trim()) throw new Error(`${what} is required`);
  return value.trim();
};

/** A lock set refused because a submission joined the parcel after it was frozen (locks.ts). */
    36	ALTER TABLE "parcel_dispositions" ADD COLUMN IF NOT EXISTS "notification_order_id" text;
    37	
    38	ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_notification_fk";
    39	ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_notification_fk"
    40	  FOREIGN KEY ("notification_order_id") REFERENCES "notification_history" ("order_id");
    41	
    42	ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_subject_kind_check";
    43	ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_subject_kind_check"
    44	  CHECK ("subject_kind" IN ('shopify_return', 'amphora_record', 'label', 'notification'));
    45	
    46	ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_disposition_check";
    47	ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_disposition_check"
    48	  CHECK (("subject_kind" = 'notification' AND "disposition" = 'unbindable')
    49	      OR ("subject_kind" <> 'notification' AND "disposition" IN ('never-shipped', 'historical-settled', 'duplicate-record')));
    50	
    51	-- Exactly one target per kind: a notification disposition names its history
    52	-- row (and only it); any other kind names a discovered subject and no row.
    53	ALTER TABLE "parcel_dispositions" DROP CONSTRAINT IF EXISTS "parcel_dispositions_target_check";
    54	ALTER TABLE "parcel_dispositions" ADD CONSTRAINT "parcel_dispositions_target_check"
    55	  CHECK (CASE WHEN "subject_kind" = 'notification'
    56	              THEN "notification_order_id" IS NOT NULL
    57	                   AND "subject_id" = "notification_order_id" AND "order_id" = "notification_order_id"
    58	              ELSE "notification_order_id" IS NULL END);
   418	          console.error(`DRY: would record and admit ${label}`);
   419	          continue;
   420	        }
   421	        const sub = await recordApprovedLegacySubmission(job, group);
   422	        if (!sub.ok) {
   423	          console.error(`approved ${label} NOT recorded: ${sub.held}`);
   424	          continue;
   425	        }
   426	        const admitted = await admit(job, sub.submissionId, ids);
   427	        console.error(
   428	          `approved ${label}: submission ${sub.submissionId}, ` +
   429	            (admitted.ok ? `admitted ${admitted.admitted.join(",")} — recovery sends it` : `held: ${renderRefusal(admitted.refusal)}`)
   430	        );
   431	      }
   432	    }

codex
# NOT READY

Three P1 findings block rehearsal. No P0 found. Read-only review of `b1dad22..d585f6c`. Tests were inspected, not executed.

## Rules, verbatim

- “Foundations, not patches — fix root causes; no heuristic, tie-breaker, special case, flag, retry or stopgap.”
- “Reuse what exists (official skills/docs).”
- “Identity, state and ownership are explicit data with stable ids, never derived from content, position, names or text.”

## Phase A — Independent findings

| Rank | Mechanism | Finding and concrete failure |
|---|---|---|
| **P1** | **PATCH** | **Residual binding silently resurrects rejected notification suggestions.** `lib/parcels/ops.ts:183–206,484–485`, `lib/cutover/runbook.ts:229`. An operator clears `received` for order 300 because ownership is unknown. The residual sheet prefills it again. Following the runbook, the operator edits only new payments. `bind` creates historical suppression, and l passes without the intended disposition. The test demonstrates the prefill at `tests/cutoverRegistrations.test.ts:577–578`. |
| **P1** | **PATCH** | **The regenerated sheet loses recorded parcel facts.** `lib/parcels/ops.ts:172–178,197–200,349`. A recorded SELF parcel with an Amphora ticket regenerates as AMPHORA. Exact payload validation refuses the residual binding. Tests manually restore SELF at `tests/cutoverRegistrations.test.ts:233`, then restrict the residual test to order 200 at line 951. The documented full-sheet sequence fails. |
| **P1** | **PATCH** | **Binding refusals can exit 0.** `lib/parcels/ops.ts:482–487,1361–1365`, `scripts/registration-ops.ts:184–187`. A disposed notification produces `notification: refused: history-disposed:300`. `startsWith("refused")` misses it. Likewise for a conflicting payment on an already-bound submission. Existing ownership satisfies j/l, so activation can pass despite the refused requested binding. |
| **P2** | **PATCH** | **XOR is enforced by participating writers only.** `drizzle/0037_notification_dispositions.sql:39–58`, `lib/parcels/cutover.ts:746–749`. A direct disposition insert against already-bound history satisfies every constraint. Both resolutions coexist and l returns nothing. Enforce exclusivity at the database ownership boundary and reject contradictory state in the gate. |
| **P2** | **PATCH** | **Dry binding can promise an impossible write.** `lib/parcels/ops.ts:452–457,471–477`. A disposed notification with the correct key reports “would bind” in dry mode. The actual write refuses it. |
| **P2** | **PATCH** | **Approval refusal can exit 0.** `scripts/reconcile-legacy.ts:421–430`. A refused submission creation logs and continues. Final i catches the undecided residual, but the approval command itself reports success. |

### Mechanisms that hold

| Mechanism | Judgment | Evidence |
|---|---|---|
| Residual payment sequencing and existing binding authority | FOUNDATION | `lib/cutover/runbook.ts:211–232`, `lib/parcels/cutover.ts:374–428` |
| Shared j/l activation checks | FOUNDATION | `lib/cutover/activation.ts:313–335,392–393`, `lib/parcels/cutover.ts:720–749` |
| Migration ordering, FK, target checks and uniqueness | FOUNDATION | `lib/cutover/runbook.ts:208–211`, `drizzle/0037_notification_dispositions.sql:36–58`, `drizzle/0018_parcel_registrations.sql:411` |
| Concurrent bind/dispose serialization | FOUNDATION | `lib/parcels/cutover.ts:495–505,535`, `lib/parcels/ops.ts:633–644`, `db/transactions.ts:37` |
| Disposition validation, audit and dry default | FOUNDATION | `lib/parcels/ops.ts:618–650` |

The locking protocol uses PostgreSQL’s existing [Read Committed semantics](https://www.postgresql.org/docs/current/transaction-iso.html). The second statement sees the preceding lock holder’s committed disposition. No agent-framework primitive applies here. `.claude/skills/` is absent.

I found no ordinary activation path through j/l for an accepted submission lacking both payment and `free`, or an existing mapped history row lacking both resolutions.

## Phase B — Implementer assessment

- **Agree** with placing l in final and activation. The stray gate precedes 0017 (`lib/cutover/runbook.ts:115–123`).
- **Change** the all-FOUNDATION judgment. The second pass reconstructs decisions from suggestions, violating explicit ownership.
- **Missed** nested refusal handling. `dispose-notification` correctly exits 1, but sheet commands only detect top-level refusal strings.
- **Missed** the requested CLI integration proof. `tests/cutoverRegistrations.test.ts:931–962` calls library functions directly and exercises a filtered sheet.

**Root fix:** Export recorded parcel payloads and explicit binding decisions by stable ID. Keep suggestions separate from executable decisions. Return typed refusal outcomes through the CLI. Prove the complete sequence with the actual argument parsers, a SELF parcel, an intentionally unbound notification, and an approved residual in the same census.

## Files opened

- `db/{schema.ts,drizzle.ts,transactions.ts}`
- `docs/superpowers/plans/2026-12-16-f4-merge-main.md`
- `docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md`
- `drizzle/{0018_parcel_registrations,0020_customer_paths_and_observation,0023_submission_payments,0037_notification_dispositions}.sql`
- `lib/cutover/{activation,runbook}.ts`
- `lib/parcels/{cutover,ops}.ts`
- `lib/settlement/legacy.ts`
- `lib/submissionStates.ts`
- `scripts/{registration-ops,cutover-registrations,f4-activation-inventory,reconcile-legacy}.ts`
- `tests/{activationInventory,cutoverRegistrations,cutoverRunbook}.test.ts`
- `tests/support/settlementDb.ts`

Official references consulted: PostgreSQL [Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html) and [Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html).
tokens used
56,325
# NOT READY

Three P1 findings block rehearsal. No P0 found. Read-only review of `b1dad22..d585f6c`. Tests were inspected, not executed.

## Rules, verbatim

- “Foundations, not patches — fix root causes; no heuristic, tie-breaker, special case, flag, retry or stopgap.”
- “Reuse what exists (official skills/docs).”
- “Identity, state and ownership are explicit data with stable ids, never derived from content, position, names or text.”

## Phase A — Independent findings

| Rank | Mechanism | Finding and concrete failure |
|---|---|---|
| **P1** | **PATCH** | **Residual binding silently resurrects rejected notification suggestions.** `lib/parcels/ops.ts:183–206,484–485`, `lib/cutover/runbook.ts:229`. An operator clears `received` for order 300 because ownership is unknown. The residual sheet prefills it again. Following the runbook, the operator edits only new payments. `bind` creates historical suppression, and l passes without the intended disposition. The test demonstrates the prefill at `tests/cutoverRegistrations.test.ts:577–578`. |
| **P1** | **PATCH** | **The regenerated sheet loses recorded parcel facts.** `lib/parcels/ops.ts:172–178,197–200,349`. A recorded SELF parcel with an Amphora ticket regenerates as AMPHORA. Exact payload validation refuses the residual binding. Tests manually restore SELF at `tests/cutoverRegistrations.test.ts:233`, then restrict the residual test to order 200 at line 951. The documented full-sheet sequence fails. |
| **P1** | **PATCH** | **Binding refusals can exit 0.** `lib/parcels/ops.ts:482–487,1361–1365`, `scripts/registration-ops.ts:184–187`. A disposed notification produces `notification: refused: history-disposed:300`. `startsWith("refused")` misses it. Likewise for a conflicting payment on an already-bound submission. Existing ownership satisfies j/l, so activation can pass despite the refused requested binding. |
| **P2** | **PATCH** | **XOR is enforced by participating writers only.** `drizzle/0037_notification_dispositions.sql:39–58`, `lib/parcels/cutover.ts:746–749`. A direct disposition insert against already-bound history satisfies every constraint. Both resolutions coexist and l returns nothing. Enforce exclusivity at the database ownership boundary and reject contradictory state in the gate. |
| **P2** | **PATCH** | **Dry binding can promise an impossible write.** `lib/parcels/ops.ts:452–457,471–477`. A disposed notification with the correct key reports “would bind” in dry mode. The actual write refuses it. |
| **P2** | **PATCH** | **Approval refusal can exit 0.** `scripts/reconcile-legacy.ts:421–430`. A refused submission creation logs and continues. Final i catches the undecided residual, but the approval command itself reports success. |

### Mechanisms that hold

| Mechanism | Judgment | Evidence |
|---|---|---|
| Residual payment sequencing and existing binding authority | FOUNDATION | `lib/cutover/runbook.ts:211–232`, `lib/parcels/cutover.ts:374–428` |
| Shared j/l activation checks | FOUNDATION | `lib/cutover/activation.ts:313–335,392–393`, `lib/parcels/cutover.ts:720–749` |
| Migration ordering, FK, target checks and uniqueness | FOUNDATION | `lib/cutover/runbook.ts:208–211`, `drizzle/0037_notification_dispositions.sql:36–58`, `drizzle/0018_parcel_registrations.sql:411` |
| Concurrent bind/dispose serialization | FOUNDATION | `lib/parcels/cutover.ts:495–505,535`, `lib/parcels/ops.ts:633–644`, `db/transactions.ts:37` |
| Disposition validation, audit and dry default | FOUNDATION | `lib/parcels/ops.ts:618–650` |

The locking protocol uses PostgreSQL’s existing [Read Committed semantics](https://www.postgresql.org/docs/current/transaction-iso.html). The second statement sees the preceding lock holder’s committed disposition. No agent-framework primitive applies here. `.claude/skills/` is absent.

I found no ordinary activation path through j/l for an accepted submission lacking both payment and `free`, or an existing mapped history row lacking both resolutions.

## Phase B — Implementer assessment

- **Agree** with placing l in final and activation. The stray gate precedes 0017 (`lib/cutover/runbook.ts:115–123`).
- **Change** the all-FOUNDATION judgment. The second pass reconstructs decisions from suggestions, violating explicit ownership.
- **Missed** nested refusal handling. `dispose-notification` correctly exits 1, but sheet commands only detect top-level refusal strings.
- **Missed** the requested CLI integration proof. `tests/cutoverRegistrations.test.ts:931–962` calls library functions directly and exercises a filtered sheet.

**Root fix:** Export recorded parcel payloads and explicit binding decisions by stable ID. Keep suggestions separate from executable decisions. Return typed refusal outcomes through the CLI. Prove the complete sequence with the actual argument parsers, a SELF parcel, an intentionally unbound notification, and an approved residual in the same census.

## Files opened

- `db/{schema.ts,drizzle.ts,transactions.ts}`
- `docs/superpowers/plans/2026-12-16-f4-merge-main.md`
- `docs/superpowers/plans/2026-12-16-f4-merge-main/codex_code_review.md`
- `drizzle/{0018_parcel_registrations,0020_customer_paths_and_observation,0023_submission_payments,0037_notification_dispositions}.sql`
- `lib/cutover/{activation,runbook}.ts`
- `lib/parcels/{cutover,ops}.ts`
- `lib/settlement/legacy.ts`
- `lib/submissionStates.ts`
- `scripts/{registration-ops,cutover-registrations,f4-activation-inventory,reconcile-legacy}.ts`
- `tests/{activationInventory,cutoverRegistrations,cutoverRunbook}.test.ts`
- `tests/support/settlementDb.ts`

Official references consulted: PostgreSQL [Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html) and [Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html).
EXIT 0
