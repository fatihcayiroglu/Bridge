#!/usr/bin/env bash
# Isolated VIDEO capture fixture (workstream G3): a private PipeWire + WirePlumber on a private
# D-Bus session and XDG runtime, with a GStreamer videotestsrc (SMPTE bars, 1280x720 BGRx 30 fps)
# published as a PipeWire `Video/Source` node — what a camera or a portal screencast stream looks
# like to a PipeWire consumer. Real PipeWire and real stream negotiation; VIRTUAL source (no
# camera, no compositor): report separately from physical hardware and from the portal flow.
# usage: video-fixture.sh <command...>   (runs the command with BRIDGE_VIDEO_NODE=<node id>)
set -euo pipefail
umask 077
if [[ ${1:-} != --private-bus ]]; then
  fixture=$(mktemp -d /var/tmp/bridge-video-fixture.XXXXXXXX)
  printf 'VIDEO_FIXTURE=%s\n' "$fixture"
  exec dbus-run-session -- bash "$0" --private-bus "$fixture" "$@"
fi
fixture=${2:?private fixture required}
shift 2
[[ $fixture == /var/tmp/bridge-video-fixture.* && ${fixture#/var/tmp/} != */* && -d $fixture ]]
export XDG_RUNTIME_DIR="$fixture/runtime" XDG_CONFIG_HOME="$fixture/config" XDG_STATE_HOME="$fixture/state"
export XDG_DATA_HOME="$fixture/data"
unset PULSE_SERVER PIPEWIRE_REMOTE DISPLAY WAYLAND_DISPLAY
mkdir -p "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_DATA_HOME"
chmod 0700 "$XDG_RUNTIME_DIR"

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; }
trap cleanup EXIT
pipewire > "$fixture/pipewire.log" 2>&1 & pids+=($!)
for _ in {1..40}; do [[ -S $XDG_RUNTIME_DIR/pipewire-0 ]] && break; sleep 0.25; done
[[ -S $XDG_RUNTIME_DIR/pipewire-0 ]] || { echo "pipewire did not start" >&2; tail -20 "$fixture/pipewire.log" >&2; exit 1; }
wireplumber > "$fixture/wireplumber.log" 2>&1 & pids+=($!)
sleep 1
gst-launch-1.0 -q videotestsrc is-live=true pattern=smpte \
  ! video/x-raw,format=BGRx,width=1280,height=720,framerate=30/1 \
  ! pipewiresink mode=provide stream-properties="props,media.class=Video/Source,node.name=bridge-fake-screen" \
  > "$fixture/gst.log" 2>&1 & pids+=($!)
node=
for _ in {1..40}; do
  node=$(pw-dump 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); print(next((o['id'] for o in d if o.get('info',{}).get('props',{}).get('node.name')=='bridge-fake-screen'), ''))" || true)
  [[ -n $node ]] && break; sleep 0.25
done
[[ -n $node ]] || { echo "fake screen node did not appear" >&2; cat "$fixture/gst.log" >&2; exit 1; }
printf 'VIDEO_FIXTURE_NODE=%s (VIRTUAL: gst videotestsrc smpte 1280x720 BGRx 30fps)\n' "$node"
BRIDGE_VIDEO_NODE=$node "$@"
