#!/bin/bash
# The runbook's TSX, through the wrapper: node_modules/.bin/tsx (= npx tsx, no registry access).
exec /private/tmp/claude-501/s/342033753647/scratchpad/r6/kit/run.sh ./node_modules/.bin/tsx --conditions=react-server --tsconfig tsconfig.scripts.json "$@"
