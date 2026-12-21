#!/usr/bin/env bash
# Builds gpui-arcade, then runs it twice in WSLg (X11, lavapipe) as uid 1000 with the same seed:
# once idle, once with real X11 key events from xdotool. Prints both summaries.
set -u
source <(sed "s/\r$//" /mnt/c/Users/fatih/Bridge-p7-p10/rust/scripts/wsl-env.sh)
export CARGO_TARGET_DIR=/root/gpui-arcade-target
cd /mnt/c/Users/fatih/Bridge-p7-p10/prototypes/gpui-arcade
cargo build --offline --release -p bridge-gpui-arcade 2>&1 | grep -E "^(error|warning: unused)" -A8
mkdir -p /tmp/gpui-arcade-bin && chmod 777 /tmp/gpui-arcade-bin
install -m 755 $CARGO_TARGET_DIR/release/gpui-arcade /tmp/gpui-arcade-bin/
U() { setpriv --reuid=1000 --regid=1000 --init-groups env -u WAYLAND_DISPLAY HOME=/home/fatih USER=fatih \
  XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir DISPLAY=:0 VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json LANG=C.UTF-8 "$@"; }
B=/tmp/gpui-arcade-bin
U $B/gpui-arcade --players 2 --seed 11 --exit-after 5 > $B/idle.log 2>&1; echo "idle exit=$?"; grep summary $B/idle.log
U $B/gpui-arcade --players 2 --seed 11 --exit-after 5 --dump $B/keyed.png > $B/keyed.log 2>&1 &
app=$!
sleep 0.2
wid=$(U timeout 20 xdotool search --sync --name "Bridge Arcade" | head -1); echo "window id: $wid"
U xdotool windowactivate --sync "$wid" 2>&1 | head -2
U xdotool keydown --window "$wid" d; sleep 0.5; U xdotool keyup --window "$wid" d
U xdotool key --window "$wid" q q q
wait $app; echo "keyed exit=$?"; grep summary $B/keyed.log
