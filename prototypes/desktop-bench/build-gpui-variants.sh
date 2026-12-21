#!/usr/bin/env bash
here=$(cd "$(dirname "$0")" && pwd)
base=/root/bridge-desktop-bench
bash "$here/vendor-gpui.sh"
rsync -a --delete --exclude target --exclude dist "$here/" "$base/src/"
export RUSTUP_HOME=$base/rustup CARGO_HOME=$base/cargo PATH="$base/cargo/bin:/usr/local/bin:/usr/bin:/bin"
cd "$base/src/gpui-app"
CARGO_TARGET_DIR=$base/target cargo build --release --color never >"$base/build-gpui-vk.log" 2>&1; echo "vulkan exit=$?"
CARGO_TARGET_DIR=$base/target-gles RUSTFLAGS="--cfg gles" cargo build --release --color never >"$base/build-gpui-gles.log" 2>&1; echo "gles exit=$?"
grep -h -E "^error" -A8 "$base"/build-gpui-*.log | head -30
cp "$base/target/release/bench-gpui" /opt/bridge-desktop-bench/target/release/bench-gpui
cp "$base/target-gles/release/bench-gpui" /opt/bridge-desktop-bench/target/release/bench-gpui-gles
