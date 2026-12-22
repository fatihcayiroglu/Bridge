#!/usr/bin/env bash
# GPUI with blade's OpenGL ES backend (--cfg gles), so it can use WSL's hardware OpenGL (Mesa D3D12).
base=/root/bridge-desktop-bench
export RUSTUP_HOME=$base/rustup CARGO_HOME=$base/cargo CARGO_TARGET_DIR=$base/target-gles
export PATH="$CARGO_HOME/bin:/usr/local/bin:/usr/bin:/bin" RUSTFLAGS="--cfg gles"
cd "$base/src/gpui-app" && cargo build --release --color never >"$base/build-gpui-gles.log" 2>&1
rc=$?; echo "BUILD gpui-gles exit=$rc"; ((rc)) && grep -E "^error" -A10 "$base/build-gpui-gles.log" | head -40
cp "$base/target-gles/release/bench-gpui" /opt/bridge-desktop-bench/target/release/bench-gpui-gles 2>/dev/null && ls -la /opt/bridge-desktop-bench/target/release/bench-gpui-gles
