#!/usr/bin/env bash
# Electron main-process IPC/2 client (electron/bridge-core/) against the Rust
# sidecar, inside WSL:
#   1. strict TypeScript compile (electron/bridge-core/tsconfig.json);
#   2. transport tests against an independent fake peer (framing, auth,
#      timeouts, cancellation, backpressure, malformed frames);
#   3. supervisor tests against a fake sidecar (queueing, restart, cleanup,
#      fail-closed startup, shutdown);
#   4. the sidecar's own OS-keyed process test (`--test launch_os`) and the
#      Node OS-keyed test with the real sidecar, each inside a private Secret
#      Service (BRIDGE_SECRET_SERVICE_RUNNER).
#   bash rust/scripts/node-ipc.sh
# Every stage prints NODE_IPC_<STAGE>_EXIT=<status>; the script exits non-zero
# if any stage failed.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
WORKSPACE="$(cd "$RUST_ROOT/.." && pwd)"
CLIENT="$WORKSPACE/electron/bridge-core"
TYPESCRIPT="${BRIDGE_TYPESCRIPT:-$WORKSPACE/server/node_modules/typescript/bin/tsc}"
TYPES="${BRIDGE_TYPES_ROOT:-$WORKSPACE/server/node_modules/@types}"
RUNNER="${BRIDGE_SECRET_SERVICE_RUNNER:-$WORKSPACE/.evren-handoff/codex-20261122/continuation/evren-takeover/run-secret-service-frozen-20261202.sh}"
export CARGO_NET_OFFLINE=true

result=0
stage() {
  local label=$1 status=0
  shift
  echo "== $label: $*"
  "$@" || status=$?
  echo "NODE_IPC_${label}_EXIT=$status"
  if ((status != 0)); then result=1; fi
  return "$status"
}

out=$(mktemp -d /tmp/bridge-node-ipc.XXXXXXXX) || exit 1
trap 'rm -rf -- "$out"' EXIT
echo "== toolchain"; "$BRIDGE_NODE" --version; "$BRIDGE_NODE" "$TYPESCRIPT" --version; cargo --version
(cd "$CLIENT" && find . -path ./dist -prune -o -type f -print0 | sort -z | xargs -0 sha256sum)

if stage TSC "$BRIDGE_NODE" "$TYPESCRIPT" -p "$CLIENT/tsconfig.json" --typeRoots "$TYPES" --outDir "$out"; then
  stage TRANSPORT timeout 180 "$BRIDGE_NODE" --test --test-reporter=spec "$out/tests/ipc.node-test.js"
  stage SUPERVISOR timeout 300 "$BRIDGE_NODE" --test --test-reporter=spec "$out/tests/sidecar.node-test.js"
else
  echo "NODE_IPC_TRANSPORT_BLOCKED=tsc"; echo "NODE_IPC_SUPERVISOR_BLOCKED=tsc"
fi

cd "$RUST_ROOT" || exit 1
if stage SIDECAR_BUILD cargo build --locked -p bridge-core-sidecar; then
  binary="$CARGO_TARGET_DIR/debug/bridge-core-sidecar"
  sha256sum "$binary"
  if stage SIDECAR_OS timeout 600 bash "$RUNNER" cargo test --locked -p bridge-core-sidecar --test launch_os -- --nocapture; then
    :
  fi
  if [[ -f $out/tests/sidecar-os.node-test.js ]]; then
    stage NODE_OS timeout 300 env BRIDGE_IPC_RUST_BINARY="$binary" bash "$RUNNER" \
      "$BRIDGE_NODE" --test --test-reporter=spec "$out/tests/sidecar-os.node-test.js"
  else
    echo "NODE_IPC_NODE_OS_BLOCKED=tsc"; result=1
  fi
else
  echo "NODE_IPC_SIDECAR_OS_BLOCKED=build"; echo "NODE_IPC_NODE_OS_BLOCKED=build"
fi
echo "NODE_IPC_RESULT=$result"
exit "$result"
