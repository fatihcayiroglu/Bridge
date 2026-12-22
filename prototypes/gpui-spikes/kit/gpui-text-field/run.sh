#!/usr/bin/env bash
# GPUI text field spike (spike 1) — native Linux run. Root, Ubuntu live session. See README.txt.
source "$(dirname "$0")/session-lib.sh"
init_out gpui-text-field
detect_desktop
system_info
BIN="$SPIKE_DIR/text-field-demo"; chmod 755 "$BIN" "$SPIKE_DIR" 2>/dev/null

# 1. Shaping/caret probe with the real platform text system, both GPUI backends.
for mode in wayland x11; do
  log "probe ($mode)"
  as_desk $mode timeout 60 "$BIN" --probe "$WORK/probe-$mode.json" > "$WORK/probe-$mode.log" 2>&1
  log "probe $mode exit=$?"
done

# 2. Real keyboard events end-to-end (X11 backend on Xwayland, driven by xdotool/XTEST).
if command -v xdotool >/dev/null; then
  log "xdotool e2e (x11 backend)"
  as_desk x11 env BRIDGE_TEXT_LOG=1 "$BIN" --dump "$WORK/e2e-x11-state.json" --exit-after 30 > "$WORK/e2e-x11.log" 2>&1 &
  app=$!
  wid=""
  for i in $(seq 80); do wid=$(as_desk x11 xdotool search --name "Bridge composer spike" 2>/dev/null | head -1); [ -n "$wid" ] && break; sleep 0.25; done
  log "window: ${wid:-not found}"
  X() { as_desk x11 xdotool "$@" >> "$WORK/e2e-x11-driver.log" 2>&1; }
  if [ -n "$wid" ]; then
    sleep 2
    X windowactivate --sync "$wid"; X windowfocus --sync "$wid"
    X type --delay 80 "Merhaba dunya"
    X key BackSpace BackSpace BackSpace BackSpace BackSpace
    X type --delay 120 "dünya ışğüöç İŞĞÜÖÇ"
    X key shift+Return
    X type --delay 120 "ikinci satır"
    X key ctrl+a alt+u
    X key Return
    X type --delay 120 "istanbul"
    X key ctrl+a ctrl+c End
    X key ctrl+v
    X key ctrl+z
  fi
  wait $app
  python3 - "$WORK/e2e-x11-state.json" > "$WORK/e2e-x11-verdict.txt" 2>&1 <<'PY'
import json, sys
s = json.load(open(sys.argv[1], encoding="utf-8"))
exp_msg = "MERHABA DÜNYA IŞĞÜÖÇ İŞĞÜÖÇ\nİKİNCİ SATIR"
ok = s.get("messages") == [exp_msg] and s.get("text") == "istanbul"
print("PASS" if ok else "FAIL", json.dumps({"messages": s.get("messages"), "text": s.get("text"), "expected_message": exp_msg}, ensure_ascii=False))
PY
  log "e2e verdict: $(head -c 300 "$WORK/e2e-x11-verdict.txt")"
else
  log "xdotool missing (packages.txt) — e2e skipped"
fi

# 3. Manual IME + Turkish layout session (interactive only).
cp "$SPIKE_DIR/MANUAL-IME.txt" "$OUT/"
if [ "${KIT_INTERACTIVE:-0}" = 1 ]; then
  log "manual IME session: follow MANUAL-IME.txt; the app closes itself after 10 minutes"
  for mode in wayland x11; do
    log "manual session ($mode backend) — close the window to continue"
    as_desk $mode env BRIDGE_TEXT_LOG=1 "$BIN" --dump "$WORK/manual-$mode-state.json" --exit-after 600 > "$WORK/manual-$mode.log" 2>&1
  done
else
  log "manual IME part skipped (set KIT_INTERACTIVE=1); instructions copied to MANUAL-IME.txt"
fi
collect
log "done -> $OUT"
