#!/bin/bash
# psql to the rehearsal branch ONLY (IPv4 forced: IPv6 to Neon times out on this network). Usage: psql.sh <psql args...>
S=/private/tmp/claude-501/s/342033753647/scratchpad
U="$(cat $S/r6/branch.url)"
case "$U" in *@ep-gentle-frog-a2y8uevk.*) ;; *) echo "not the branch" >&2; exit 99;; esac
IP=$(dig +short A ep-gentle-frog-a2y8uevk.eu-central-1.aws.neon.tech | grep -E '^[0-9.]+$' | head -1)
PGHOSTADDR=$IP PGGSSENCMODE=disable exec psql "$U" -X -v ON_ERROR_STOP=1 "$@"
