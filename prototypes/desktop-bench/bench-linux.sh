#!/usr/bin/env bash
# usage: bench-linux.sh <run-name> <rounds> [only]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
node_bin=/root/.cache/bridge-codex-media11.gf7UH6TL/node-v24.20.0-linux-x64/bin/node
out=/opt/bridge-desktop-bench/results/$1
env ${BENCH_ENVS:-} "$node_bin" "$here/run-benchmark-linux.mjs" "$out" "$2" ${3:-}
"$node_bin" "$here/summarize.mjs" "$out"
mkdir -p "$here/results/$1"
cp "$out/runs.json" "$out/summary.json" "$here/results/$1/"
for d in "$out"/*/; do n=$(basename "$d"); mkdir -p "$here/results/$1/$n"; cp "$d"/samples.csv "$d"/app.log "$d"/stderr.log "$here/results/$1/$n/" 2>/dev/null || true; done
