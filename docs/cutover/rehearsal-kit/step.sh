#!/bin/bash
# Usage: step.sh <label> <command...>   — times one runbook command; output to out/<label>.txt; row in out/steps.tsv
S=/private/tmp/claude-501/s/099764932132/scratchpad/r7
L=$1; shift
t0=$(date -u +%s); start=$(date -u +%FT%TZ)
GUARD_STEP="$L" "$@" > $S/out/$L.txt 2>&1
rc=$?
t1=$(date -u +%s)
printf "%s\t%s\t%s\t%ss\texit %s\n" "$L" "$start" "$(date -u +%FT%TZ)" "$((t1-t0))" "$rc" >> $S/out/steps.tsv
echo "[$L] exit $rc in $((t1-t0))s"; tail -n ${TAILN:-25} $S/out/$L.txt
exit $rc
