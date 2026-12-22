#!/usr/bin/env bash
# PROPOSED for evren-takeover/ (owner E). Called as
#   run-native-frozen-20261202.sh <stem> --script run-voice-devices-drafts-frozen-20261202.sh
# from a verified native extraction. Two isolated-fixture gates beyond run-voice-frozen-20261202.sh:
#   1. durable encrypted drafts through the REAL os_key_provider() binding inside the isolated
#      Secret Service fixture (C's run-secret-service-frozen-20261202.sh): restart in new processes,
#      cross-account decryption refused, no plaintext in database files or process output;
#   2. two native clients through REAL audio device streams (cpal, PulseAudio protocol) inside the
#      isolated PipeWire fixture (scripts/audio-fixture.sh, virtual null-sink devices) against the
#      real isolated Bridge server: tones through mic capture → SFU → speaker playback, mute,
#      deafen, push-to-talk, levels, enumeration/selection, callback timing.
# Both fixtures are isolated; neither is evidence about a physical desktop keystore or hardware.
set -euo pipefail
stem=${1:?checkpoint stem required}
native=${2:?verified native extraction required}
evidence=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$evidence/../../../.." && pwd)
scratch=/root/.cache/bridge-codex-media11.gf7UH6TL
export PATH="$scratch/node-v24.20.0-linux-x64/bin:$scratch/local/usr/bin:$scratch/moto/bin:$PATH"
export LD_LIBRARY_PATH="$scratch/local/usr/lib/x86_64-linux-gnu"
export MN_MOTO_SERVER="$scratch/moto/bin/moto_server"
export MEDIASOUP_WORKER_BIN="$scratch/3.31.0/mediasoup-worker"
export BRIDGE_SOURCE_CHECKPOINT="$root/../checkpoints/$stem.tar"
export BRIDGE_STAGE_USE_RETENTION=0
printf '%s  %s\n' a1010026e5ea8a46d00a08fa4c853a6b222c177a1adbd14d14a65604a5474a82 "$MEDIASOUP_WORKER_BIN" | sha256sum -c -
cd "$native/prototypes/gpui-client"

cargo test --locked --offline -p bridge-gpui-client --test durable_drafts --no-run
cargo test --locked --offline -p bridge-voice --test device_voice --no-run
drafts_status=0
timeout 300 bash "$evidence/run-secret-service-frozen-20261202.sh" \
  cargo test --locked --offline -p bridge-gpui-client --test durable_drafts \
  -- --exact drafts_survive_restart_and_stay_account_private --nocapture || drafts_status=$?
printf 'GPUI_DURABLE_DRAFTS_EXIT=%s\n' "$drafts_status"

prep="$native/voice-devices-product-stage.log"
bash "$evidence/prepare-p8-frozen.sh" "$stem.sha256" /var/tmp/bridge-android build | tee "$prep"
stage=$(sed -n 's/^P8_STAGE=//p' "$prep")
[[ $stage == /var/tmp/bridge-p8.* ]]
chmod 0755 "$native"
install -d -o postgres -g postgres -m 0755 "$native/pg-voice-devices"
export MN_PG_HOME="$native/pg-voice-devices" BRIDGE_NATIVE_WORK="$native"
cd "$stage/candidate"
devices_status=0
timeout 420 unshare --mount --net --pid --fork --mount-proc bash -c '
  set -euo pipefail
  ip link set lo up
  node --input-type=module -
' <<'NODE' || devices_status=$?
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Cluster } from './scripts/multinode/lib/cluster.mjs';
const work = process.env.BRIDGE_NATIVE_WORK;
// `env` (not `extraEnv`): Cluster reads opts.env. Without it mediasoup advertises 0.0.0.0.
const cluster = new Cluster({ nodes: ['A'], workDir: join(work, 'live-native-voice-devices'),
  env: { MEDIASOUP_LISTEN_IP: '127.0.0.1' } });
try {
  await cluster.up();
  console.log('GPUI_VOICE_DEVICES_VERSIONS=' + JSON.stringify(cluster.versions));
  await new Promise((resolve, reject) => {
    const p = spawn('bash', [join(work, 'prototypes/gpui-client/scripts/audio-fixture.sh'), 'cargo', 'test',
      '--locked', '--offline', '-p', 'bridge-voice', '--test', 'device_voice', '--', '--nocapture', '--test-threads=1'],
      { cwd: join(work, 'prototypes/gpui-client'), stdio: 'inherit', env: { ...process.env, BRIDGE_DEV_URL: cluster.nodeUrl('A') } });
    p.once('error', reject);
    p.once('exit', (s, sig) => (s === 0 ? resolve() : reject(new Error(`device voice test exited ${s ?? sig}`))));
  });
} finally {
  await cluster.down();
  console.log('GPUI_VOICE_DEVICES_TEARDOWN_EXIT=0');
}
NODE
printf 'GPUI_VOICE_DEVICES_EXIT=%s\n' "$devices_status"
((drafts_status == 0 && devices_status == 0))
