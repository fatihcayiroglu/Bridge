#!/usr/bin/env bash
# DEVELOPMENT diagnostics (not acceptance evidence): one repetition of the instrumented SFU device
# test (device_voice with BRIDGE_AUDIO_TIMING_TRACE=1) from the LIVE tree, through dev-live.sh
# (which takes and holds heavy-D.lock for its whole lifetime and refuses if any lock exists).
# usage: audio-sfu-repeat-20261203.sh <product-stage> <evidence-log-name>
# Writes evren-takeover/<evidence-log-name> with an AUDIO_SFU_REP_EXIT marker; raw logs on D:.
set -uo pipefail
product=${1:?product stage}
name=${2:?log name}
root=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730
evidence=$root/.evren-handoff/codex-20261122/continuation/evren-takeover
client=$root/prototypes/gpui-client
log=$evidence/$name
[[ $name == audio-sfu-rep-*.log && ! -e $log ]] || { echo "refusing log name $name (exists or wrong pattern)" >&2; exit 2; }
logs=$(mktemp -d /mnt/d/bridge-build/gpui/audio-sfu-rep.XXXXXXXX)
export AUDIO_SFU_LOGS=$logs
export DEV_WRAP=/root/gpui-client-src/prototypes/gpui-client/scripts/audio-sfu-wrap-20261203.sh
{
  printf 'AUDIO_SFU_REP_START=%s raw=%s product=%s\n' "$(date -Is)" "$logs" "$product"
  sha256sum "$client/bridge-voice/src/devices.rs" "$client/bridge-voice/src/audio.rs" \
    "$client/bridge-voice/tests/device_voice.rs" "$client/scripts/audio-fixture.sh" \
    "$client/Cargo.toml" "$client/bridge-voice/Cargo.toml" "$client/Cargo.lock"
  printf 'AUDIO_SFU_LOAD %s\n' "$(cat /proc/loadavg)"
  status=0
  bash "$client/scripts/dev-live.sh" "$product" -p bridge-voice --test device_voice || status=$?
  fixture=$(grep -ao 'AUDIO_FIXTURE_PULSE_LOG=[^ ]*' "$log" 2>/dev/null | tail -1 | cut -d= -f2 || true)
  if [[ -n $fixture && -f $fixture ]]; then cp -- "$fixture" "$logs/pipewire-pulse.log"; fi
  printf 'AUDIO_SFU_RAW=%s\n' "$logs"
  printf 'AUDIO_SFU_REP_EXIT=%s\n' "$status"
} > "$log" 2>&1
grep -a '^AUDIO_SFU_REP_EXIT=' "$log"
