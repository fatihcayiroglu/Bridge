#!/usr/bin/env bash
# Isolated audio device fixture (workstream D): a private PipeWire + WirePlumber + pipewire-pulse
# with four null sinks (bridge_mic_a/b feed the clients' microphones through their monitors,
# bridge_spk_a/b receive the clients' playback). Private D-Bus session, private XDG runtime and
# config; nothing touches WSLg's or a desktop's audio server. Real audio-server and device-stream
# code paths, VIRTUAL devices: report separately from physical hardware.
# usage: audio-fixture.sh <command...>   (runs the command with PULSE_SERVER set to the fixture)
set -euo pipefail
umask 077
if [[ ${1:-} != --private-bus ]]; then
  fixture=$(mktemp -d /var/tmp/bridge-audio-fixture.XXXXXXXX)
  printf 'AUDIO_FIXTURE=%s\n' "$fixture"
  exec dbus-run-session -- bash "$0" --private-bus "$fixture" "$@"
fi
fixture=${2:?private fixture required}
shift 2
[[ $fixture == /var/tmp/bridge-audio-fixture.* && ${fixture#/var/tmp/} != */* && -d $fixture ]]
export XDG_RUNTIME_DIR="$fixture/runtime" XDG_CONFIG_HOME="$fixture/config" XDG_STATE_HOME="$fixture/state"
export XDG_DATA_HOME="$fixture/data"
unset PULSE_SERVER PIPEWIRE_REMOTE DISPLAY WAYLAND_DISPLAY
mkdir -p "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME/pipewire/pipewire.conf.d" "$XDG_STATE_HOME" "$XDG_DATA_HOME"
chmod 0700 "$XDG_RUNTIME_DIR"

sink() {
  cat <<EOF
  { factory = adapter
    args = {
      factory.name     = support.null-audio-sink
      node.name        = "$1"
      node.description = "Bridge fixture $1"
      media.class      = "Audio/Sink"
      audio.position   = [ MONO ]
      audio.rate       = 48000
      object.linger    = true
    }
  }
EOF
}
{
  echo 'context.objects = ['
  for n in bridge_mic_a bridge_mic_b bridge_spk_a bridge_spk_b; do sink "$n"; done
  echo ']'
} > "$XDG_CONFIG_HOME/pipewire/pipewire.conf.d/bridge-fixture.conf"

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; }
trap cleanup EXIT
pipewire > "$fixture/pipewire.log" 2>&1 & pids+=($!)
for _ in {1..40}; do [[ -S $XDG_RUNTIME_DIR/pipewire-0 ]] && break; sleep 0.25; done
[[ -S $XDG_RUNTIME_DIR/pipewire-0 ]] || { echo "pipewire did not start" >&2; tail -20 "$fixture/pipewire.log" >&2; exit 1; }
wireplumber > "$fixture/wireplumber.log" 2>&1 & pids+=($!)
# Diagnostics only (opt-in, default unchanged): BRIDGE_AUDIO_FIXTURE_PULSE_DEBUG=1 makes
# pipewire-pulse log its per-stream buffer attributes and server-side playback underruns.
if [[ ${BRIDGE_AUDIO_FIXTURE_PULSE_DEBUG:-} == 1 ]]; then
  PIPEWIRE_DEBUG='2,mod.protocol-pulse:4' pipewire-pulse > "$fixture/pipewire-pulse.log" 2>&1 & pids+=($!)
  printf 'AUDIO_FIXTURE_PULSE_LOG=%s\n' "$fixture/pipewire-pulse.log"
else
  pipewire-pulse > "$fixture/pipewire-pulse.log" 2>&1 & pids+=($!)
fi
for _ in {1..40}; do [[ -S $XDG_RUNTIME_DIR/pulse/native ]] && break; sleep 0.25; done
[[ -S $XDG_RUNTIME_DIR/pulse/native ]] || { echo "pipewire-pulse did not start" >&2; tail -20 "$fixture/pipewire-pulse.log" >&2; exit 1; }
sleep 1   # let WirePlumber register the sinks
# A VIRTUAL camera next to them (opt-in): a test picture in the format that most cameras give.
if [[ ${BRIDGE_FIXTURE_CAMERA:-} == 1 ]]; then
  gst-launch-1.0 -q videotestsrc is-live=true pattern=smpte \
    ! video/x-raw,format=YUY2,width=640,height=480,framerate=30/1 \
    ! pipewiresink mode=provide stream-properties="props,media.class=Video/Source,media.role=Camera,node.name=bridge-fake-camera" \
    > "$fixture/camera.log" 2>&1 & pids+=($!)
  for _ in {1..40}; do pw-cli ls Node 2>/dev/null | grep -q bridge-fake-camera && break; sleep 0.25; done
  pw-cli ls Node 2>/dev/null | grep -q bridge-fake-camera || { echo "no camera" >&2; cat "$fixture/camera.log" >&2; exit 1; }
fi
export PULSE_SERVER="unix:$XDG_RUNTIME_DIR/pulse/native" BRIDGE_AUDIO_FIXTURE=1
pw-cli ls Node 2>/dev/null | grep -E 'node.name = "bridge_' | sed 's/^[[:space:]]*/AUDIO_FIXTURE_NODE /' || true
status=0
"$@" || status=$?
printf 'AUDIO_FIXTURE_EXIT=%s\n' "$status"
exit "$status"
