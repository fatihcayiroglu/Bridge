#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
cd "$RUST_ROOT"
cargo clippy --workspace --all-targets --all-features --keep-going -- -D warnings
