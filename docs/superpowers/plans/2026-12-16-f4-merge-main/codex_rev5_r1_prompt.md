You are reviewing a PLAN (no code yet) for fixing three findings from a cutover rehearsal of the Shameless returns app. Read-only: do not modify files.

## Santi's HARD RULES (verbatim)
1. "Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, 'until phase N' stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently."
2. "Before designing anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding."
- Judge every mechanism FOUNDATION or PATCH. A phase is not done while any mechanism is PATCH.
- Identity, state and ownership are explicit data with stable ids, never derived from content, position or names.
- Plan once, then build. (Note from the coordinator: a bounded, Retry-After-honouring backoff for a DOCUMENTED 429 could be the provider's contract rather than a retry hack. Judge that explicitly, against what the provider actually documents.)

## Inputs (open them yourself)
- Repo worktree: /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover (branch feat/f4-cutover, HEAD c410037; the code is the same as 7671214, only the plan doc changed).
- Plan: docs/superpowers/plans/2026-12-16-f4-merge-main.md. Read "Rules", "Rev 4", and the two "B8 rehearsal" sections (from the line "## B8 rehearsal — 17 Dec 2026"). The B8 run section has findings F-B8-1..4 with file:line.
- Rehearsal-1 outputs: /private/tmp/claude-501/s/682004537387/scratchpad/b8/ (run.sh, guard.mjs, out/13-import-record.txt = the unstable_cache stack trace, out/13-import-record-429*.txt = the 429 traces, amph-h.txt = headers of one Amphora 200 response). netlog.txt is 1 MB: do not read it whole.
- Code: lib/parcels/cutover.ts (whole), lib/parcels/legacyParcel.ts, lib/settlement/legacy.ts, lib/settlement/legacyTerms.ts, db/fees.ts, lib/parcels/providers.ts, lib/parcels/cutoverRegistrationsCli.ts, lib/parcels/registrationOpsCli.ts, lib/parcels/ops.ts (record), lib/server/amphoraListing.ts, lib/server/amphora.ts, lib/stockHolds/replacements.ts, lib/lifecycle/variantSkus.ts, scripts/reconcile-legacy.ts (deps at ~:142-152), lib/cutover/runbook.ts, tests/cutoverRegistrations.test.ts (:61 mocks legacyTerms).
- Amphora Company API spec: /Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/docs/amphora/company-api.yaml (search for order_names, 429, Retry-After, Pagination).
- Official skill that covers the app's durable runtime (this change should not touch it, confirm): /Users/santiagogerickeparga/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/workflow/SKILL.md. Also Next's unstable_cache in node_modules/next/dist/server/web/spec-extension/unstable-cache.js (why it throws outside a Next request).

## PHASE A (independent): do this FIRST, before you read the "## Rev 5" section of the plan
Read the plan only up to (not including) the line "## Rev 5 — B8 fixes". Then, from the code, write your OWN root-cause design for:
- F-B8-1: getFeeTable (Next unstable_cache) wired into the legacy pricing used by the CLI; and "one decision that throws aborts the whole pass" (cutover.ts:293-296). What should a per-decision typed outcome cover, and what must NOT be caught?
- F-B8-2: the census (cutover.ts:98-108) vs postcondition g (:767-786).
- F-B8-3: Amphora read once per order (:141); 429 aborts the pass; import-record re-reads every provider (:968-972) although import-evidence stored the evidence. Is recording from stored evidence safe? What about 429?
For each mechanism: FOUNDATION vs PATCH, with code file:line and skill/spec path:line.

## PHASE B: now read "## Rev 5 — B8 fixes" (to the end of the file)
Compare it with your Phase A. For each Rev 5 item (R5-1 .. R5-4, the runbook change, and the A/B decision R5-D1): agree / change / missed, FOUNDATION vs PATCH, with evidence. Check every factual claim Rev 5 makes against the code (e.g. "legacy.ts appDeps is dead", "legacyParcel has no Next caller", "the spec documents no 429"). List anything Rev 5 misses that would make rehearsal 2 fail (runbook steps 0019 onwards also run in rehearsal 2: payments, bind, drain, residual decisions, notification dispositions, stock backfill, collection, final postconditions, activation config, prearm report, activation inventory).

## Output
1. Files and skills you opened (every one, with path). 
2. Phase A findings.
3. Phase B verdict per item, then an overall verdict: READY TO BUILD or NOT READY, with the exact required changes, numbered.
Be concise and concrete.
