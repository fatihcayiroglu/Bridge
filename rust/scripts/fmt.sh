#!/usr/bin/env bash
# Apply rustfmt to the workspace.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
cd "$RUST_ROOT"
cargo fmt --all
