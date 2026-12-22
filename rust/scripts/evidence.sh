#!/usr/bin/env bash
# Regenerate vectors, run the full check and the negative controls, and save
# the logs as evidence. Usage: bash rust/scripts/evidence.sh <evidence-dir>
set -uo pipefail
DIR="$1"; STAMP=$(date -u +%Y%m%d)
S="$(dirname "${BASH_SOURCE[0]}")"
mkdir -p "$DIR"
{ echo "# $(date -u +%FT%TZ) gen-vectors"; bash "$S/gen-vectors.sh"; echo "exit=$?"; } > "$DIR/rust-core-vectors-$STAMP.log" 2>&1
{ echo "# $(date -u +%FT%TZ) check.sh"; bash "$S/check.sh"; echo "exit=$?"; } > "$DIR/rust-core-tests-$STAMP.log" 2>&1
{ echo "# $(date -u +%FT%TZ) negative-controls.sh"; bash "$S/negative-controls.sh"; echo "exit=$?"; } > "$DIR/rust-core-negative-controls-$STAMP.log" 2>&1
tail -n 3 "$DIR"/rust-core-*-"$STAMP".log
