#!/usr/bin/env bash
# Repeat the concurrency stress tests N times (default 50) and count failures.
#   bash rust/scripts/stress-repeat.sh [N]
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
cd "$RUST_ROOT"
runs=${1:-50}
cargo test -p bridge-core --all-features --test concurrency --test robustness --no-run || exit 1
pass=0; fail=0
for i in $(seq 1 "$runs"); do
  if cargo test -q -p bridge-core --all-features --test concurrency --test robustness -- concurrent independent many_writers contend injected isolated > "/tmp/bridge-stress-$i.log" 2>&1; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1)); echo "run $i FAILED"; grep -E "panicked|FAILED" "/tmp/bridge-stress-$i.log" | head -5
  fi
done
echo "STRESS_REPEAT runs=$runs pass=$pass fail=$fail"
[[ $fail -eq 0 ]]
