#!/usr/bin/env bash
# DEVELOPMENT reproducer (not acceptance evidence): server-free fixture test
# `playback_survives_injected_60ms_callback_stalls` (bridge-voice/tests/playback_timing.rs) from the
# LIVE tree, under heavy-D.lock for the whole process lifetime; refuses if any lock exists.
# usage: audio-stall-repro-20261203.sh <evidence-log-name>   (audio-stall-repro-20261203-*.log)
set -uo pipefail
name=${1:?log name}
root=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730
evidence=$root/.evren-handoff/codex-20261122/continuation/evren-takeover
client=$root/prototypes/gpui-client
lockdir=$root/.evren-handoff/codex-20261122/continuation/LOCKS
log=$evidence/$name
[[ $name == audio-stall-repro-20261203-*.log && ! -e $log ]] || { echo "refusing log name $name" >&2; exit 2; }
for l in "$lockdir"/*.lock; do [[ ! -e $l ]] || { echo "Existing lock: $l" >&2; exit 1; }; done
lock=$lockdir/heavy-D.lock
owner="D audio-stall-repro pid=$$ started=$(date -Is) log=$name expected-end=+10min"
(set -o noclobber; printf '%s\n' "$owner" > "$lock") || exit 1
trap 'rc=$?; if [[ -f $lock && $(cat "$lock") == "$owner" ]]; then rm -- "$lock"; fi' EXIT
{
  printf 'AUDIO_STALL_REPRO_START=%s\n' "$(date -Is)"
  sha256sum "$client/bridge-voice/src/devices.rs" "$client/bridge-voice/tests/playback_timing.rs" "$client/bridge-voice/tests/device_voice.rs" \
    "$client/bridge-voice/Cargo.toml" "$client/Cargo.toml" "$client/Cargo.lock" "$client/scripts/audio-fixture.sh"
  printf 'AUDIO_STALL_LOAD %s\n' "$(cat /proc/loadavg)"
  export CARGO_NET_OFFLINE=true
  status=0
  bash "$client/scripts/cargo.sh" test --locked --offline -p bridge-voice --test playback_timing --test device_voice --no-run || status=$?
  printf 'AUDIO_STALL_BUILD_EXIT=%s\n' "$status"
  if ((status == 0)); then
    export RUSTUP_HOME=/root/bridge-desktop-bench/rustup CARGO_HOME=/root/bridge-desktop-bench/cargo
    export CARGO_TARGET_DIR=/mnt/d/bridge-build/gpui/target-client PATH="/root/bridge-desktop-bench/cargo/bin:$PATH"
    cd /root/gpui-client-src/prototypes/gpui-client
    lib=0
    timeout --kill-after=10 400 cargo test --locked --offline -p bridge-voice --lib -- --test-threads=1 || lib=$?
    printf 'AUDIO_STALL_LIB_TESTS_EXIT=%s\n' "$lib"
    # AUDIO_STALL_DIAG=1: pipewire-pulse debug log and callback/probe traces (diagnostics only).
    if [[ ${AUDIO_STALL_DIAG:-} == 1 ]]; then export BRIDGE_AUDIO_FIXTURE_PULSE_DEBUG=1 BRIDGE_AUDIO_TIMING_TRACE=1; fi
    # AUDIO_STALL_NEGATIVE_CONTROL=1: run the ignored 250 ms negative control instead (expected RED).
    test=playback_survives_injected_60ms_callback_stalls; extra=()
    if [[ ${AUDIO_STALL_NEGATIVE_CONTROL:-} == 1 ]]; then test=negative_control_250ms_stalls_beyond_tolerance_must_fail; extra=(--ignored); fi
    printf 'AUDIO_STALL_TEST=%s\n' "$test"
    timeout --kill-after=10 180 bash scripts/audio-fixture.sh cargo test --locked --offline -p bridge-voice \
      --test playback_timing -- --exact "$test" "${extra[@]}" --nocapture --test-threads=1 || status=$?
  fi
  if ((status == 0 && ${lib:-0} != 0)); then status=$lib; fi
  printf 'AUDIO_STALL_REPRO_EXIT=%s\n' "$status"
} > "$log" 2>&1
grep -a '^AUDIO_STALL_REPRO_EXIT=' "$log"
