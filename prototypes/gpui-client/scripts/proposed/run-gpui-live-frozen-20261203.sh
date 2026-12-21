#!/usr/bin/env bash
set -euo pipefail
# Always report this script's own status, so a caller that pipes the output (| tee) cannot mask a failure.
trap 'printf "%s=%s\n" GPUI_LIVE_SCRIPT_EXIT "$?"' EXIT
stem=${1:?checkpoint stem required}
native=${2:?native extraction required}
mode=${3:-complete}
[[ $mode == rest || $mode == complete ]]
evidence=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$evidence/../../../.." && pwd)
scratch=/root/.cache/bridge-codex-media11.gf7UH6TL
export PATH="$scratch/node-v24.20.0-linux-x64/bin:$scratch/local/usr/bin:$PATH"
export LD_LIBRARY_PATH="$scratch/local/usr/lib/x86_64-linux-gnu"
export MN_MOTO_SERVER="$scratch/moto/bin/moto_server"
export MEDIASOUP_WORKER_BIN="$scratch/3.31.0/mediasoup-worker"
export BRIDGE_SOURCE_CHECKPOINT="$root/../checkpoints/$stem.tar"
export BRIDGE_STAGE_USE_RETENTION=0

# bridge-api moved to rust/bridge-net (owner C, 2026-12-03). It is tested from the rust/ workspace,
# whose Cargo.lock resolves its dev-dependencies (hermetic Socket.IO stub). live_server is
# `test = false`, so it runs only when named: here and in the cluster step below.
(cd "$native/rust" && cargo test --locked --offline -p bridge-net --lib --tests)
(cd "$native/rust" && cargo test --locked --offline -p bridge-net --test live_server --no-run)
app_test_status=0
app_build_status=0
if [[ $mode == complete ]]; then
  cargo test --locked --offline -p bridge-gpui-client || app_test_status=$?
  cargo build --locked --offline -p bridge-gpui-client --bin bridge-gpui || app_build_status=$?
  printf 'GPUI_APP_TEST_EXIT=%s\nGPUI_APP_BUILD_EXIT=%s\n' "$app_test_status" "$app_build_status"
fi

prep="$native/product-stage.log"
bash "$evidence/prepare-p8-frozen.sh" "$stem.sha256" /var/tmp/bridge-android build | tee "$prep"
product=$(sed -n 's/^P8_STAGE=//p' "$prep")
[[ $product == /var/tmp/bridge-p8.* ]]
cd "$product/candidate"
chmod 0755 "$native"
install -d -o postgres -g postgres -m 0755 "$native/pg-home"
export MN_PG_HOME="$native/pg-home"
export BRIDGE_NATIVE_WORK="$native"
if [[ $mode == complete && $app_build_status == 0 ]]; then
  fixture=".evren-handoff/codex-20261122/continuation/evren-takeover/gpui-native-window-fixture-20261202.mjs"
  tar -C "$native" -xf "$BRIDGE_SOURCE_CHECKPOINT" "$fixture"
  (cd "$native"; grep -F "$fixture" "$evidence/$stem-verification.sha256" | sha256sum -c -)
  export BRIDGE_NATIVE_GUI_FIXTURE="$native/$fixture"
fi
live_status=0
timeout 480 unshare --mount --net --pid --fork --mount-proc bash -c '
  set -euo pipefail
  ip link set lo up
  node --input-type=module -
' <<'NODE' || live_status=$?
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Cluster } from './scripts/multinode/lib/cluster.mjs';

const work = process.env.BRIDGE_NATIVE_WORK;
const cluster = new Cluster({ nodes: ['A'], workDir: join(work, 'live') });
function run(command, args, opts) {
  return new Promise((resolve, reject) => {
    const process = spawn(command, args, { ...opts, stdio: 'inherit' });
    process.once('error', reject);
    process.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited ${code ?? signal}`));
    });
  });
}
// Like run(), but also requires an exact libtest summary: exit 0 alone does not prove the suite
// ran (a filter or a `test = false`/#[ignore] change can pass with nothing executed).
function runExpecting(command, args, opts, summary) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...opts, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; process.stdout.write(chunk); });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code !== 0) reject(new Error(`${command} exited ${code ?? signal}`));
      else if (!summary.test(out)) reject(new Error(`expected test summary ${summary} not found`));
      else resolve();
    });
  });
}
try {
  await cluster.up();
  console.log('GPUI_LIVE_VERSIONS=' + JSON.stringify(cluster.versions));
  try {
    await runExpecting('cargo', ['test', '--locked', '--offline', '-p', 'bridge-net', '--test', 'live_server',
      '--', '--nocapture', '--test-threads=1'], {
      cwd: join(work, 'rust'),
      env: { ...process.env, BRIDGE_DEV_URL: cluster.nodeUrl('A') },
    }, /test result: ok\. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out/);
    console.log('GPUI_REST_SOCKET_EXIT=0');
  } catch (error) {
    console.error(error);
    console.log('GPUI_REST_SOCKET_EXIT=1');
    process.exitCode = 1;
  }
  if (process.env.BRIDGE_NATIVE_GUI_FIXTURE) {
    const { runNativeWindow } = await import(pathToFileURL(process.env.BRIDGE_NATIVE_GUI_FIXTURE));
    await runNativeWindow(process.cwd(), cluster.nodeUrl('A'), work,
      join(process.env.CARGO_TARGET_DIR, 'debug/bridge-gpui'));
  }
} finally {
  await cluster.down();
  console.log('GPUI_LIVE_TEARDOWN_EXIT=0');
}
NODE
((app_test_status == 0 && app_build_status == 0 && live_status == 0))
