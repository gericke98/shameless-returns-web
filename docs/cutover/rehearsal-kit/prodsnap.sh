#!/bin/bash
# Read-only snapshot of 16 production tables: count + md5 of all rows. Usage: prodsnap.sh <label>
set -euo pipefail
S=/private/tmp/claude-501/s/342033753647/scratchpad
OUT=$S/r6/out/prod-$1.tsv
TABLES="orders productsorder return_submissions submission_lines return_labels ops_alerts settlement_operations settlement_holds parcel_observations parcel_state receipt_shortfalls outbound_orders outbound_carrier_refs pickup_proposals pickup_attempts legacy_replacement_orders"
Q="select now()::text, 'taken', '';"
for t in $TABLES; do Q="$Q select '$t', count(*)::text, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) from $t x;"; done
PGHOSTADDR=$(dig +short A ep-tight-tooth-a2f2s899.eu-central-1.aws.neon.tech | grep -E "^[0-9.]+$" | head -1) PGGSSENCMODE=disable PGOPTIONS='-c default_transaction_read_only=on' PGCONNECT_TIMEOUT=120 psql "$(cat $S/prod.url)" -X -A -t -F $'\t' -v ON_ERROR_STOP=1 -c "begin read only; $Q commit;" | grep -v -E '^(BEGIN|COMMIT)$' > $OUT
cat $OUT
