#!/usr/bin/env bash
# Spike 1 GUI evidence in WSLg: (1) shaping probe, (2) xdotool real-keyboard e2e on X11 (XIM path).
source "$(dirname "$0")/env.sh"; source "$(dirname "$0")/gui-env.sh"
out=$SPIKES_WIN/logs/text-field; mkdir -p $out
stage_bin text-field-demo
dpkg -l fonts-noto-color-emoji fonts-noto-core fonts-dejavu-core 2>/dev/null | grep ^ii | awk '{print "font pkg", $2}' > $out/fonts.txt
fc-list : family | sort -u | head -40 >> $out/fonts.txt

for be in x11 wayland; do
  rm -f /tmp/probe-$be.json
  GUI_BACKEND=$be as_user timeout 60 $GUI_BIN/text-field-demo --probe /tmp/probe-$be.json > $out/probe-$be.log 2>&1
  echo "probe $be exit=$?" >> $out/probe-$be.log
  cp /tmp/probe-$be.json $out/ 2>/dev/null
done

# e2e: real X11 key events through GPUI's X11 backend (xkb + XIM)
rm -f /tmp/state.json
GUI_BACKEND=x11 BRIDGE_TEXT_LOG=1 as_user $GUI_BIN/text-field-demo --dump /tmp/state.json --exit-after 25 > $out/e2e-x11.log 2>&1 &
app=$!
for i in $(seq 60); do wid=$(as_user xdotool search --name "Bridge composer spike" 2>/dev/null | head -1); [ -n "$wid" ] && break; sleep 0.25; done
echo "window id: $wid" >> $out/e2e-x11-driver.log
sleep 2
X() { as_user xdotool "$@" >> $out/e2e-x11-driver.log 2>&1; }
X windowactivate --sync $wid; X windowfocus --sync $wid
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
wait $app
cp /tmp/state.json $out/e2e-x11-state.json 2>/dev/null
echo done
