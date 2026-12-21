#!/usr/bin/env bash
# Type-check GPUI + accesskit patch for x86_64-pc-windows-gnu (no linking, no exe produced).
source "$(dirname "$0")/env.sh"
rustup target add x86_64-pc-windows-gnu 2>&1 | tail -2
export CARGO_TARGET_DIR=/root/gpui-spikes/target-wincheck
bash "$(dirname "$0")/cargo.sh" check -p bridge-a11y-spike --target x86_64-pc-windows-gnu 2>&1 | grep -v "^\s*Checking\|^\s*Compiling\|Downloaded\|Downloading" | tail -60
