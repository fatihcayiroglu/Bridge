#!/usr/bin/env bash
# Full verification of rust/ inside WSL: fmt, clippy, tests (default and
# all features), interop vectors both directions, line coverage.
#   bash rust/scripts/check.sh [log-file]
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
cd "$RUST_ROOT"

echo "== toolchain"; cargo --version; rustc --version; cargo llvm-cov --version; "$BRIDGE_NODE" --version
echo "== cargo fmt --check"; cargo fmt --all --check
echo "== cargo clippy (all targets, all features) -D warnings"
cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
echo "== cargo clippy bridge-net live suite (test = false target: compiled and linted, never run here)"
cargo clippy --locked -p bridge-net --test live_server -- -D warnings
echo "== cargo clippy sidecar OS-keyed suite (test = false target: run by node-ipc.sh inside the Secret Service fixture)"
cargo clippy --locked -p bridge-core-sidecar --test launch_os -- -D warnings
echo "== cargo test (default features)"; cargo test --locked -p bridge-core
echo "== cargo test (all features)"; cargo test --locked --workspace --all-features
echo "== reverse interop: Rust-written records opened by the JS modules"
OUT="${BRIDGE_RUST_INTEROP_OUT:-$CARGO_TARGET_DIR/rust-produced-records.json}"
rm -f "$OUT"
BRIDGE_RUST_INTEROP_OUT="$OUT" cargo test --locked -p bridge-core --all-features -- --exact interop_tests::emit_rust_produced_records_for_js
test -s "$OUT"
"$BRIDGE_NODE" --no-warnings --experimental-transform-types "$RUST_ROOT/interop/verify-rust-output.mjs" "$OUT"
echo "== coverage (cargo llvm-cov, all features, gate: 90% lines)"
cargo llvm-cov --locked --workspace --all-features --summary-only --ignore-filename-regex 'interop_tests.rs' --fail-under-lines 90
echo "== OK"
