#!/bin/bash
# Read-only query against production (default_transaction_read_only + BEGIN READ ONLY). Usage: prodq.sh "<sql>"
set -euo pipefail
S=/private/tmp/claude-501/s/342033753647/scratchpad
PGHOSTADDR=$(dig +short A ep-tight-tooth-a2f2s899.eu-central-1.aws.neon.tech | grep -E "^[0-9.]+$" | head -1) PGGSSENCMODE=disable PGOPTIONS='-c default_transaction_read_only=on' PGCONNECT_TIMEOUT=120 psql "$(cat $S/prod.url)" -X -A -F ' | ' -v ON_ERROR_STOP=1 -c "begin read only;" -c "$1" -c "commit;"
