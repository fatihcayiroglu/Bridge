#!/usr/bin/env bash
# Spike 2 evidence in WSLg: GPUI window (AccessKit patch) inspected over AT-SPI with libatspi (pyatspi stack).
source "$(dirname "$0")/env.sh"; source "$(dirname "$0")/gui-env.sh"
out=$SPIKES_WIN/logs/a11y; mkdir -p $out
stage_bin a11y-demo
install -m 755 $SPIKES_WIN/a11y/atspi_dump.py $GUI_BIN/
rm -rf /tmp/a11y-out; mkdir -p /tmp/a11y-out; chmod 777 /tmp/a11y-out
cat > $GUI_BIN/a11y-session.sh <<'EOS'
#!/usr/bin/env bash
# runs inside a private D-Bus session bus (dbus-run-session)
O=/tmp/a11y-out
echo "session bus: $DBUS_SESSION_BUS_ADDRESS" > $O/session.log
/usr/libexec/at-spi-bus-launcher --launch-immediately >> $O/session.log 2>&1 &
sleep 1.5
for p in IsEnabled ScreenReaderEnabled; do
  gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus \
    --method org.freedesktop.DBus.Properties.Set org.a11y.Status $p '<true>' >> $O/session.log 2>&1
done
gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus --method org.a11y.Bus.GetAddress >> $O/session.log 2>&1
GPUI_BACKEND_NOTE=${GUI_BACKEND:-x11}
RUST_LOG=accesskit=debug /tmp/gpui-spikes-bin/a11y-demo --exit-after 30 > $O/a11y-app.log 2>&1 &
app=$!
sleep 4
python3 /tmp/gpui-spikes-bin/atspi_dump.py $O Bridge > $O/atspi-dump.stdout 2>&1
echo "dump exit=$?" >> $O/session.log
kill $app 2>/dev/null; wait $app 2>/dev/null
EOS
chmod 755 $GUI_BIN/a11y-session.sh
for be in ${BACKENDS:-x11}; do
  GUI_BACKEND=$be as_user dbus-run-session -- $GUI_BIN/a11y-session.sh
  mkdir -p $out/$be; cp /tmp/a11y-out/* $out/$be/ 2>/dev/null
done
echo done
