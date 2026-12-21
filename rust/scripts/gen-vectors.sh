#!/usr/bin/env bash
# Regenerate rust/interop/vectors from the production JS modules.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
"$BRIDGE_NODE" --version
"$BRIDGE_NODE" --no-warnings --experimental-transform-types "$RUST_ROOT/interop/gen-vectors.mjs"
