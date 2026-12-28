ONE code review of a diff against its plan. Read-only: do not modify files.

Santi's HARD RULES (verbatim): "Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, 'until phase N' stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently." "Before designing anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding." Judge every mechanism FOUNDATION or PATCH. Identity, state and ownership are explicit data with stable ids.

Inputs:
- Worktree /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-cutover, branch feat/f4-cutover. Diff to review: `git diff 7671214..HEAD -- lib db scripts tests` (HEAD = the latest commit; plan-only commits are in between).
- Spec: docs/superpowers/plans/2026-12-16-f4-merge-main.md, sections "## Rev 5 — B8 fixes", "### Rev 5, round 1", "### Rev 5, round 2" (the decisions table says which A/B was taken). Your own earlier plan reviews: docs/superpowers/plans/2026-12-16-f4-merge-main/codex_rev5_r1.md and codex_rev5_r2.md.
- Test and build output: /private/tmp/claude-501/s/682004537387/scratchpad/b8r2/tsc.txt, suite.txt, build.txt (may still be being written; read what exists).
- Rehearsal-1 outputs: /private/tmp/claude-501/s/682004537387/scratchpad/b8/out/.
- Amphora spec: /Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-agent/docs/amphora/company-api.yaml. Workflow skill (should be untouched): /Users/santiagogerickeparga/.claude/plugins/cache/claude-plugins-official/vercel/0.56.0/skills/workflow/SKILL.md.

Phase A (independent): review the diff for correctness bugs and for implementation mistakes against the spec: especially the per-order capture transaction (lib/parcels/cutover.ts captureOrder / runRegistrationImport), readAmphoraForCensus ownership and by-id checks, evidenceDrift / DRIFT_FACTS, runRegistrationRecord's precondition, decisionTerminal, the typed SKU reader and its three consumers, loadLegacyDeps, legacyTerms' completeness holds, the CLI exit codes and --json, the runbook steps, and the tests (do they prove what they claim?). Include anything that would make the real cutover or rehearsal 2 fail.
Phase B: list which plan items are implemented as specified, which deviate (say whether the deviation is recorded in the plan), and which are missing.

Output: files opened (every one), findings as P1/P2/P3 with file:line and FOUNDATION/PATCH, then a verdict. Under 100 lines.
