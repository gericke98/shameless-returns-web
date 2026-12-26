#!/bin/bash
# The runbook's TSX, through the wrapper: node_modules/.bin/tsx (= npx tsx, no registry access).
exec /private/tmp/claude-501/s/099764932132/scratchpad/r7/kit/run.sh ./node_modules/.bin/tsx --conditions=react-server --tsconfig tsconfig.scripts.json "$@"
