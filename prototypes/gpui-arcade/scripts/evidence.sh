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

# Every game in the catalog, bot-driven (--autoplay), with a frame dump each.
for g in mini-golf eight-ball-pool tower-chaos mini-kart-racing parkour-party mini-football hide-and-seek dodgeball-arena escape-room last-one-standing; do
  U $B/gpui-arcade --game $g --players 16 --seed 5 --autoplay --exit-after 6 --dump $B/$g.png > $B/$g.log 2>&1
  echo "$g exit=$?"; grep summary $B/$g.log
done

# One keyed run per control scheme: the summary's you_accepted counts inputs the rules took from the keyboard.
keyed() { # game, player count, then steps: "down:KEY:SECS", "tap:KEY" or "wait::SECS"
  local g=$1 n=$2; shift 2
  sleep 1 # let the previous window close, so the search below cannot find it
  U $B/gpui-arcade --game $g --players $n --seed 3 --exit-after 9 > $B/keyed-$g.log 2>&1 &
  local app=$!
  # setpriv and env exec, so $app is the app's own pid; match it, not just the title.
  local wid; wid=$(U timeout 20 xdotool search --sync --pid $app --name "Bridge Arcade" | head -1)
  echo "keyed $g window: $wid" 
  U xdotool windowactivate --sync "$wid" >/dev/null 2>&1
  for s in "$@"; do
    IFS=: read -r kind key secs <<<"$s"
    if [ "$kind" = wait ]; then sleep "$secs"
    elif [ "$kind" = down ]; then U xdotool keydown --window "$wid" "$key"; sleep "$secs"; U xdotool keyup --window "$wid" "$key"
    else U xdotool key --window "$wid" "$key"; sleep 0.4; fi
  done
  wait $app; echo "keyed $g exit=$?"; grep summary $B/keyed-$g.log
}
keyed mini-kart-racing 4 wait::3.5 down:w:2.5 down:a:0.5 # the race starts after a 3 s countdown
keyed mini-golf 2 down:d:0.4 down:w:0.4 $(printf 'tap:space %.0s' $(seq 14))
keyed tower-chaos 2 $(printf 'tap:space %.0s' $(seq 16))

# Renderer comparison: the same game and seed drawn by wgpu (bridge-gpu3d) and by soft3d,
# plus `auto`, which uses wgpu whenever an adapter exists (lavapipe here) and soft3d otherwise.
for r in gpu cpu auto; do
  U $B/gpui-arcade --game last-one-standing --players 16 --seed 5 --autoplay --renderer $r --exit-after 6 --dump $B/renderer-$r.png > $B/renderer-$r.log 2>&1
  echo "renderer $r exit=$?"; grep -h "summary\|gpui-arcade:" $B/renderer-$r.log | cut -c1-260
done
