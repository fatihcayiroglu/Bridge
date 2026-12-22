#!/usr/bin/env bash
# G4: run orca-atspi-run.py in WSLg (X11 via Xwayland, lavapipe) as the desktop user uid 1000.
# usage (as root in BridgeP7-Acceptance-20261115): orca-wsl.sh <linux-binary> <label> [--fixture]
# Results are copied to prototypes/gpui-spikes/a11y/logs/orca-<label>/ ; the script's exit code is ORCA_RUN_EXIT.
set -u
bin=$1; label=$2; shift 2
here=$(cd "$(dirname "$0")" && pwd)
out_win="$here/../logs/orca-$label"
stage=/tmp/g4-orca-bin; res=/tmp/g4-orca-$label
mkdir -p "$stage" && chmod 755 "$stage"
install -m 755 "$bin" "$stage/app"
install -m 755 "$here/orca-atspi-run.py" "$stage/orca-atspi-run.py"
rm -rf "$res"; mkdir -p "$res"; chmod 777 "$res"
setpriv --reuid=1000 --regid=1000 --init-groups env -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS \
  HOME=/home/fatih USER=fatih XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir DISPLAY=:0 \
  VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json LANG=C.UTF-8 \
  python3 "$stage/orca-atspi-run.py" --binary "$stage/app" --results "$res/r" "$@" > "$res/run.stdout.log" 2>&1
rc=$?
mkdir -p "$out_win"; cp -r "$res"/. "$out_win"/
echo "ORCA_WSL_EXIT=$rc" | tee -a "$out_win/run.stdout.log"
exit $rc
