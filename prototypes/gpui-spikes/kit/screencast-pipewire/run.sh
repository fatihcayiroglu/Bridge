#!/usr/bin/env bash
# Screen share + system audio capture spike (spike 4) — native Linux run. Root, Ubuntu live session.
source "$(dirname "$0")/session-lib.sh"
init_out screencast-pipewire
detect_desktop
system_info
BIN="$SPIKE_DIR/screencast-probe"; chmod 755 "$BIN" "$SPIKE_DIR" 2>/dev/null
{ as_desk wayland pw-cli info 0; as_desk wayland wpctl status; } > "$WORK/pipewire-info.txt" 2>&1

# Quiet 440 Hz test tone (about -30 dBFS) for the default sink, so the system-audio monitor has signal.
python3 - "$WORK/tone440.wav" <<'PY'
import math, struct, sys, wave
w = wave.open(sys.argv[1], "wb"); w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000)
w.writeframes(b"".join(struct.pack("<hh", v, v) for v in (int(1000 * math.sin(2 * math.pi * 440 * i / 48000)) for i in range(48000 * 14))))
w.close()
PY
chmod 644 "$WORK/tone440.wav"
play_tone() { [ "${KIT_AUDIO_TONE:-1}" = 1 ] && { as_desk wayland pw-play "$WORK/tone440.wav" > /dev/null 2>&1 & }; }

# 1. Lab mode (non-interactive): synthetic 1080p60 screen node from GStreamer + system audio monitor.
if as_desk wayland gst-inspect-1.0 pipewiresink > /dev/null 2>&1; then
  log "lab mode: videotestsrc -> pipewiresink node, + system audio monitor"
  play_tone
  as_desk wayland gst-launch-1.0 -q videotestsrc is-live=true pattern=ball \
    ! video/x-raw,format=BGRx,width=1920,height=1080,framerate=60/1 \
    ! pipewiresink mode=provide stream-properties="props,media.class=Video/Source,node.name=bridge-fake-screen" \
    > "$WORK/gst.log" 2>&1 &
  sleep 3
  vid=$(as_desk wayland pw-dump 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); print(next(o['id'] for o in d if o.get('info',{}).get('props',{}).get('node.name')=='bridge-fake-screen'))" 2>/dev/null)
  log "fake screen node: ${vid:-not found}"
  [ -n "$vid" ] && as_desk wayland "$BIN" --video "node:$vid" --audio monitor --seconds 8 --out "$WORK/lab" > "$WORK/lab.stdout" 2> "$WORK/lab.stderr"
  log "lab exit=$?"
  pkill -u "$DESK_UID" -f "bridge-fake-screen" 2>/dev/null
  pkill -u "$DESK_UID" -f "tone440.wav" 2>/dev/null
else
  log "gst pipewiresink missing (gstreamer1.0-pipewire) — lab mode skipped"
fi

# 2. Real screen share through xdg-desktop-portal (needs a click on "Share" in the desktop dialog).
if [ "${KIT_INTERACTIVE:-0}" = 1 ]; then
  for cursor in embedded metadata; do
    log "portal mode (cursor=$cursor): choose the screen in the dialog and press Share; move windows / play a video during the 15 s capture"
    play_tone
    as_desk wayland timeout 180 "$BIN" --video portal --audio monitor --cursor "$cursor" --seconds 15 \
      --out "$WORK/portal-$cursor" > "$WORK/portal-$cursor.stdout" 2> "$WORK/portal-$cursor.stderr"
    log "portal $cursor exit=$?"
    pkill -u "$DESK_UID" -f "tone440.wav" 2>/dev/null
  done
else
  log "portal mode skipped (set KIT_INTERACTIVE=1: needs a click in the share dialog)"
fi
rm -f "$WORK/tone440.wav"
collect
log "done -> $OUT"
