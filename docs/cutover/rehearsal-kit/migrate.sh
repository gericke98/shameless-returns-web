#!/bin/bash
# Apply one drizzle migration file to the branch: psql --single-transaction, ON_ERROR_STOP.
cd /Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-build
exec /private/tmp/claude-501/s/099764932132/scratchpad/r7/kit/psql.sh --single-transaction -f "drizzle/$1"
