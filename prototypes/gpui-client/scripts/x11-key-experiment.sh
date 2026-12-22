#!/usr/bin/env bash
# Does an xdotool Return reach a GPUI X11 window in WSLg (a) after `windowfocus` only, (b) after windowactivate+windowfocus,
# (c) with `key --window`? Uses the already-built spike text-field-demo (BRIDGE_TEXT_LOG shows every input call; [submit] = Enter).
B=/root/gpui-spikes/target/release/text-field-demo
O=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-client/logs/x11-key-experiment; mkdir -p $O
rm -rf /tmp/kx; mkdir -p /tmp/kx; chmod 777 /tmp/kx; install -m 755 $B /tmp/kx/
U() { setpriv --reuid=1000 --regid=1000 --init-groups env -u WAYLAND_DISPLAY HOME=/home/fatih XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir DISPLAY=:0 VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json LANG=C.UTF-8 "$@"; }
for mode in focus-only activate key-window; do
  U env BRIDGE_TEXT_LOG=1 /tmp/kx/text-field-demo --dump /tmp/kx/$mode.json --exit-after 14 > $O/$mode.app.log 2>&1 &
  app=$!
  for i in $(seq 80); do w=$(U xdotool search --onlyvisible --name "Bridge composer spike" 2>/dev/null | head -1); [ -n "$w" ] && break; sleep 0.25; done
  sleep 2
  {
    echo "mode=$mode window=$w"
    case $mode in
      focus-only) U xdotool windowfocus --sync $w; echo "focus=$(U xdotool getwindowfocus)"; U xdotool type --delay 80 abc; U xdotool key --clearmodifiers Return ;;
      activate) U xdotool windowactivate --sync $w; U xdotool windowfocus --sync $w; echo "focus=$(U xdotool getwindowfocus)"; U xdotool type --delay 80 abc; U xdotool key --clearmodifiers Return ;;
      key-window) U xdotool windowfocus --sync $w; U xdotool type --window $w --delay 80 abc; U xdotool key --window $w --clearmodifiers Return ;;
    esac
  } > $O/$mode.driver.log 2>&1
  wait $app
  cp /tmp/kx/$mode.json $O/ 2>/dev/null
  echo "== $mode: $(grep -c '^\[ime\]' $O/$mode.app.log) input calls, submits: $(grep '^\[submit\]' $O/$mode.app.log | tr '\n' ' ')"
done
