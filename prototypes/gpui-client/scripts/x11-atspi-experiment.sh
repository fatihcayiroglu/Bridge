#!/usr/bin/env bash
# Does Enter still reach GPUI after an AT client did grabFocus + setTextContents on the composer
# (what atspi-evidence.py does before pressing Enter)? Variants, each in a private D-Bus + AT-SPI
# session like the driver's:  plain  = no AT-SPI calls;  atspi = grabFocus + setTextContents first.
set -uo pipefail
B=/mnt/d/bridge-build/gpui/target-keylog/debug/bridge-gpui
O=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-client/logs/x11-atspi-experiment; mkdir -p $O
W=$(mktemp -d /tmp/x11at.XXXX); chmod 777 $W; install -m 755 $B $W/
cat > $W/at.py <<'PY'
import sys, time, gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi
Atspi.init()
def walk(n):
    yield n
    for i in range(n.get_child_count()):
        c = n.get_child_at_index(i)
        if c is not None:
            yield from walk(c)
deadline = time.time() + 20
while time.time() < deadline:
    d = Atspi.get_desktop(0)
    for i in range(d.get_child_count()):
        app = d.get_child_at_index(i)
        for n in walk(app):
            if n.get_name() == "Mesaj" and n.get_role_name() == "entry":
                print("grab_focus", Atspi.Component.grab_focus(n))
                print("set_text", Atspi.EditableText.set_text_contents(n, "merhaba ışık"))
                time.sleep(1)
                print("text_now", repr(Atspi.Text.get_text(n, 0, -1)))
                sys.exit(0)
    time.sleep(0.5)
print("composer not found"); sys.exit(1)
PY
cat > $W/drive.sh <<'EOS'
#!/usr/bin/env bash
# inside dbus-run-session as uid 1000; $1 = variant
cd "$(dirname "$0")"; v=$1
/usr/libexec/at-spi-bus-launcher --launch-immediately > $v.bus.log 2>&1 &
sleep 1.5
gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus --method org.freedesktop.DBus.Properties.Set org.a11y.Status IsEnabled '<true>' > /dev/null
U="env -u WAYLAND_DISPLAY -u LD_LIBRARY_PATH DISPLAY=:0 XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json LANG=C.UTF-8"
$U BRIDGE_KEY_LOG=1 BRIDGE_URL=http://127.0.0.1:9 BRIDGE_USER=x BRIDGE_PASSWORD=y BRIDGE_EXIT_AFTER=22 ./bridge-gpui > $v.app.log 2>&1 &
app=$!
for i in $(seq 80); do w=$($U xdotool search --onlyvisible --pid $app 2>/dev/null | head -1); [ -n "$w" ] && break; sleep 0.25; done
sleep 3
{ echo "window=$w"
  [ $v = atspi ] && $U python3 at.py
  $U xdotool windowactivate --sync $w; $U xdotool windowfocus --sync $w
  echo "focus=$($U xdotool getwindowfocus) active=$($U xdotool getactivewindow)"
  $U xdotool key --clearmodifiers Return
  sleep 1; echo "--- now key --window"; $U xdotool key --window $w --clearmodifiers Tab
} > $v.driver.log 2>&1
wait $app
EOS
chmod 755 $W/drive.sh
for v in plain atspi; do
  setpriv --reuid=1000 --regid=1000 --init-groups env HOME=/home/fatih dbus-run-session -- $W/drive.sh $v 2>/dev/null
  cp $W/$v.app.log $W/$v.driver.log $O/ 2>/dev/null
  echo "== $v: $(grep '^\[key\]' $W/$v.app.log | tr '\n' ' ' | cut -c1-300)"
done
