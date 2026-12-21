#!/usr/bin/env bash
# Does xdotool input reach a GPUI X11 window when driver + app run inside the frozen harness's
# `unshare --mount --net --pid --fork --mount-proc` namespaces? Compare with the host namespaces.
# App: key-log build of bridge-gpui (logs [key] lines without a server: login fails, window stays).
set -uo pipefail
B=/mnt/d/bridge-build/gpui/target-keylog/debug/bridge-gpui
O=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-client/logs/x11-ns-experiment; mkdir -p $O
W=$(mktemp -d /tmp/x11ns.XXXX); chmod 777 $W; install -m 755 $B $W/
cat > $W/drive.sh <<'EOS'
#!/usr/bin/env bash
# runs as uid 1000; $1 = output prefix
U="env -u WAYLAND_DISPLAY -u LD_LIBRARY_PATH HOME=/home/fatih DISPLAY=:0 XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json LANG=C.UTF-8"
$U BRIDGE_KEY_LOG=1 BRIDGE_URL=http://127.0.0.1:9 BRIDGE_USER=x BRIDGE_PASSWORD=y BRIDGE_EXIT_AFTER=14 $(dirname "$0")/bridge-gpui > $1.app.log 2>&1 &
app=$!
for i in $(seq 80); do w=$($U xdotool search --onlyvisible --name "Bridge" 2>/dev/null | head -1); [ -n "$w" ] && break; sleep 0.25; done
sleep 2
{ echo "window=$w pid_prop=$($U xdotool getwindowpid $w 2>&1) app=$app"
  $U xdotool windowactivate --sync $w; $U xdotool windowfocus --sync $w; echo "focus=$($U xdotool getwindowfocus 2>&1)"
  $U xdotool type --delay 80 abc; $U xdotool key --clearmodifiers Return
  echo "--- key --window variant"; $U xdotool key --window $w --clearmodifiers Tab
} > $1.driver.log 2>&1
wait $app
EOS
chmod 755 $W/drive.sh
setpriv --reuid=1000 --regid=1000 --init-groups $W/drive.sh $W/host
unshare --mount --net --pid --fork --mount-proc bash -c "ip link set lo up; setpriv --reuid=1000 --regid=1000 --init-groups $W/drive.sh $W/ns"
for m in host ns; do
  cp $W/$m.app.log $O/$m.app.log; cp $W/$m.driver.log $O/$m.driver.log
  echo "== $m: $(grep -c '^\[key\]' $W/$m.app.log) key events; $(grep '^\[key\]' $W/$m.app.log | tr '\n' ' ' | cut -c1-400)"
done
