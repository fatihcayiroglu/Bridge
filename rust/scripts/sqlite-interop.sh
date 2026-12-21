#!/usr/bin/env bash
# Rust <-> TS SQLite CAS interop on one database file (see
# interop/sqlite-cas-interop.mjs for the four steps).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
cd "$RUST_ROOT"
dir=$(mktemp -d /tmp/bridge-sqlite-interop.XXXXXXXX)
export BRIDGE_SQLITE_INTEROP_DIR="$dir"
run_step() {
  BRIDGE_SQLITE_INTEROP_STEP="$1" cargo test -p bridge-core --all-features --test sqlite_interop -- --exact "$2"
}
node_step() {
  "$BRIDGE_NODE" --no-warnings --experimental-transform-types "$RUST_ROOT/interop/sqlite-cas-interop.mjs" "$dir" "$1"
}
run_step 1 sqlite_interop_step1_rust_writes
node_step js-cas
run_step 3 sqlite_interop_step3_rust_cas_over_js
node_step js-final
echo "SQLITE_CAS_INTEROP_ALL=OK dir=$dir"
