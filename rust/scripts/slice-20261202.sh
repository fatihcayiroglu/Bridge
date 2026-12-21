#!/usr/bin/env bash
# Bounded bridge-core slice approved by E while heavy-D.lock is held:
# nice 19, 4 jobs, D: target, bridge-core only, <= 25 min, stop if MemAvailable < 2 GiB.
# Focused evidence only — not the C gate.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
export CARGO_TARGET_DIR=/mnt/d/bridge-build/rust/target-slice
export CARGO_BUILD_JOBS=4
LOCK=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/.evren-handoff/codex-20261122/continuation/LOCKS/heavy-C-slice.lock
STRESS_RUNS=${1:-50}
start=$(date --iso-8601=seconds)
end=$(date --iso-8601=seconds -d '+25 min')
echo "C (rust-shared-services) bounded bridge-core slice, nice 19, jobs 4; start=$start expected_end=$end" > "$LOCK"
cleanup() { rm -f "$LOCK"; kill "${watch_pid:-0}" 2>/dev/null; echo "SLICE_END $(date --iso-8601=seconds)"; }
trap cleanup EXIT
echo "SLICE_START $start"; free -g; uptime
avail=$(awk '/MemAvailable/ {print int($2/1048576)}' /proc/meminfo)
[[ $avail -ge 2 ]] || { echo "ABORT: MemAvailable ${avail} GiB < 2"; exit 3; }
mkdir -p "$CARGO_TARGET_DIR"
# Memory watchdog: kill our cargo/rustc/test processes if available memory < 2 GiB.
( while sleep 5; do
    kb=$(awk '/MemAvailable/ {print $2}' /proc/meminfo)
    if (( kb < 2097152 )); then echo "WATCHDOG: MemAvailable ${kb} kB < 2 GiB, stopping"; pkill -f "$CARGO_TARGET_DIR" ; pkill -f 'cargo .*-p bridge-core'; exit; fi
  done ) & watch_pid=$!
cd "$RUST_ROOT"
run() { echo "== $* (load: $(cut -d' ' -f1-3 /proc/loadavg))"; timeout --kill-after=10 "$remaining" nice -n 19 "$@"; }
deadline=$(( $(date +%s) + 25*60 ))
step() { remaining=$(( deadline - $(date +%s) )); (( remaining > 30 )) || { echo "ABORT: 25 min budget used"; exit 4; }; run "$@"; }
step rustfmt --edition 2024 --check bridge-core/src/*.rs bridge-core/tests/*.rs || echo "FMT_DIFF (recorded, not fixed in slice)"
step cargo clippy -p bridge-core --all-targets --all-features -- -D warnings; echo "CLIPPY_EXIT=$?"
step cargo test -p bridge-core --all-features; echo "TEST_ALL_FEATURES_EXIT=$?"
step cargo test -p bridge-core; echo "TEST_DEFAULT_EXIT=$?"
step bash scripts/sqlite-interop.sh; echo "SQLITE_INTEROP_EXIT=$?"
step cargo test -p bridge-core --all-features --test concurrency --test robustness --no-run || { echo "STRESS_SKIPPED: stress targets do not build"; exit 5; }
pass=0; fail=0
for i in $(seq 1 "$STRESS_RUNS"); do
  remaining=$(( deadline - $(date +%s) )); (( remaining > 30 )) || { echo "STRESS stopped at run $i: budget"; break; }
  if timeout "$remaining" nice -n 19 cargo test -q -p bridge-core --all-features --test concurrency --test robustness > /tmp/bridge-stress-$i.log 2>&1; then
    pass=$((pass+1))
  else
    fail=$((fail+1)); echo "stress run $i FAILED (load $(cut -d' ' -f1-3 /proc/loadavg))"; grep -E "panicked|FAILED|test result" /tmp/bridge-stress-$i.log | head -8
  fi
done
echo "STRESS_REPEAT runs=$((pass+fail)) pass=$pass fail=$fail load=$(cut -d' ' -f1-3 /proc/loadavg)"
free -g
