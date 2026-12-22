#!/usr/bin/env bash
# GPUI + AccessKit (AT-SPI) spike (spike 2) — native Linux run. Root, Ubuntu live session. See README.txt.
source "$(dirname "$0")/session-lib.sh"
init_out gpui-a11y
detect_desktop
system_info
BIN="$SPIKE_DIR/a11y-demo"; chmod 755 "$BIN" "$SPIKE_DIR" 2>/dev/null

# AT-SPI must be enabled for AccessKit to activate (Orca does this too).
as_desk wayland gsettings set org.gnome.desktop.interface toolkit-accessibility true >> "$OUT/run.log" 2>&1
as_desk wayland gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus \
  --method org.freedesktop.DBus.Properties.Set org.a11y.Status IsEnabled '<true>' >> "$OUT/run.log" 2>&1

for mode in wayland x11; do
  log "a11y-demo + AT-SPI dump ($mode backend)"
  mkdir -p "$WORK/$mode"; chmod 777 "$WORK/$mode"
  as_desk $mode "$BIN" --exit-after 40 > "$WORK/$mode/a11y-app.log" 2>&1 &
  app=$!
  sleep 5
  as_desk $mode python3 "$SPIKE_DIR/atspi_dump.py" "$WORK/$mode" Bridge > "$WORK/$mode/atspi-dump.stdout" 2>&1
  log "dump $mode: $(tail -1 "$WORK/$mode/atspi-dump.stdout" | head -c 300)"
  kill $app 2>/dev/null; wait $app 2>/dev/null
done

cp "$SPIKE_DIR/ORCA-SCRIPT.txt" "$OUT/"
if [ "${KIT_INTERACTIVE:-0}" = 1 ]; then
  log "Orca session: starting Orca and the demo (Wayland backend) for 5 minutes; follow ORCA-SCRIPT.txt"
  as_desk wayland orca --replace > "$WORK/orca.log" 2>&1 &
  orca=$!
  sleep 4
  as_desk wayland "$BIN" --exit-after 300 > "$WORK/orca-session-app.log" 2>&1
  kill $orca 2>/dev/null
else
  log "Orca part skipped (set KIT_INTERACTIVE=1); script copied to ORCA-SCRIPT.txt"
fi
collect
log "done -> $OUT"
