# F4-1 T7 — lifecycle recovery, finished (plan rev 2, HEAVY tier)

Tree: `feat/f4-1-lifecycle` @ `2d1822f`. Spec: F4 plan rev 4 R1/R3/R4, B5–B11. Rev 1 was reviewed by Codex
(`codex-t7-out.md`, 1 blocker + 9 major + 1 minor); every finding is answered below (`[Cn]`). Several are defects in
already-committed T3–T5 code; per rule 1 they are fixed here, at the root, not around.
Official primitives used: `start({experimental_hook})` start Hook (payloads resumed before the run opens it are kept;
a duplicate `start()` on a run `pending` > 1 min re-publishes its lost queue message), `getRun().status`,
`createHook` bound to the start Hook, `sleep(Date)`, `FatalError`/`RetryableError`; Postgres row locks in one
`writeDb.transact`. Migration 0017 is unapplied anywhere (F4 not deployed), so it is edited in place.

## 1. Effect engine (`lib/lifecycle/effects.ts`, 0017)

**1a. Send fence [C1/N1 — Santi 2026-12-01: "Fence the human resend"].** A step invocation can outlive its run
(cancellation is cooperative; delivery at-least-once), and the SDK pins its combined flow handler at `maxDuration:
"max"` (`@workflow/next` builder, not configurable), so no lease is tied to our config. Instead:
(i) re-entry still marks a `dispatched` row `unknown` at once and alerts — nothing is ever re-sent automatically;
(ii) the claimant's own outcome write is guarded by its `claim_token` and `state IN ('dispatched','unknown')`, so a
slow-but-alive sender's truth clears the `unknown` (an operator's resolution — `resolved` — is never overwritten);
(iii) `resolve-effect --redispatch` is refused until the claim's persisted `dispatched_at + 30 min` (`SEND_FENCE`,
above Vercel's documented ceiling: 800 s for "max", 1800 s per-function beta) — read from the row, so it holds across
deployments. Test: redispatch inside the fence refused; claimant outcome over `unknown` lands; over `resolved` does not.
**1b. `refused` state [C5].** A `FatalError` from `prepare()` is a permanent refusal of THIS effect (wrong order of
effects, no resolvable SKU, an approve for a non-verified attempt): the engine records `refused` + `last_error`
(guarded like a claim: `undispatched` + current generation) and alerts; result `{status:"rejected"}` to the run.
Never dispatched. 0017: `state` CHECK adds `refused`; `dispatch_check` exempts it. `resolve-effect --redispatch`
also accepts `refused` (it never left — e.g. after the SKU is fixed).
**1c. `applied_at` [C3].** Domain writes of a confirmation (`onConfirmed`) are recorded as applied: set in the same
transaction as `confirmed`; an operator's `--confirmed` leaves it NULL; `adoptResolved` applies and sets it
atomically (guard `applied_at IS NULL`). Recovery treats resolved-confirmed-unapplied as unfinished, independent of
plan position or downstream prerequisites. Replaces rev 1's "last planned effect" invariant.
**1d. Claim guard + shipment lock [C8].** `EffectSpec.claimGuard?: SQL`. The claim becomes
`transact([SELECT … FROM return_shipments WHERE id = $sh FOR UPDATE, UPDATE … claim … AND claimGuard])`: the guard
is evaluated after the lock, in a fresh READ COMMITTED snapshot. A guard that fails → effect `refused`
(`withheld: <reason>`, no alert), result `{status:"withheld"}`. Reminder guard: no `submitted|verified` attempt.
**Producer contract (F4-2 tracking writer, documented in `lanes.ts` + plan):** insert the attempt after locking the
same shipment row. The send boundary is the claim's commit.

## 2. One rule for what stops a lifecycle [C9 + rev 1 defect 1]

`lanes.ts`: `stopsLifecycle(effect: {kind, planned})` in TS and `stopsLifecycleSql(e)` in SQL, side by side, with a
table test that they agree over every (kind × planned × state). An effect stops the lifecycle iff it is `unknown`, or
`rejected|refused|resolved-rejected` with `kind ∉ REFUSAL_CONTINUES (["notify"])` — and only if it is planned (`seq`)
or an `amphora_approve`. An unplanned reminder never stops anything (its unknown is alerted by the engine; its refusal
by `selfNudge`). The body and recovery both use it.

## 3. Readiness shared by the run and recovery [C5, rev 1 defect 2]

- **Configuration:** `lib/lifecycle/providers/config.ts` `providerConfigured(kind)` — the SAME env reader each
  provider's `prepare` calls (they call it through this module). Recovery skips a submission whose next `undispatched`
  effect's provider is not configured (report `waitingForConfig`), so no generation churn on a preview without Amphora.
- **Label (B10):** `labelOnFile(sh)` SQL in `lib/lifecycle/preconditions.ts`, used by the `labelStored` step and by
  recovery. Recovery skips a CORREOS shipment whose `correos_label` is confirmed-and-applied, `notify:label` is
  `undispatched`, and no label is on file; a label stored later resumes it. (Not a refusal: a rejected `notify:label`
  would let the run go on to pin the Amphora carrier number write-once — wrong if ops re-issues the label.)
- **[C2]** CORREOS domestic approve: the adapter accepts `DOMESTIC_APPROVAL_KEY` (today it requires `""`, so every
  planned domestic approval fails); a test drives the frozen lane plan through the adapter.

## 4. SELF wait [C7, C11, rev 1 defects 3–4]

The tracking hook IS the run's start Hook: token `lifecycleToken(sub, g)` (drop `selfTrackingToken`), opened with
`const hook = createHook({ token })` at the top level of the run (never `using` in an inner scope: it would release the
token). Resumes sent before the run opens it are kept by the SDK.
**Producer contract** (`run.ts` `wakeLifecycle(job, sub, attemptId)`, used by F4-2): commit the attempt `verified`,
THEN read the current generation, THEN `resumeHook(lifecycleToken(sub, g))`; `HookNotFoundError` is success (no run is
alive; the next run reads Postgres). Every run starts its wait with step `selfWaitState` → `{ verifiedAttemptId,
reminderAt = processing_at+3d, alertAt = processing_at+10d, now }`. Why no
interleaving loses it: if the commit precedes a run's `selfWaitState`, that read sees it. Otherwise the producer
reads the generation after its commit: if that generation's run is admitted, its start Hook keeps the payload
(even before the run opens it); if it is not admitted yet, or already ended, `resumeHook` throws HookNotFound — and
any run admitted later reads Postgres after the commit. (Recovery advances only ended runs, so a live run is always
the current generation.)
Wait: verified → approve. Else if `now < reminderAt` race the one hook promise vs `sleep(reminderAt)`; `selfNudge
reminder` (claim-guarded, §1d); `selfWaitState` again (fresh clock + re-check verified) [C11]; if `now < alertAt` race
vs `sleep(alertAt)`; alert; await the hook. A past deadline never reaches `sleep`.

## 5. Recovery (`lib/lifecycle/recovery.ts`) [C4, C6]

Eligible = `lifecycleMayDispatch(s)` AND `processing_at < now() - 2 min` AND unfinished AND NOT stopped (§2) AND
NOT waiting-for-label (§3); unfinished = planned effect `undispatched|dispatched`, OR resolved-confirmed with
`applied_at IS NULL`, OR SELF with no confirmed/resolved-confirmed approve. **Fair rotation:** order by
`return_submissions.lifecycle_checked_at NULLS FIRST, id` (new column, 0017), stamped per checked candidate, so
long-waiting SELF runs cannot monopolise the scan. Per candidate: config not ready → skip; run `running` → skip;
`pending` → `startLifecycle` same generation (SDK re-publishes a lost first message); none recorded → start this
generation; ended → `advanceGeneration` (CAS) + start. Start failures → hourly-deduped alert.

## 6. Wiring [C10] — revises B5

Own cron route `app/api/cron/lifecycle-recovery/route.ts`, every 15 min, own `maxDuration` and budget; mint
`(id) => systemTarget(id, "lifecycle-recovery")` there (F1 boundary). A hang cannot starve settlement-recovery,
which is not touched. Cutover drain list: 6 → 7 crons (F4 plan §E updated).

## 7. Tests (T8 adds `@workflow/vitest` runs of the body)

PGlite + real 0017: engine — lease (inside → retry, after → unknown), `refused` from FatalError, `applied_at` on
confirm/adopt, claim guard vs a concurrently committed attempt (lock ordering, pg16 race in T8). Recovery — one case
per clause (incl. rejected notify does NOT stop; label missing skips, label stored resumes; unapplied resolution
restarts; config missing skips; rotation order; pending → same-generation start). `stopsLifecycle` TS≡SQL table.
Domestic approve through the frozen plan. `selfWaitState`. `wakeLifecycle` HookNotFound → ok. Lease ≥ vercel.json.
Revert proofs for C1, C2, C3, C8, C9, rev 1 defects 1–2. Gates: tsc, eslint 0/0, single-fork, `npm run build`.

## Round-2 closure (Codex `codex-t7b-out.md`; plan review capped at 2 rounds — these go to the code review)

- **N3** (operator-confirmed effect with no `onConfirmed` never marked applied → restarted forever): remove the
  `&& spec.onConfirmed` gate in `runEffect`; EVERY `resolved/confirmed` with `applied_at IS NULL` goes through
  `adoptResolved`, which applies zero-or-more domain writes and sets `applied_at` in the same transaction (guard
  `applied_at IS NULL`), keeping the operator audit in `evidence`.
- **N2** (a refusal of OURS must not be treated like a provider's "no"): `REFUSAL_CONTINUES` applies to `rejected`
  (the provider refused a dispatched email) ONLY. `refused` (our prerequisite failed — e.g. `notify.prepare()` finds
  two label rows) always stops the lifecycle. `stopsLifecycle` TS≡SQL encodes it; test: two labels → notify refused
  → run stops → no `amphora_approve`. An authoritative-label id on the shipment is a later F4 model change (noted for
  Santi), not needed for safety once a refusal stops.
- **C7 residue** (producer dies between committing `verified` and `resumeHook`): recovery re-wakes from DATA — a
  `running` SELF run whose shipment has a `verified` attempt with no `amphora_approve` effect for it → `wakeLifecycle`
  (payload = attempt id; a duplicate payload is left unread by the run, which awaits one). Test included.
