#!/usr/bin/env bash
# DEVELOPMENT loop (not acceptance evidence): run live tests from the live gpui-client tree (via the
# cargo.sh mirror) against a real single-node Bridge cluster started from an already-built frozen
# product stage (server, PostgreSQL, Redis, moto, mediasoup worker), inside the same unshare
# namespaces as run-gpui-live-frozen-20261202.sh. Acceptance evidence still comes from a freeze.
# usage: dev-live.sh <product-stage /var/tmp/bridge-p8.X> <cargo test args...>
set -euo pipefail
product=${1:?product stage}; shift
[[ $product == /var/tmp/bridge-p8.* && -d $product/candidate ]]
# The script appends "-- --nocapture --test-threads=1" itself; a second "--" would turn those
# flags into a test-name filter and pass with zero tests run (false green, seen 2026-12-03).
for a in "$@"; do [[ $a != -- ]] || { echo "dev-live: do not pass --; harness flags are appended" >&2; exit 2; }; done
root=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730
lockdir=$root/.evren-handoff/codex-20261122/continuation/LOCKS
for l in "$lockdir"/*.lock; do [[ ! -e $l ]] || { echo "Existing lock: $l" >&2; exit 1; }; done
lock=$lockdir/heavy-D.lock
owner="D (gpui-spikes session) dev-live pid=$$ started=$(date -Is) args=$*"
(set -o noclobber; printf '%s\n' "$owner" > "$lock")
trap 'rc=$?; if [[ -f $lock && $(cat "$lock") == "$owner" ]]; then rm -- "$lock"; fi; echo DEV_LIVE_EXIT=$rc' EXIT

# Build test binaries first (outside the namespace, offline).
bash "$root/prototypes/gpui-client/scripts/cargo.sh" test --locked --offline --no-run "$@"

scratch=/root/.cache/bridge-codex-media11.gf7UH6TL
export PATH="$scratch/node-v24.20.0-linux-x64/bin:$scratch/local/usr/bin:/root/bridge-desktop-bench/cargo/bin:$PATH"
export LD_LIBRARY_PATH="$scratch/local/usr/lib/x86_64-linux-gnu"
export MN_MOTO_SERVER="$scratch/moto/bin/moto_server"
export MEDIASOUP_WORKER_BIN="$scratch/3.31.0/mediasoup-worker"
export RUSTUP_HOME=/root/bridge-desktop-bench/rustup CARGO_HOME=/root/bridge-desktop-bench/cargo
export CARGO_TARGET_DIR=/mnt/d/bridge-build/gpui/target-client
work=$(mktemp -d /var/tmp/gpui-dev-live.XXXXXXXX); chmod 0755 "$work"
install -d -o postgres -g postgres -m 0755 "$work/pg-home"
export MN_PG_HOME="$work/pg-home" DEV_WORK="$work" DEV_ARGS="$*" DEV_SRC=/root/gpui-client-src/prototypes/gpui-client
echo "DEV_WORK=$work"
cd "$product/candidate"
timeout 600 unshare --mount --net --pid --fork --mount-proc bash -c 'set -euo pipefail; ip link set lo up; node --input-type=module -' <<'NODE'
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Cluster } from './scripts/multinode/lib/cluster.mjs';
const cluster = new Cluster({ nodes: ['A'], workDir: join(process.env.DEV_WORK, 'live') });
// mediasoup inside a loopback-only namespace: listen/announce on 127.0.0.1 (server config env).
// DEV_OMIT_LISTEN_IP=1 reproduces the frozen voice runner of 20261202k, whose constructor
// option `extraEnv` is not read by Cluster (it reads `env`), so the server kept 0.0.0.0.
if (process.env.DEV_OMIT_LISTEN_IP !== '1') cluster.extraEnv.MEDIASOUP_LISTEN_IP = '127.0.0.1';
console.log('DEV_MEDIASOUP_LISTEN_IP=' + (cluster.extraEnv.MEDIASOUP_LISTEN_IP ?? '<unset>'));
try {
  await cluster.up();
  console.log('DEV_VERSIONS=' + JSON.stringify(cluster.versions));
  await new Promise((resolve, reject) => {
    const args = ['test', '--locked', '--offline', ...process.env.DEV_ARGS.split(' ').filter(Boolean), '--', '--nocapture', '--test-threads=1'];
    // DEV_WRAP: a fixture wrapper that runs the test command (e.g. scripts/audio-fixture.sh).
    const wrap = process.env.DEV_WRAP;
    const p = spawn(wrap ? 'bash' : 'cargo', wrap ? [wrap, 'cargo', ...args] : args, { cwd: process.env.DEV_SRC, stdio: 'inherit', env: { ...process.env, BRIDGE_DEV_URL: cluster.nodeUrl('A') } });
    p.once('exit', (c) => (c === 0 ? resolve() : reject(new Error(`cargo test exited ${c}`))));
  });
  console.log('DEV_TESTS_EXIT=0');
} catch (e) {
  console.error(e);
  console.log('DEV_TESTS_EXIT=1');
  process.exitCode = 1;
} finally {
  await cluster.down();
}
NODE
