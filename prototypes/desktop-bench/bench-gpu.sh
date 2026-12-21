#!/usr/bin/env bash
# usage: bench-gpu.sh <run-name> <rounds> <configs.json> [only]   (env: BENCH_COLD, BENCH_SCROLL_S)
# Starts the Windows GPU sampler, runs the configurations, stops the sampler, summarises.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
node_bin=/root/.cache/bridge-codex-media11.gf7UH6TL/node-v24.20.0-linux-x64/bin/node
out=/opt/bridge-desktop-bench/results/$1
win=/mnt/d/bridge-desktop-bench/results/$1; mkdir -p "$win" "$out"
cp "$here/$3" /opt/bridge-desktop-bench/configs.json
# The Windows GPU sampler is started and stopped by bench-gpu.ps1 around this script.
BENCH_CONFIG=/opt/bridge-desktop-bench/configs.json "$node_bin" "$here/run-benchmark-linux.mjs" "$out" "$2" ${4:-}
touch "$win/stop"; sleep 3
cp "$out/runs.json" "$win/"
"$node_bin" "$here/summarize-gpu.mjs" "$out" "$win/gpu.csv" | tee "$win/summary-gpu.txt"
cp "$out/summary-gpu.json" "$win/"
mkdir -p "$here/results/$1"; cp "$win"/{runs.json,summary-gpu.json,summary-gpu.txt,gpu.csv} "$here/results/$1/"
# Chat workload: switch, delivery, frame and key latencies with memory from the per-run samples.
if [[ $3 == *chat* ]]; then
  "$node_bin" "$here/summarize-chat.mjs" "$out" "$win/gpu.csv" | tee "$win/summary-chat.txt"
  cp "$out/summary-chat.json" "$win/"; cp "$out/summary-chat.json" "$win/summary-chat.txt" "$here/results/$1/"
fi
if [[ $3 == *long* ]]; then
  "$node_bin" "$here/summarize-long.mjs" "$out" | tee "$win/summary-long.txt"
  cp "$out/summary-long.json" "$win/"; cp "$out/summary-long.json" "$win/summary-long.txt" "$here/results/$1/"
fi
# Per-run samples and logs (small), for re-analysis.
tar -C "$out" -czf "$win/runs-raw.tgz" --exclude=profile .
