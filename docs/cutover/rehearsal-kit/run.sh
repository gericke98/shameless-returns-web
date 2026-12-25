#!/bin/bash
# Rehearsal-6 wrapper: every runbook process runs through this.
# Usage: GUARD_STEP=<step> [GUARD_ALLOW_CORREOS=1] run.sh <command...>   (cwd = worktree)
set -euo pipefail
S=/private/tmp/claude-501/s/342033753647/scratchpad
W=/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-build
ENVFILE=/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/.env
BRANCH_URL="$(cat $S/r6/branch.url)"
case "$BRANCH_URL" in *@ep-gentle-frog-a2y8uevk.*) ;; *) echo "[run.sh] branch.url is not the rehearsal branch" >&2; exit 99;; esac
case "$BRANCH_URL" in *ep-tight-tooth-a2f2s899*) echo "[run.sh] production host refused" >&2; exit 99;; esac
export DATABASE_URL="$BRANCH_URL"
export DOTENV_CONFIG_PATH="$ENVFILE"
# Server-only Shopify names from the NEXT_PUBLIC_ ones (read, never copied to disk); senders blanked.
eval "$(node $S/r6/kit/envexport.cjs "$W" "$ENVFILE")"
export POSTMARK_SERVER_TOKEN="" GMAIL_PASSWORD="" GMAIL_SECRET="" REFRESH_TOKEN=""
export AUTO_APPROVE_GRACE_DAYS=0 AUTO_APPROVE_MAX_PER_RUN=5
export GUARD_BRANCH_HOST=ep-gentle-frog-a2y8uevk
export GUARD_SHOP_HOST="$(node -e 'console.log(new URL(process.argv[1]).host)' "$SHOPIFY_SHOP_URL")"
export GUARD_AMPHORA_HOSTS=api.amphoralogistics.com
export GUARD_LOG=$S/r6/netlog.txt
export GUARD_STEP="${GUARD_STEP:--}"
export GUARD_ALLOW_CORREOS="${GUARD_ALLOW_CORREOS:-0}"
export NODE_OPTIONS="--import $S/r6/kit/guard.mjs ${NODE_OPTIONS:-}"
cd "${RUN_CWD:-$W}"
exec "$@"
