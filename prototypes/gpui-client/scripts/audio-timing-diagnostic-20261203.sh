#!/usr/bin/env bash
# Audio timing diagnostic for the intermittent slow-playback defect (2026-12-03, Candidates B/C):
# runs bridge-voice/tests/playback_timing.rs inside the isolated PipeWire fixture
# (scripts/audio-fixture.sh) WITHOUT any server or SFU, while snapshotting pw-dump (node
# state/rate/quantum) every 2 s. Usage: audio-timing-diagnostic-20261203.sh <output-log>
set -euo pipefail
log=${1:?output log required}
here=$(cd "$(dirname "$0")" && pwd)
client=$(cd "$here/.." && pwd)

inner() {
  dumper=
  if command -v pw-dump >/dev/null 2>&1; then
    (
      while :; do
        printf 'PW_DUMP_AT=%s\n' "$(date +%s.%N)"
        pw-dump 2>/dev/null || true
        sleep 2
      done
    ) >> "$log.pw-dump" 2>&1 &
    dumper=$!
  fi
  export CARGO_TARGET_DIR=/mnt/d/bridge-build/gpui/target-client
  export CARGO_NET_OFFLINE=true
  cd "$client"
  status=0
  cargo test --locked --offline -p bridge-voice --test playback_timing -- --nocapture --test-threads 1 || status=$?
  if [[ -n $dumper ]]; then kill "$dumper" 2>/dev/null || true; wait "$dumper" 2>/dev/null || true; fi
  printf 'PLAYBACK_TIMING_DIAGNOSTIC_EXIT=%s\n' "$status"
  exit "$status"
}

# The fixture sets PULSE_SERVER/XDG_RUNTIME_DIR and tears the private PipeWire down afterwards;
# its directory (with pipewire.log/wireplumber.log) survives for post-mortem.
export log client
bash "$here/audio-fixture.sh" bash -c "$(declare -f inner); inner"
