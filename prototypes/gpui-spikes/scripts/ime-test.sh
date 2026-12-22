#!/usr/bin/env bash
# Spike 1: real IME composition through GPUI's X11 backend (XIM) with ibus + Mozc, in WSLg.
# Control: a GTK3 entry forced onto the same XIM path (GTK_IM_MODULE=xim).
source "$(dirname "$0")/env.sh"; source "$(dirname "$0")/gui-env.sh"
out=$SPIKES_WIN/logs/text-field/ime; mkdir -p $out
for p in ibus-mozc gir1.2-gtk-3.0 python3-gi; do dpkg -s $p >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $p >> $out/apt.log 2>&1; done
stage_bin text-field-demo
install -m 755 $SPIKES_WIN/scripts/ime-gtk-control.py $GUI_BIN/
rm -rf /tmp/ime-out; mkdir -p /tmp/ime-out; chmod 777 /tmp/ime-out
cat > $GUI_BIN/ime-session.sh <<'EOS'
#!/usr/bin/env bash
O=/tmp/ime-out
exec > $O/session.log 2>&1
set -x
export XMODIFIERS=@im=ibus
ibus-daemon --xim --replace --daemonize --verbose
sleep 3
pgrep -a ibus
drive() {  # window-title
  local wid=""
  for i in $(seq 80); do wid=$(xdotool search --name "$1" | head -1); [ -n "$wid" ] && break; sleep 0.25; done
  echo "window $1 = $wid"
  sleep 2
  xdotool windowactivate --sync $wid; xdotool windowfocus --sync $wid; sleep 0.5
  ibus engine mozc-jp; sleep 1
  xdotool key Hiragana_Katakana; sleep 0.5      # make sure Mozc is in Hiragana mode
  xdotool type --delay 200 "kanji"; sleep 1
  xdotool key space; sleep 1                    # convert
  xdotool key Return; sleep 1                   # commit
  ibus engine xkb:us::eng
}
GTK_IM_MODULE=xim python3 /tmp/gpui-spikes-bin/ime-gtk-control.py $O/gtk-control.txt 16 &
drive "IME control entry"
wait
BRIDGE_TEXT_LOG=1 /tmp/gpui-spikes-bin/text-field-demo --dump $O/gpui-state.json --exit-after 16 > $O/gpui-app.log 2>&1 &
drive "Bridge composer spike"
wait
ibus exit
EOS
chmod 755 $GUI_BIN/ime-session.sh
GUI_BACKEND=x11 as_user dbus-run-session -- $GUI_BIN/ime-session.sh
cp /tmp/ime-out/* $out/ 2>/dev/null
echo done
