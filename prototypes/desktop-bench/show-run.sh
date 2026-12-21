#!/usr/bin/env bash
# Print each run's app log (truncated lines) and the end of its stderr. usage: show-run.sh <result-name> [pattern]
cd "/opt/bridge-desktop-bench/results/$1" || exit 1
for d in ${2:-00-*}; do
  echo "== $d"
  cut -c1-200 "$d/app.log"
  echo "-- stderr"
  grep -v -E '^\s*$' "$d/stderr.log" | tail -${TAILN:-6} | cut -c1-240
done
