# Verify self-booked tracking via 17track — plan rev 1, 2026-12-03

Base: `main` @ `688bda8` (live). Tier: **HEAVY** — the verdict decides a WRITE-ONCE pin at Amphora (`carrier_number`,
`amphora-pins-carrier-number`), and a wrong "verified" cannot be undone. So: this plan → Codex plan review (≤2) →
build → one Codex code review.
Inputs read: `docs/superpowers/plans/2026-11-24-verify-tracking-before-pin.md`, `lib/trackingVerification.ts`,
`lib/carrierLookup.ts`, `lib/carriers.ts`, `handlers/customer/submitTracking.ts`, `handlers/admin/selfTrackingReview.ts`,
`lib/pinSelfTracking.ts`, `tests/trackingVerification.test.ts`, `vercel.json`, `shameless-agent/tools/track.py`, the
17track API doc (https://api.17track.net/en/doc — documents **v2.4**; v2.2 is kept online but no longer documented).

Foundations (verbatim, Santi 17 Oct 2026): *1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag,
retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger
than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently. 2. Before designing
anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.*
Primitives: 17track's official tracking API (register / gettrackinfo / getquota) and its official carrier list
(`res.17track.net/asset/carrier/info/apicarrier.all.json`, field `key`); the existing verdict contract; Vercel cron;
the ops-alert outbox; the existing admin-confirm claim. No scraping.

## 1. Weakness
Only Correos, NACEX and bpost can be asked. Every other carrier waits for a human click before the pin, and
17track normally has no events for a few hours after registration, so even a 17track check at submit is mostly
"unreadable". Root fix: a fourth verifier over 17track, plus an automatic re-check of pending numbers for a bounded
window, before a human is asked.

## 2. Verifier `track17` (pure verdict + network half, same split as today)
- `lib/carriers.ts`: a carrier gets `verify: "track17"` and `track17Key: <int>` ONLY when its key is (a) taken from the
  official carrier list and (b) proven against the live API with a real parcel of that carrier (fixture captured,
  §6). Planned set: CTT, DHL, UPS (100002, verified 1 Sep), FedEx, Royal Mail, An Post, SEUR, MRW — each only once
  proven. GLS stays without `verify` (17track does not support GLS Spain: both keys rejected, auto-detect has no
  events). OTHER never.
- We ALWAYS register with our key (never auto-detect), and `track17Verdict(register, info, number, key)`:
  - **verified** = an accepted item whose `number` equals ours (normalised as `same()`), whose `carrier` equals our
    key, whose `origin` is 1 or 2 (system-confirmed or our code confirmed — 3 is a guess), with
    `latest_status.status ≠ NotFound` and ≥1 event in `track_info.tracking.providers[].events`;
  - **unknown** = register rejected with -18010012 (invalid format), or `NotFound` with sub-status
    `NotFound_InvalidCode`;
  - **unreadable** = everything else: `NotFound_Other`, no events yet, `-18019901` without info, other error codes,
    HTTP errors, 401/429/503, quota exhausted, any shape we do not recognise.
- Register then gettrackinfo, one number, in `lib/carrierLookup.ts`, `TIMEOUT_MS` each; never throws.
  `-18019901` (already registered) is not an error: we go on to gettrackinfo. Only register costs quota (one per
  number); gettrackinfo is free, so re-checks cost nothing.
- Env: `TRACK17_TOKEN` (Production only, entered by Santi; Preview keeps no key per F2a → verifier returns
  `unreadable` and logs `[carrier-lookup] 17track not configured`, exactly like Correos today).

## 3. Submit: unchanged contract
`submitTracking` already treats verified → claim + pin, unknown → refuse (customer corrects), unreadable → claim
pending. Only change: for a `track17` carrier, the ops alert at submit is NOT sent (the re-check owns the number,
§4); for every other carrier it stays.

## 4. Re-check of pending numbers — cron `/api/cron/tracking-verify`, every 2 h (`0 */2 * * *`)
- Population: SELF orders with a `locator`, `tracking_verified_at IS NULL`, carrier with `verify`, and
  `tracking_submitted_at` within the window (**72 h**: 17track refreshes a parcel every 6–12 h, so 72 h gives 6–12
  refreshes; 48 h gives 4–8). Bounded batch (40 per run, oldest `tracking_verify_checked_at` first).
- Per row: verdict (§2) for the stored `locator` with the carrier's key.
  - verified → the SAME claim as admin confirm (`pendingSubmission(id, tracking_submission_id)` UPDATE …
    `tracking_verified_by='track17'`), then `pinSelfTracking`. The admin-confirm claim is extracted into one shared
    function so the cron and the dashboard cannot diverge; whoever wins the CAS pins, the other gets `not-pending`.
  - unknown or unreadable → stamp `tracking_verify_checked_at` (+ `tracking_verify_last_verdict`) and leave it.
    A re-check NEVER rejects: the customer has already posted the parcel; rejecting (and emailing them) stays a human
    act.
- Window expiry → one durable ops alert per submission (outbox key `self-tracking-unverified:<submission id>`,
  same text as today's submit alert plus the last verdict). That is when it is a dashboard item.
- Dashboard "Tracking to confirm": rows still inside the window show "checking automatically until <time>"; Confirm
  /Reject stay available (a human may act early; the CAS makes it safe).
- Migration `0018_tracking_verify_checks.sql` (additive): `orders.tracking_verify_checked_at timestamptz`,
  `orders.tracking_verify_last_verdict text`. Additive → normal deploy order (DDL before deploy, verified with
  `information_schema`).

## 5. Quota and limits
3 req/s, 40 numbers per request. One registration per submitted number. Before arming: `getquota` on the account
(read by Santi or the agent session that holds the token). If `quota_remain` cannot cover the expected volume
(non-ES SELF returns per month), Santi buys a plan; at runtime a quota error is `unreadable` plus one durable alert
per day (`track17-quota:<date>`), so numbers fall back to the human queue, never to a pin.

## 6. Tests (pinned to captured real responses, like `tests/trackingVerification.test.ts`)
Fixtures captured once from the live API (by the session holding the token — the portal never copies it):
Vanessa's CTT `DD516270548PT` (register + gettrackinfo, with CTT's key), a made-up CTT-format number, the order
number `313127` (and `311595`) under CTT, a real UPS and DHL parcel, a GLS Spain number (to pin "not enabled"), and a
register with a WRONG key (to pin that a carrier mismatch is not verified). Verdict tests per fixture; cron tests:
verified → claim + pin once; admin wins first → cron `not-pending`, no second pin; unknown/unreadable → stamp only;
expiry → one alert; Preview without token → unreadable. Each wiring test revert-proved.

## 7. Same-deploy / records
- F4 (`feat/f4-1-lifecycle`, `feat/f4-4a-registrations`) replaces `orders` tracking columns with `tracking_attempts`
  and the pin with the lifecycle's `amphora_approve`; F4-2 must carry the re-check onto attempts (recorded in the
  F4 plan's reader/writer list). The pure verdict and lookup move unchanged.
- Inherited weakness, not fixed here (fixed in F4-1 F7): main's `pinSelfTracking` derives the Amphora id as
  `SHP <shopify id>`; a SELF return whose ticket is `RET <n>` (#313313 shape) fails the pin with an alert, never
  silently.

## 8. Calls
- **T1** polling (free gettrackinfo, our cron) over 17track's webhook: the webhook is account-wide (the shameless-agent
  shares the account and tracks outbound parcels), its signature wording could not be verified from the doc, and it
  adds a public endpoint; polling costs no quota.
- **T2** window 72 h, every 2 h; re-check never rejects.
- **T3** only carriers with a proven key; auto-detect never used (wrong carrier tracks silently).
- **T4** v2.4 endpoints (the documented version).

---

# REV 2 — Codex r1 (REVISE, 7) + Santi 2026-12-03 + live fixtures. SUPERSEDES rev 1 where it differs.

**Santi:** (S1) build it INSIDE F4, not on main: evidence is stored per `tracking_attempts` row and the pin is F4's
durable `amphora_approve` effect with the STORED Amphora return id — this closes r1 #3 and #4 by reuse, not by a
main-side patch. Until the F4 cutover, non-Correos/NACEX/bpost numbers keep the human Confirm. (S2) an automatic pin
needs existence AND evidence the parcel is a return travelling to the warehouse after this return was accepted;
anything less goes to the human queue with 17track's evidence shown.

**Fixtures (v2.4, captured 3 Dec by the shameless-agent session, `scratchpad/t17-fixtures/`)** change the rules:
- `register` accepts anything (made-up S10 number → origin 1; order numbers `313127`/`311595` → origin 2), so
  register and `origin` are NEVER evidence (r1 #2 dissolves: origin is dropped from the rule).
- gettrackinfo: order numbers and a real number under a wrong key → `NotFound` / `NotFound_Other`, 0 events;
  a made-up CTT number and the REAL CTT `DD516270548PT` (key 16101) both → rejected `-18019909` "no tracking
  information at this time" → both must be `unreadable`. CTT coverage unproven until a later re-read returns events.
- Destination fields are sparse: `recipient_address.postal_code` null in every capture; country present for UPS
  (GB) and DHL (IT), absent for GLS (city only in `street`). So the warehouse postcode cannot be required.
- GLS Spain (key 100189) works but `register` REQUIRES `destination_postal_code` (else -18010019).
- Quota: a ONE-TIME 200 per account, 89 left; 1 per NEW number; re-register (-18019901), changecarrier and
  gettrackinfo are free. Shared with the shameless-agent tool.

## R2-1 Evidence rule (S2) [r1 #1]
`verified` (auto-pin) requires ALL, read from ONE gettrackinfo accepted item correlated by `number` AND our `carrier`
key (both requests carry the key):
(a) `number` equals the attempt's number (normalised) and `carrier` equals the carrier's proven key;
(b) `latest_status.status` present and not `NotFound`, and ≥1 event with a parseable `time_iso`;
(c) the EARLIEST event is after the submission's `accepted_at` (the parcel's journey began after this return was
    agreed — an old delivered parcel fails);
(d) `recipient_address.country` is present and equals the warehouse country (`ES`, from the Amphora return
    address config, not a literal) — a structured field, never a city/street text match.
Any condition unmet or absent → `unreadable` (human queue). `unknown` only for `NotFound_InvalidCode`. A
number already pinned for another live attempt is refused by a partial UNIQUE on `tracking_attempts(carrier,
locator)` among verified attempts (two returns cannot pin one parcel).
This proves "a new parcel, at that carrier, to Spain, after this return"; it does not prove the customer's identity
— the residual risk is a customer submitting someone else's fresh parcel to Spain, which the warehouse count
(receipt pool) still catches before any money moves.

## R2-2 Stored evidence and ownership (attempt-scoped) [r1 #2, #5, #7]
`tracking_attempts` gains `verification` (`carrier`|`track17`|`human`), `verify_state` (`auto_pending` |
`human_pending` | `verified` | `rejected`), `track17_registered_at`, `last_check_at`, `last_verdict`, `last_evidence
jsonb` (the correlated accepted item), `auto_until` (= submitted_at + 72 h), `checks`. Every write is by
`attempt id` AND its current `verify_state` (an old lookup can never stamp a newer attempt). Ownership is stored:
`auto_pending` only when the carrier has a proven key AND `TRACK17_TOKEN` is configured at submit; otherwise
`human_pending` at once with today's alert (Preview, missing token, unproven carrier).

## R2-3 Re-check (F4 recovery cron's sibling, `/api/cron/tracking-verify`, every 2 h) [r1 #5, #6, #7]
- Due set: `verify_state='auto_pending'`, ordered `last_check_at NULLS FIRST, submitted_at`, limit 40.
- ONE gettrackinfo request for the whole batch (40 numbers, each with its key), ≤1 req per run, 10 s timeout; no
  register in the loop (registration happens once, at submit, and is recorded in `track17_registered_at`; a
  re-registration returning -18019901 is free and also recorded).
- verified → in one transaction: `verify_state='verified'`, evidence frozen, and the lifecycle's SELF tracking hook is
  resumed exactly as an admin confirm does today in F4 (the run's start hook; F4-1 T7) → durable `amphora_approve`
  with the attempt id in its frozen request (F4-4a R3-5 guard).
- `now > auto_until` → `human_pending` + one outbox alert keyed `self-tracking-unverified:<attempt id>`; the same
  sweep catches attempts whose deadline passed while the cron was down (missed runs).
- Never rejects.
- Quota guard: before a register, `getquota` is NOT called per number; a register answered with a quota/daily-limit
  error → attempt `human_pending` + one outbox alert per day `track17-quota:<date>`.

## R2-4 Carriers enabled (proven keys only, frozen in `lib/carriers.ts`)
UPS 100002, DHL Parcel ES 100392, GLS Spain 100189 (register with the warehouse postcode as
`destination_postal_code`), CTT 16101 ONLY after a re-read of `DD516270548PT` returns events (else CTT stays
human). Others stay human until a real parcel proves a key. Each key's service scope is the one proven (DHL Parcel
ES, not DHL Express).

## R2-5 Tests
Every fixture above as a verdict test: order numbers, wrong key, made-up and real-but-empty CTT → `unreadable`;
UPS (recipient GB) and DHL (recipient IT) → `unreadable` by (d); an event before `accepted_at` → `unreadable` by
(c); a GLS register without postcode → refused shape. Real-SQL races: cron vs admin confirm vs reject on one attempt
(both winners); a stale lookup after reject + resubmit stamps nothing. Two attempts with the same parcel → second
refused. No-token submit → `human_pending` + alert.

## Calls
- **Q (Santi):** the one-time quota (89 left, shared with the agent) runs out after ~89 auto-checked returns; a paid
  17track plan or a separate portal account is needed before arming. Until then the code is built and stays off.
- T1 polling — Codex agreed (rationale corrected: the signature is documented; shared-account routing is the reason).
- T2/T3/T4 agreed.

---

# REV 3 — Santi 2026-12-03: "if it's a real tracker and that's it". SUPERSEDES rev 2 where it differs.

Codex r2 = REVISE (cap reached). Its P1 #1 (existence does not prove the parcel belongs to this return) is DECIDED by
Santi: the bar is existence at the carrier, the same bar Correos/NACEX/bpost pin on today. R2-1 (c) first-event-after-
acceptance and (d) recipient country are DROPPED. Still built inside F4 (rev 2 S1).

## R3-1 Verdict `track17` (pure, from one gettrackinfo accepted item correlated by number AND our carrier key)
- **verified** = number equal (normalised: whitespace removed, upper-case) AND `carrier` = our proven key AND
  `latest_status.status` present and ≠ `NotFound` AND ≥1 event with a parseable `time_iso`.
- **unknown** = `NotFound` with sub-status `NotFound_InvalidCode` (refuses at submit; customer corrects).
- **unreadable** = everything else (incl. -18019909, `NotFound_Other`, any error, missing fields).
- `register`/`origin` are never evidence. Order numbers, wrong key, made-up numbers → unreadable per fixtures.

## R3-2 One state, F4's [r2 #2]
No `verify_state`. F4's `tracking_attempts.state` (`submitted`/`verified`/`rejected`) stays the only decision.
Added columns only for the re-check: `auto_check` boolean (stored at submit: carrier has a proven key AND token
configured), `auto_until`, `last_check_at`, `last_verdict`, `evidence jsonb`, `verified_by` (`carrier:<x>` |
`track17` | admin id). Every writer (customer submit, cron, admin confirm, admin reject) is the F4 handler path, by
`attempt id` with `state='submitted'` CAS, in the F4-4a R3-5 lock order; COMMIT first, then the winner wakes the
lifecycle (F4's existing hook resume; recovery already covers a crash in between, `lanes.ts:58`).

## R3-3 Parcel uniqueness [r2 #3]
`tracking_attempts.number_key` = normalised number, stored at submit; partial UNIQUE `(carrier, number_key) WHERE
state='verified'`. A conflict (another verified attempt holds that parcel) → this attempt stays `submitted`,
`auto_check=false`, one outbox alert; never aborts the batch (per-row savepoint). A cancelled/superseded shipment's
attempt keeps its row (history); its uniqueness is released only by an operator reject.

## R3-4 Registration [r2 #4]
At submit (and by the cron for `auto_check` attempts with no `registered_at`): register one number with our key
(+ warehouse postcode for GLS). Outcomes stored: accepted or -18019901 → `registered_at`; quota/daily-limit,
401, -18010019, other code, timeout, malformed → `auto_check=false` + one outbox alert (human queue). Re-trying a
lost registration is free (-18019901).

## R3-5 Cron `/api/cron/tracking-verify`, every 2 h [r2 #5]
Two independent steps, each with its own budget (≤ 60 s total, ≤ 2 requests per step, 3 req/s respected):
(1) **expiry first**: every `auto_check` attempt with `now > auto_until` and `state='submitted'` → `auto_check=false`
    AND its outbox alert (`self-tracking-unverified:<attempt id>`) in ONE statement (`enqueueOpsAlerts` onlyIf CTE);
(2) **lookup**: up to 40 due attempts (`last_check_at NULLS FIRST`), one bulk gettrackinfo; per-row savepoint.
Duplicate cron delivery is harmless (CAS on state). The account's request budget is shared with the agent tool:
an HTTP 429 ends the step and is retried next run (no handoff needed; expiry still runs).
Preview / no token: `auto_check=false` at submit, today's alert at once.

## R3-6 Carriers
UPS (100002) and DHL Parcel ES (100392) enabled; the portal's carrier list gets explicit service options where the
key is service-specific ("DHL Parcel (Spain)" separate from other DHL, "GLS Spain" separate from other GLS); GLS Spain
(100189, register with the warehouse postcode) enabled; CTT (16101) enabled ONLY after the pending re-read of
DD516270548PT returns events. Every other carrier stays human-confirmed.

## R3-7 Tests
Verdict per fixture; a positive specimen = the UPS and GLS delivered captures (they pass the existence rule);
order numbers / wrong key / made-up / CTT-empty → unreadable; normalised duplicate → conflict refusal; registration
failure classes → handoff + alert; expiry with >40 newer attempts still expires; crash after verified commit →
recovery wakes the lifecycle; real-SQL races cron vs admin confirm vs reject (both winners).

## Open (Santi): quota — one-time 200 (89 left, shared with the agent). Built off until he adds TRACK17_TOKEN.

---

# REV 4 — refreshed against `feat/f4-2-3` @ 879a40d (F4-2/3 SHIP). SUPERSEDES rev 3 where it differs.
Base changed: SELF tracking is now `tracking_attempts` (0017/0018/0020), `pinSelfTracking` is deleted, writers live in
`lib/selfTracking.ts`. Inventory: scratchpad/t17-inventory (agent report, summarised here). Built on the same branch,
deployed in the single F4 cutover, OFF until TRACK17_TOKEN exists.

## R4-1 Verifier (R3-1 unchanged in substance)
- `Verifier` (`lib/trackingVerification.ts:20`) gains `"track17"`; pure `track17Verdict(item, number, key)` per R3-1.
- `CarrierOption` (`lib/carriers.ts`) gains `id` (portal option identity) separate from `code` (the value stored and
  sent to Amphora, UNCHANGED), plus `track17Key?: number` and `track17Postcode?: true`. Service-specific options
  ("DHL Parcel (Spain)", "GLS Spain") are new `id`s that keep the existing Amphora `code` ("DHL", "GLS"), so nothing
  sent to Amphora and nothing in the claim index (`carrier` = code) changes. The submitted option id is stored on the
  attempt (`carrier_option`), explicit, never re-derived from the carrier text.
- `verifyWithCarrier(option, number)` takes the CarrierOption (key, postcode) instead of the bare verifier name.
- Warehouse postcode: one constant `WAREHOUSE_POSTCODE` in `lib/warehouse.ts`; `lib/emails.ts:410-415` and
  `actions/shipping.ts` use it (no third literal).
- Enabled: UPS 100002, DHL Parcel ES 100392, GLS Spain 100189 (+postcode). CTT stays human-confirmed (no proven events).

## R4-2 State and writers (replaces R3-2)
- F4's four states stay the only decision (`submitted|verified|rejected|superseded`). No `verified_by` column: a
  17track verification is `decided_by='carrier:track17'` (existing convention).
- New migration `drizzle/0021_track17_auto_check.sql` (additive; applied with 0020 at cutover), on tracking_attempts:
  `carrier_option text`, `auto_check boolean NOT NULL DEFAULT false`, `auto_until timestamptz`,
  `registered_at timestamptz`, `last_check_at timestamptz`, `last_verdict text`, `evidence jsonb`;
  CHECK `NOT auto_check OR auto_until IS NOT NULL`. Partial index `(last_check_at NULLS FIRST) WHERE auto_check AND
  state='submitted'`.
- **Customer submit** (`submitTrackingAttempt`): unchanged INSERT guards. If the option has a track17Key AND the token
  is configured AND the submit-time verdict is not `verified`/`unknown`: insert with `auto_check=true`,
  `auto_until = now()+72h`, and **no** `self-tracking-to-confirm` alert (it is replaced by the expiry alert). Else
  today's behaviour exactly. Registration happens after commit (R4-4).
- **Cron verify** reuses `confirmTrackingAttempt(order, attempt, 'carrier:track17', evidence)` — the existing held
  check, `lifecycleMayDispatch`, approve-effect insert and the post-commit `startEffectDispatch` + `wakeLifecycle`.
  Its one change: an optional `evidence` written in the same statement, and the CAS adds `AND t.auto_check` when the
  caller is the cron (an operator who already decided wins; the cron never re-decides). The cron mints
  `VerifiedOrderId` + submission from the attempt → shipment → order join exactly like `recovery.ts:181`.
- **Admin confirm / reject**: unchanged; both also set `auto_check=false` in their statement.
- **Amphora override** attempts (`refresh.ts:371-378`) are inserted with `auto_check=false` (Amphora decided them).
- **Cutover** `recordSelfAttempts`: `auto_check=false` (A3 ops list stands).
- Customer resubmission while auto-checking: `one_open` refuses `already-submitted` as today for any submitted
  attempt; accepted (an operator reject frees it).

## R4-3 Number claim (replaces R3-3)
F4's index stands unchanged: `(carrier, number_key) WHERE state IN ('verified','superseded') AND number_released_at
IS NULL`; `number_key` is the existing generated column. The plan's own index is DROPPED. Release stays the audited
`registration-ops release-number`. Cron confirm refused `tracking-in-use` (held, or 23505) → one statement sets
`auto_check=false`, `last_verdict='in-use'` with alert `tracking-in-use:<attempt>` (existing key). No savepoints: each
attempt is its own transaction, like every other writer.

## R4-4 Registration (R3-4, adjusted)
After the submit commit (and by the cron for `auto_check AND registered_at IS NULL`): register one number with the
option's key (+ `WAREHOUSE_POSTCODE` when `track17Postcode`). Accepted or -18019901 → `registered_at`. Quota, 401,
-18010019, other code, timeout, malformed → one statement `auto_check=false`, `last_verdict='register-failed:<class>'`
+ alert `self-tracking-to-confirm:<attempt>` (the human queue, existing key). A crash between submit commit and
register leaves `registered_at` NULL; the cron registers it.

## R4-5 Cron `/api/cron/tracking-verify` every 2 h (R3-5, adjusted)
`vercel.json` `crons` entry (same mechanism as the 7 existing crons; moving all of them to Vercel Schedules is a
separate task). `verifyCronRequest`, one `Budget` (≤60 s), 3 req/s. Steps: (1) expiry — `auto_check AND
state='submitted' AND now()>auto_until` → `auto_check=false, last_verdict='expired'` with
`opsAlertStatement({dedupeKey:'self-tracking-unverified:<attempt>'}, onlyIf)` in ONE statement, then `noteQueued`;
(2) registration of unregistered (≤40); (3) lookup — ≤40 due attempts (`last_check_at NULLS FIRST`), one bulk
gettrackinfo; per attempt: verified → R4-2 cron confirm; `unknown` → `auto_check=false` + `self-tracking-to-confirm`
alert (a human decides; the cron never rejects); unreadable → `last_check_at`, `last_verdict`, nothing else. HTTP 429
ends the step. No token → route answers 200 `disabled` and touches nothing.
Dashboard: `SelfTrackingReview` shows "checking automatically until <auto_until>" on `auto_check` rows (an operator
may still decide early; the CAS makes either winner safe).

## R4-6 Tests (R3-7 plus)
Fixtures copied from scratchpad into `tests/fixtures/track17/`. Add: submit with token → auto_check, no to-confirm
alert; without token → today's path byte-for-byte; cron verify vs admin confirm vs admin reject races (pg16, exactly
one decision, one approve effect); cron confirm on a held number → in-use + alert, no verify; override attempt never
auto-checked; expiry alert once across duplicate runs; crash after submit commit → cron registers; option id stored
and Amphora code unchanged for "DHL Parcel (Spain)".

## Codex r4 (REVISE: 1 P1, 1 P2) — coordinator decisions (binding; plan-review cap reached, technical)
- **R4-7 One number identity [P1].** Canonical number = upper-case of the input with every character outside
  ASCII `[A-Za-z0-9]` removed. Submit (and admin entry, Amphora override, cutover) first REFUSES input containing any
  character that is not ASCII alphanumeric, Unicode whitespace (`\p{White_Space}`), a Unicode format char (`\p{Cf}`)
  or `-`/`.`/`/` (`invalid-tracking`, nothing written); the stored `locator` is the canonical form. One JS function
  `canonicalTrackingNumber()` replaces `same()` and every JS comparison (`trackingVerification.ts:22`,
  `refresh.ts:253`, carrier requests). 0021 redefines the generated `number_key` as
  `upper(regexp_replace(locator,'[^A-Za-z0-9]','','g'))` (identical result to the JS function by construction: the
  class is ASCII-only), adds CHECK `number_key ~ '^[A-Z0-9]+$'`, and rebuilds `tracking_attempts_number_claim_uq`.
  Before rebuilding, 0021 asserts no two claiming rows collide under the new key (`assert_true`, fails the migration
  → census decides by hand). Held-number checks keep reading `number_key` (now canonical). Tests on pg16: NBSP,
  U+FEFF, U+200B, spaces, dashes through submit, cron confirm, admin confirm, Amphora override → one claim.
- **R4-8 Handoff without credentials [P2].** The cron's expiry step and a new handoff step run before and regardless
  of the token: with no token, every `auto_check AND state='submitted'` attempt → `auto_check=false,
  last_verdict='disabled'` + `self-tracking-to-confirm:<attempt>` alert in ONE statement (opsAlertStatement onlyIf).
  Provider calls are gated after. Tests: token removed after submit (fresh and overdue), duplicate cron → one alert.

## Build record (feat/f4-track17 4f8d55e..c57ae30) + R4-9 (coordinator, binding; corrects R4-7)
Divergences ACCEPTED: 2 (no admin number writer), 3 (`self-tracking-override-refused:<registration>`), 4, 5 (Zod
`carrierOption`; stored `carrier` stays the Amphora code), 6 (quota lands in `code:<n>`, same handoff), 7 (failed
lookup stamps only, bounded by the 72 h expiry; hourly `tracking-verify-failed:<hour>`; 400 ms spacing;
maxDuration 90; gettrackinfo only at submit), 8.
**R4-9, which REJECTS divergence 1 and corrects R4-7.** R4-7 wrongly made the stored `locator` the canonical form,
so NACEX "7280/13972666" was pinned at Amphora (write-once) as "728013972666". Identity and the number are two
values:
- `locator` = the carrier's own form: the input with Unicode whitespace (`\p{White_Space}`) and format characters
  (`\p{Cf}`) removed, separators `-` `.` `/` kept, upper-cased. This is what is stored, shown, sent to the carrier
  lookups and pinned at Amphora.
- `number_key` = `canonicalTrackingNumber(locator)` = the generated column (ASCII `[A-Za-z0-9]` only, upper-cased),
  used for the claim, held checks and every comparison.
- The input refusal (`invalid-tracking`) stays as in R4-7, so `locator` only ever holds ASCII alphanumerics plus
  `-./`, and the SQL key equals the JS key by construction.
- `amphoraApprove` read-back compares canonical forms, which is correct; the value sent is `locator`.
- Tests: NACEX "7280/13972666" is stored and pinned with its slash and claims as "728013972666"; NBSP, U+FEFF and
  U+200B variants give the same `locator` and the same claim.

## Codex code review (9840589): NOT SHIP, 1 P2 — fix decisions (coordinator, binding)
- **R4-10 Deadline enforced in the decision.** The cron's confirm statement adds `t.auto_until > now()`; an attempt
  whose deadline has passed is, in the SAME statement, handed off (`auto_check=false, last_verdict='expired'` +
  `self-tracking-unverified:<attempt>` alert) and never verified, never given an approve effect. Registration and
  lookup selections exclude `auto_until <= now()`. Expiry drains pages of 200 while the Budget allows and the route
  reports the remaining backlog (`expiry_backlog`); a non-zero backlog raises one alert per hour
  (`tracking-verify-backlog:<hour>`). Tests: Codex's 201-overdue reproduction (0 verifications, 201 handoffs across
  runs) and the deadline-passes-during-lookup reproduction (no dispatch, one handoff).
- **R4-11 `isOrderReference` re-framed.** The stopgap's root fix (verify before pin) now exists: every pin is
  carrier-verified or operator-confirmed. The check stays as input validation against the order's own stored
  references (explicit data) giving the customer an immediate message; it no longer guards the pin. Its comment is
  rewritten to say so; no behaviour change.
- The intermittent `lifecycleRuntime` (d) SELF wake failure (pre-existing at 879a40d, ~2 in 5) is being diagnosed;
  its root fix lands before either branch is called done.

## SELF wake diagnosis (scratchpad probe, 22 runs) — decisions (coordinator, binding)
Root cause of the flake: the test used `waitForHook(token)` as "the body is parked on the hook", but a start Hook
exists from admission (`workflow/docs/.../start.mdx:118`), so a verified commit racing the run's last
`selfWaitState` read ends the run via the read (correct) and `resumeHook` gets HookNotFound (documented success).
Two real recovery holes found behind it (narrow; worst case a SELF run waiting forever after day 10, no money or
customer effect): (a) `stampChecked` writes `lifecycle_checked_at` BEFORE the wake, so a failed wake is never
retried; (b) `selfWake` compares `decided_at` to `lifecycle_checked_at` (a clock watermark, rule 4) and can miss an
attempt committed during a scan; (c) a run started but never recorded, then verified, is never repaired.
- **W1 (test):** both (d) tests wait on the run's own event log, not on `waitForHook`: the third completed
  `selfWaitState` step with a null `verifiedAttemptId`, then commit the verified attempt; `woken:true` is then a fact.
  `beforeEach` cancels every leftover run in the test world (not only lifecycle runs), which removes the stray
  `effectDispatch` FatalErrors.
- **W2 (code):** explicit progress replaces the watermark. Additive migration (0022): `return_submissions.
  self_woken_attempt_id uuid REFERENCES tracking_attempts(id)`. Recovery and the producers set it only AFTER
  `wakeLifecycle` returns (woken or HookNotFound), by CAS `IS DISTINCT FROM`. `selfWake` = a verified attempt of a
  live SELF shipment whose id IS DISTINCT FROM `self_woken_attempt_id`; with `workflow_run_id IS NULL` it routes to the
  existing "none" start path (same generation, HookConflict records it). `lifecycle_checked_at` stays for scan
  rotation only and is no longer read by `selfWake`. A failed wake leaves the column unchanged → retried next scan.
  Tests: wake throws transiently → retried and recorded; verified commit during a recovery scan → woken next scan;
  run started but unrecorded then verified → repaired; duplicate wake harmless.
These land on `feat/f4-track17` (the stack ships as one cutover); `feat/f4-2-3` alone is NOT shippable without W2.

## Fix round record (9616599 R4-10, 2e4f8ec R4-11, 19c911b W1, ba0a053 W2) — F4-2/3 + 17track SHIP (2026-12-03)
Divergences 1–5 accepted (Codex: FOUNDATION). Codex verify: both R4-10 reproductions and all three recovery holes
CLOSED; isOrderReference FOUNDATION as input validation; no P1/P2. **SHIP.**
Coordinator gates at ba0a053: tsc 0, eslint 0, 205 files / 2137 passed; lifecycleRuntime 10/10 (implementer 20/20 ×2).
Cutover order (load-bearing): 0020 → 0021 → 0022 applied by Santi BEFORE the code serves (Drizzle select lists every
column — PR #38 outage class). The stack ships as one: feat/f4-2-3 alone is not shippable without W2.
Still before cutover: D4 screenshots, `free` prefill (Santi), TRACK17_TOKEN + quota plan (Santi; off without it).
