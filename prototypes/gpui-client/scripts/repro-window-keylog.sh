#!/usr/bin/env bash
# Re-run ONLY the WSLg window step of a finished frozen native run, with a `key-log` verification
# build of bridge-gpui, to see whether Enter reaches GPUI. Same frozen sources, same product stage,
# same cluster + fixture + driver and the same unshare namespaces as run-gpui-live-frozen-20261202.sh.
# usage: repro-window-keylog.sh /var/tmp/bridge-native-frozen.XXXX
set -euo pipefail
native=${1:?frozen native stage}
[[ $native == /var/tmp/bridge-native-frozen.* && -d $native/prototypes/gpui-client ]]
root=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730
evidence=$root/.evren-handoff/codex-20261122/continuation/evren-takeover
lockdir=$evidence/../LOCKS
for l in "$lockdir"/*.lock; do [[ ! -e $l ]] || { echo "Existing lock: $l" >&2; exit 1; }; done
lock=$lockdir/heavy-D.lock
owner="D (gpui-spikes session) repro-window-keylog pid=$$ started=$(date -Is) stage=$native"
(set -o noclobber; printf '%s\n' "$owner" > "$lock")
trap 'if [[ -f $lock && $(cat "$lock") == "$owner" ]]; then rm -- "$lock"; fi' EXIT

export RUSTUP_HOME=/root/bridge-desktop-bench/rustup CARGO_HOME=/root/bridge-desktop-bench/cargo
export CARGO_TARGET_DIR=/mnt/d/bridge-build/gpui/target-keylog CARGO_BUILD_JOBS=4 CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0
export PATH="$CARGO_HOME/bin:$PATH"
(cd "$native/prototypes/gpui-client" && cargo build --locked --offline -p bridge-gpui-client --bin bridge-gpui --features key-log)
binary=$CARGO_TARGET_DIR/debug/bridge-gpui
echo "KEYLOG_BINARY=$binary"

scratch=/root/.cache/bridge-codex-media11.gf7UH6TL
export PATH="$scratch/node-v24.20.0-linux-x64/bin:$scratch/local/usr/bin:$PATH"
export LD_LIBRARY_PATH="$scratch/local/usr/lib/x86_64-linux-gnu"
export MN_MOTO_SERVER="$scratch/moto/bin/moto_server"
export MEDIASOUP_WORKER_BIN="$scratch/3.31.0/mediasoup-worker"
product=$(sed -n 's/^P8_STAGE=//p' "$native/product-stage.log")
[[ $product == /var/tmp/bridge-p8.* && -d $product/candidate ]]
# Fresh evidence root (the fixture refuses an existing window-evidence dir); driver from the frozen stage.
work=$(mktemp -d /var/tmp/gpui-repro-window.XXXXXXXX); chmod 0755 "$work"
# BRIDGE_REPRO_DRIVER=<path> tests a candidate driver against the same frozen stage (validation only).
driver=${BRIDGE_REPRO_DRIVER:-$native/prototypes/gpui-client/scripts/atspi-evidence.py}
echo "DRIVER=$driver $(sha256sum "$driver" | cut -c1-16)"
install -D -m 0644 "$driver" "$work/prototypes/gpui-client/scripts/atspi-evidence.py"
install -d -o postgres -g postgres -m 0755 "$work/pg-home"
export MN_PG_HOME="$work/pg-home" BRIDGE_NATIVE_WORK="$work" BRIDGE_REPRO_BINARY="$binary"
export BRIDGE_NATIVE_GUI_FIXTURE=${BRIDGE_REPRO_FIXTURE:-$native/.evren-handoff/codex-20261122/continuation/evren-takeover/gpui-native-window-fixture-20261202.mjs}
echo "FIXTURE=$BRIDGE_NATIVE_GUI_FIXTURE"
# helper modules the (proposed) fixture imports from the native root
[[ -z ${BRIDGE_REPRO_SEED:-} ]] || install -D -m 0644 "$BRIDGE_REPRO_SEED" "$work/prototypes/gpui-client/scripts/seed-history.mjs"
echo "REPRO_WORK=$work"
cd "$product/candidate"
status=0
timeout 480 unshare --mount --net --pid --fork --mount-proc bash -c 'set -euo pipefail; ip link set lo up; node --input-type=module -' <<'NODE' || status=$?
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Cluster } from './scripts/multinode/lib/cluster.mjs';
const work = process.env.BRIDGE_NATIVE_WORK;
const cluster = new Cluster({ nodes: ['A'], workDir: join(work, 'live') });
try {
  await cluster.up();
  const { runNativeWindow } = await import(pathToFileURL(process.env.BRIDGE_NATIVE_GUI_FIXTURE));
  await runNativeWindow(process.cwd(), cluster.nodeUrl('A'), work, process.env.BRIDGE_REPRO_BINARY);
  console.log('REPRO_WINDOW=PASS');
} catch (e) {
  console.error(e);
  console.log('REPRO_WINDOW=FAIL');
  process.exitCode = 1;
} finally {
  await cluster.down();
}
NODE
echo "== app.log (key-log: key names/actions only, printable keys redacted)"
cat "$work/window-evidence/atspi/app.log" 2>/dev/null | grep -E "^\[key\]|panic|error" | tail -40
python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print('classification', d.get('classification'), d.get('error'), 'keyboard_probe_attempts', d.get('keyboard_probe_attempts'))" "$work/window-evidence/atspi/atspi-evidence.json" 2>/dev/null || true
echo "REPRO_EXIT=$status"
exit $status
