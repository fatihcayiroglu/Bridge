#!/usr/bin/env bash
# DEV_WRAP for dev-live.sh (diagnostics): isolated audio fixture with pipewire-pulse debug log,
# plus E's read-only PipeWire observer (pw-dump / pw-top / settings) around the test command.
# usage (by dev-live): audio-sfu-wrap-20261203.sh cargo test ...   with AUDIO_SFU_LOGS set.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
observer=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/.evren-handoff/codex-20261122/continuation/evren-takeover/run-audio-timing-20261203.sh
logs=${AUDIO_SFU_LOGS:?AUDIO_SFU_LOGS required}
export BRIDGE_AUDIO_FIXTURE_PULSE_DEBUG=1 BRIDGE_AUDIO_TIMING_TRACE=1
exec bash "$here/audio-fixture.sh" bash "$observer" --sample "$logs" "$@"
