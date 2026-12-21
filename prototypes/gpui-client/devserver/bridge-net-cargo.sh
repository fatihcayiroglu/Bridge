#!/usr/bin/env bash
# usage: bridge-net-cargo.sh <cargo args...> — cargo in the rust/ workspace (bridge-net unit and live
# tests), inside WSL. bridge-net is only a path dependency of the GPUI workspace, so its own tests
# (dev-dependencies) must run from rust/. Holds the same flock as scripts/cargo.sh: one GPUI/Rust
# cargo run at a time on this host. Sources are mirrored to ext4; output goes to D:.
set -euo pipefail
export RUSTUP_HOME=/root/bridge-desktop-bench/rustup CARGO_HOME=/root/bridge-desktop-bench/cargo
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-/mnt/d/bridge-build/g2/target-rust}
export PATH="$CARGO_HOME/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
REPO=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730
SRC=/root/g2-rust-src
exec 9>/root/gpui-cargo.lock
if ! flock -n 9; then
  echo "bridge-net-cargo.sh: waiting for the GPUI build lock (holder: $(cat /root/gpui-cargo.holder 2>/dev/null || echo unknown))" >&2
  flock 9
fi
echo "G2 pid=$$ $(date -u +%FT%TZ) rust/ cargo $*" > /root/gpui-cargo.holder
mkdir -p "$SRC" "$CARGO_TARGET_DIR"
rsync -a --delete --exclude target --exclude node_modules "$REPO/rust/" "$SRC/"
cd "$SRC" && exec cargo "$@"
