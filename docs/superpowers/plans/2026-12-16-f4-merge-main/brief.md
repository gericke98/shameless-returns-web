# F4 cutover: merge main into the F4 stack — analysis brief (READ-ONLY)

## Rules (verbatim, Santi's HARD RULES)
Foundations, not patches:
1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix (or stop and ask) — never ship the patch silently.
2. Before designing anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding. State in the design which official primitive you use, or why none fits.
Judge FOUNDATION vs PATCH for every mechanism you propose.
Read all inputs first: open and read every input (code on both sides, the plans, the PR bodies via `gh pr view <n>` as account gericke98). Seeing a file in a list is not reading it. If you can't open something, say exactly what and why.
Records first: cite file:line for every claim. Separate what you verified from what you infer.

## The situation
- F4 stack = branch `feat/amphora-stock-holds` @ 391379f, worktree `/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-stock-holds`. It is 175 commits ahead of main, with migrations 0017–0029: the per-return lifecycle on Vercel Workflow, parcel registrations, 17track, payments, change-return-method, gateway fences, Amphora stock holds. It REPLACES large parts of the old settlement/admission/cron flow.
- main = `origin/main` @ 0e671df. Merge base = see `merge-base` in this folder.
- Main gained 5 PRs since the merge base: #58 fix/cancel-stray-command, #59 chore/auto-approve-6h, #60 feat/return-window-15d, #61 feat/portal-locales, #62 fix/amphora-listing-pages (today; complete Amphora listing reader, three auto-approve modes, read-only reconciliation; plan docs/superpowers/plans/2026-12-14-*.md on main).
- The 39 conflicted files and which main PRs touched each: `conflict-map.txt` in this folder.
- Known: F4 has its OWN Amphora pager with the same page-1-only bug #62 fixed (memory note). Find it and say how #62's reader replaces it.
- Plans for F4 live in the repo under docs/superpowers/plans (check both the wt-stock-holds tree and `git show origin/docs/f4-return-lifecycle:docs/...`).

## Tools
- Inspect with `/usr/bin/git` (never bare git): `git -C <wt> show origin/main:<path>`, `git diff <merge-base> origin/main -- <path>`, `git diff <merge-base> HEAD -- <path>`, `git merge-tree --write-tree HEAD origin/main` for the conflicted content.
- DO NOT edit, commit, merge, push, install, or touch any database or external service. Read only.

## Your output (write it to the file named in your task, then return a short summary)
For EACH file in your group:
- what main's PR changed and WHY (intent, 1–3 lines, with file:line);
- what F4 changed there and why;
- the proposed resolution: take-F4 / take-main / combine (describe exactly) / port main's intent into F4's new location (name it);
- whether main's intent still applies under F4 at all (e.g. the code path F4 deleted);
- risk (money / orders / emails / none) and the tests that prove it;
- FOUNDATION or PATCH for the proposed mechanism.
Also list: main changes in your PRs that did NOT conflict but are semantically broken or bypassed by F4 (silent merges are the real danger: a clean auto-merge into a function F4 no longer calls).
