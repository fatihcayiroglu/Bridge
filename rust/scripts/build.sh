#!/usr/bin/env bash
# Quick compile + test loop (no coverage).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
cd "$RUST_ROOT"
cargo test --workspace --all-features "$@"
