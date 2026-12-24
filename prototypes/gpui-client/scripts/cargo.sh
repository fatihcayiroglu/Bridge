#!/usr/bin/env bash
# usage: cargo.sh <cargo args...> — run cargo for prototypes/gpui-client inside WSL.
# Sources are mirrored to ext4 (fast reads) with the repo layout the path deps need;
# build output goes to D: (C: is tight): /mnt/d/bridge-build/gpui/target-client.
# The body is one function, called on the last line: bash parses the whole file before running any of it, so
# replacing this file while callers wait on the lock cannot make them execute fragments (incident 2026-12-11).
# Publish edits by writing cargo.sh.new and renaming it over cargo.sh (mv), never by rewriting in place.
main() {
  set -euo pipefail
  export RUSTUP_HOME=/root/bridge-desktop-bench/rustup CARGO_HOME=/root/bridge-desktop-bench/cargo
  export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-/mnt/d/bridge-build/gpui/target-client}
  export PATH="$CARGO_HOME/bin:/root/gpui-spikes/node/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  # The checkout this script lives in (prototypes/gpui-client/scripts/ -> repo root); BRIDGE_REPO overrides.
  REPO=${BRIDGE_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}
  SRC=/root/gpui-client-src
  # One GPUI cargo run at a time across all sessions (2026-12-10, parallel GPUI workstreams): the shared mirror
  # below is rewritten with rsync --delete, and each build needs several GB of RAM on this host. flock queues
  # concurrent callers; fd 9 stays open through `exec cargo`, so the lock is held until cargo exits.
  # GPUI_LOCK_HELD=1: the caller already holds /root/gpui-cargo.lock (a manifest edit plus lock update that must be
  # atomic with respect to other builds); re-locking on a new descriptor would deadlock against it. Refused if the
  # lock is actually free, so it cannot be used to skip serialisation.
  if [ "${GPUI_LOCK_HELD:-0}" = 1 ]; then
    if flock -n /root/gpui-cargo.lock true; then echo "cargo.sh: GPUI_LOCK_HELD=1 but the lock is free; refusing" >&2; exit 2; fi
  else
    exec 9>/root/gpui-cargo.lock
    if ! flock -n 9; then
      echo "cargo.sh: waiting for the GPUI build lock (holder: $(cat /root/gpui-cargo.holder 2>/dev/null || echo unknown))" >&2
      flock 9
    fi
    echo "${GPUI_WS:-unnamed} pid=$$ $(date -u +%FT%TZ) cargo $*" > /root/gpui-cargo.holder
  fi
  mkdir -p $SRC/prototypes $SRC/rust "$CARGO_TARGET_DIR"
  X="--exclude target --exclude logs --exclude node_modules --exclude devserver/setup.log"
  rsync -a --delete $X "$REPO/prototypes/gpui-client/" "$SRC/prototypes/gpui-client/"
  rsync -a --delete $X --exclude kit --exclude media-join/harness/node_modules "$REPO/prototypes/gpui-spikes/" "$SRC/prototypes/gpui-spikes/"
  rsync -a --delete $X "$REPO/prototypes/gpui-arcade/" "$SRC/prototypes/gpui-arcade/"
  for crate in bridge-controller-pass bridge-core bridge-e2ee bridge-game-core bridge-game-input bridge-net win-cred-local; do  # every rust/ path crate the client depends on
    rsync -a --delete --exclude target "$REPO/rust/$crate/" "$SRC/rust/$crate/"
  done
  cp "$REPO/rust/Cargo.toml" "$SRC/rust/Cargo.toml"
  cd "$SRC/prototypes/gpui-client" && exec cargo "$@"
}
main "$@"
