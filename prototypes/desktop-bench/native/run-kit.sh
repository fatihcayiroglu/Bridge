#!/usr/bin/env bash
# Bridge native Linux GPU validation kit. Runs from a USB stick inside an Ubuntu 24.04 live session.
#
#   sudo -E bash run-kit.sh <command>
#
#   setup      record hardware and drivers, install test packages into the live session's RAM, unpack the
#              benchmark into /opt, verify each GPU path. Run first, once per boot.
#   nvidia     optional: install NVIDIA's proprietary driver from Ubuntu's signed, prebuilt kernel modules
#              (refuses anything that would need a DKMS build or a Secure Boot key enrolment)
#   bench      list + chat + uncapped workloads, 10 rounds each, in the current session (Wayland or X11)
#   cold       cold start (page cache dropped before each launch), 10 rounds
#   refresh    X11 session only: list workload for Electron and GPUI at each refresh rate the panel offers
#   long       extended sessions: LONG_MIN minutes (default 60) of streaming chat, LONG_RUNS runs (default 2)
#   power      on battery only: chat workload, Electron vs GPUI per GPU, 10 rounds, battery and SoC power
#   spikes     run the GPUI capability spikes in spikes/*/run.sh
#   summary    re-summarise everything recorded so far
#   status     show what has been recorded
#
# Safety: the script never mounts, formats or writes any internal disk. It writes only to the RAM of the live
# session and to the USB stick it runs from (checked to be a removable USB device before any write). It never
# changes firmware settings, boot entries or Secure Boot keys.
set -uo pipefail
KIT=$(cd "$(dirname "$0")" && pwd)
CMD=${1:-help}
# KIT_BASE / KIT_NODE_DIR exist for the dry run in WSL, which must not replace WSL's own benchmark folder.
BASE=${KIT_BASE:-/opt/bridge-desktop-bench}
NODE_DIR=${KIT_NODE_DIR:-/opt/bridge-node}
NODE=$NODE_DIR/bin/node
ROUNDS=${ROUNDS:-10}

die() { echo "ERROR: $*" >&2; exit 1; }
say() { echo "== $*"; }
[[ $EUID -eq 0 ]] || die "run with: sudo -E bash $0 $CMD"

# --- where results may be written -----------------------------------------------------------------------------
kit_on_usb() {
  local src disk
  src=$(findmnt -n -o SOURCE -T "$KIT") || return 1
  disk=$(lsblk -n -o PKNAME "$src" 2>/dev/null | head -1)
  [[ -n $disk ]] || disk=$(basename "$src")
  [[ $(lsblk -d -n -o TRAN "/dev/$disk" 2>/dev/null) == usb ]]
}
if kit_on_usb; then
  OUT_ROOT="$KIT/results"
else
  OUT_ROOT=/root/bridge-kit-results
  echo "WARNING: $KIT is not on a removable USB device; results stay in RAM at $OUT_ROOT (lost at shutdown)." >&2
fi
HOSTTAG=$(date +%Y%m%d)
OUT="$OUT_ROOT/$HOSTTAG"
mkdir -p "$OUT"
sync_out() { [[ $OUT_ROOT == "$KIT/results" ]] && sync; }

# --- the desktop session the benchmark apps run in ------------------------------------------------------------
DESK_UID=${SUDO_UID:-$(id -u ubuntu 2>/dev/null || echo 999)}
DESK_HOME=$(getent passwd "$DESK_UID" | cut -d: -f6)
SESSION=${XDG_SESSION_TYPE:-}
[[ -n $SESSION ]] || SESSION=$(loginctl show-session "$(loginctl list-sessions --no-legend | awk -v u="$DESK_UID" '$2==u{print $1; exit}')" -p Type --value 2>/dev/null)
[[ $SESSION == wayland || $SESSION == x11 ]] || SESSION=wayland
export BENCH_UID=$DESK_UID BENCH_HOME=$DESK_HOME BENCH_XDG_RUNTIME_DIR=${BENCH_XDG_RUNTIME_DIR:-/run/user/$DESK_UID}
export BENCH_WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-wayland-0} BENCH_X_DISPLAY=${DISPLAY:-:0}
export BENCH_DBUS=${BENCH_DBUS-unix:path=/run/user/$DESK_UID/bus} BENCH_INPUT=${BENCH_INPUT:-uinput} BENCH_BASE=$BASE
[[ -n ${XAUTHORITY:-} ]] && export BENCH_XAUTHORITY=$XAUTHORITY
SESS_TAG=$([[ $SESSION == x11 ]] && echo x11 || echo wl)

ensure_unpacked() {
  [[ -x $NODE && -d $BASE/target/release ]] || die "run 'setup' first (this boot)"
}

# --- setup -----------------------------------------------------------------------------------------------------
detect() {
  local f=$OUT/setup/detect.json amd="" nv="" nvdrv="" nvusable=false
  for dev in /sys/bus/pci/devices/*; do
    [[ $(cat "$dev/class") == 0x03* ]] || continue
    case $(cat "$dev/vendor") in
      0x1002) amd=$(cat "$dev/device") ;;
      0x10de) nv=$(cat "$dev/device"); nvdrv=$(basename "$(readlink -f "$dev/driver" 2>/dev/null)" 2>/dev/null) ;;
    esac
  done
  # NVIDIA counts as usable when its driver offers a hardware Vulkan device (proprietary or NVK).
  if [[ -n $nv ]] && VK_LOADER_DEBUG= vulkaninfo --summary 2>/dev/null | grep -qiE 'deviceName.*(NVIDIA|GeForce)'; then nvusable=true; fi
  local lvp; lvp=$(ls /usr/share/vulkan/icd.d/lvp_icd*.json 2>/dev/null | head -1)
  cat > "$f" <<EOF
{ "session": "$SESSION",
  "amd": $([[ -n $amd ]] && echo "{ \"vendor\": \"1002\", \"device\": \"${amd#0x}\" }" || echo null),
  "nv": $([[ -n $nv ]] && echo "{ \"vendor\": \"10de\", \"device\": \"${nv#0x}\", \"driver\": \"$nvdrv\", \"usable\": $nvusable }" || echo null),
  "lavapipeIcd": "${lvp}" }
EOF
  cat "$f"
}

setup() {
  mkdir -p "$OUT/setup"; local log=$OUT/setup/setup.log
  exec > >(tee -a "$log") 2>&1
  say "hardware and system"
  { date -Is; uname -a; cat /etc/os-release; echo; lscpu; echo; free -m; echo; lspci -nnk | grep -A3 -E 'VGA|3D|Display'
    echo; echo "Secure Boot: $(mokutil --sb-state 2>&1)"; echo "kernel cmdline: $(cat /proc/cmdline)"
    echo "session: $SESSION uid $DESK_UID"; cat /sys/class/power_supply/*/status 2>/dev/null; } > "$OUT/setup/system.txt"
  cat "$OUT/setup/system.txt"
  say "internal disks are not touched; mounted file systems:"
  findmnt -rn -o TARGET,SOURCE,FSTYPE | grep -E '^/(cdrom|media|mnt|isodevice)' || true
  say "installing test packages into RAM"
  apt-get update -qq || die "apt-get update failed: connect to the network (Wi-Fi or Ethernet) and retry"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $(grep -v '^#' "$KIT/packages.txt") || die "package install failed"
  for spike in "$KIT"/spikes/*/packages.txt; do
    [[ -e $spike ]] && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $(grep -v '^#' "$spike")
  done
  say "keeping the screen on during runs (this live session only)"
  for kv in "org.gnome.desktop.session idle-delay 0" "org.gnome.desktop.screensaver lock-enabled false" \
            "org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type nothing" \
            "org.gnome.settings-daemon.plugins.power sleep-inactive-battery-type nothing"; do
    sudo -u "#$DESK_UID" env DBUS_SESSION_BUS_ADDRESS="$BENCH_DBUS" gsettings set $kv || true
  done
  say "unpacking benchmark into $BASE (RAM)"
  rm -rf "$BASE" "$NODE_DIR"; mkdir -p "$BASE" "$NODE_DIR"
  tar -xzf "$KIT/bench.tgz" -C "$BASE" || die "bench.tgz"
  tar -xzf "$KIT/node.tgz" -C "$NODE_DIR" --strip-components=1 || die "node.tgz"
  chown root:root "$BASE/electron-linux/chrome-sandbox"; chmod 4755 "$BASE/electron-linux/chrome-sandbox"
  chmod -R a+rX "$BASE"; mkdir -p "$BASE/results"
  say "detected GPUs"
  detect
  say "GPU paths (each must name real hardware, not llvmpipe/softpipe)"
  {
    echo "--- Vulkan devices"; vulkaninfo --summary 2>&1 | grep -E 'deviceName|driverName|driverInfo|apiVersion|deviceType'
    echo "--- OpenGL, default (AMD)"; sudo -u "#$DESK_UID" env DISPLAY="$BENCH_X_DISPLAY" XAUTHORITY="${XAUTHORITY:-}" glxinfo -B 2>&1 | grep -E 'renderer|version'
    echo "--- OpenGL, DRI_PRIME=1"; sudo -u "#$DESK_UID" env DISPLAY="$BENCH_X_DISPLAY" XAUTHORITY="${XAUTHORITY:-}" DRI_PRIME=1 glxinfo -B 2>&1 | grep -E 'renderer|version'
    if command -v nvidia-smi >/dev/null; then echo "--- OpenGL, NVIDIA offload"
      sudo -u "#$DESK_UID" env DISPLAY="$BENCH_X_DISPLAY" XAUTHORITY="${XAUTHORITY:-}" __NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia glxinfo -B 2>&1 | grep -E 'renderer|version'
      nvidia-smi; fi
    echo "--- display modes"; sudo -u "#$DESK_UID" env DISPLAY="$BENCH_X_DISPLAY" XAUTHORITY="${XAUTHORITY:-}" xrandr 2>&1 | head -20
  } | tee "$OUT/setup/gpu-paths.txt"
  say "setup done. Next: 'nvidia' (optional), then 'bench'."
  sync_out
}

nvidia() {
  mkdir -p "$OUT/setup"; exec > >(tee -a "$OUT/setup/nvidia.log") 2>&1
  local kver; kver=$(uname -r)
  if lsmod | grep -q '^nvidia '; then say "NVIDIA proprietary driver already loaded"; nvidia-smi; return; fi
  local bound=""
  for dev in /sys/bus/pci/devices/*; do
    [[ $(cat "$dev/vendor") == 0x10de && $(cat "$dev/class") == 0x03* ]] && bound=$(basename "$(readlink -f "$dev/driver" 2>/dev/null)" 2>/dev/null)
  done
  if [[ $bound == nouveau ]]; then
    die "nouveau is driving the NVIDIA GPU. Reboot the live USB with the boot options 'modprobe.blacklist=nouveau nouveau.modeset=0' (START-HERE.md, part C), then run setup and nvidia again. The current NVK/nouveau path can still be benchmarked as is."
  fi
  local n
  n=$(apt-cache search --names-only "^linux-modules-nvidia-[0-9]+-$kver\$" | sed -E 's/^linux-modules-nvidia-([0-9]+)-.*/\1/' | sort -n | tail -1)
  [[ -n $n ]] || die "Ubuntu has no signed, prebuilt NVIDIA module for kernel $kver. Not building one (that would need DKMS and a Secure Boot key). NVIDIA proprietary results: blocked; use the NVK path."
  local pkgs="linux-modules-nvidia-$n-$kver nvidia-utils-$n libnvidia-gl-$n libnvidia-compute-$n nvidia-kernel-common-$n xserver-xorg-video-nvidia-$n"
  say "simulating: $pkgs"
  if apt-get -s install --no-install-recommends $pkgs | grep -qiE 'dkms|mokutil|shim-signed'; then
    die "installing would pull DKMS or Secure Boot key tools; refusing. NVIDIA proprietary results: blocked."
  fi
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $pkgs || die "install failed"
  modprobe nvidia && modprobe nvidia_drm modeset=1 || die "the signed module did not load (see dmesg)"
  nvidia-smi
  say "loaded. Log out and back in (or start the X11 session) so the desktop picks up the driver, then run setup again."
  sync_out
}

# --- running a phase -------------------------------------------------------------------------------------------
phase() { # phase <phase> <result-name> [extra env...]
  ensure_unpacked
  local ph=$1 name=$2; shift 2
  local work=$BASE/results/$name dest=$OUT/$name
  mkdir -p "$work" "$dest"
  "$NODE" "$KIT/native/gen-configs.mjs" "$OUT/setup/detect.json" "$ph" "$SESSION" > "$work/configs.json" \
    || { say "$name: no configuration applies to this machine (see detect.json); skipped"; echo skipped > "$dest/SKIPPED"; return; }
  cp "$work/configs.json" "$dest/"
  rm -f "$work/stop"; bash "$KIT/native/sampler.sh" "$work/gpu.csv" "$work/stop" & local sampler=$!
  sleep 5
  say "$name: $(grep -c '"name"' "$work/configs.json") configurations x $ROUNDS rounds ($SESSION)"
  env "$@" BENCH_CONFIG="$work/configs.json" BENCH_AFTER_RUN="rsync -a --exclude profile '$work/' '$dest/'" \
    "$NODE" "$KIT/run-benchmark-linux.mjs" "$work" "$ROUNDS" 2>&1 | tee "$dest/run.log"
  touch "$work/stop"; wait $sampler
  summarize "$work"
  rsync -a --exclude profile "$work/" "$dest/"; sync_out
}
summarize() {
  local work=$1
  "$NODE" "$KIT/native/summarize-native.mjs" "$work" "$work/gpu.csv" | tee "$work/summary-native.txt"
  grep -q '"BENCH_MODE": "chat"' "$work/configs.json" && "$NODE" "$KIT/summarize-chat.mjs" "$work" > "$work/summary-chat.txt" 2>&1
  [[ $(basename "$work") == long-* ]] && "$NODE" "$KIT/summarize-long.mjs" "$work" > "$work/summary-long.txt" 2>&1
  true
}

case $CMD in
  setup) setup ;;
  nvidia) nvidia ;;
  bench)
    phase list "list-$SESS_TAG"
    phase chat "chat-$SESS_TAG"
    phase uncapped "uncapped-$SESS_TAG" ;;
  cold) phase cold "cold-$SESS_TAG" BENCH_COLD=1 BENCH_SCROLL_S=3 ;;
  refresh)
    [[ $SESSION == x11 ]] || die "refresh needs the X11 session (Wayland offers no scriptable refresh change on this GNOME)"
    export DISPLAY=$BENCH_X_DISPLAY
    out=$(sudo -u "#$DESK_UID" env DISPLAY="$DISPLAY" XAUTHORITY="${XAUTHORITY:-}" xrandr --current)
    panel=$(awk '/ connected/{print $1; exit}' <<<"$out")
    mode=$(awk '/\*/{print $1; exit}' <<<"$out")
    rates=$(awk -v m="$mode" '$1==m{for(i=2;i<=NF;i++){r=$i; gsub(/[*+]/,"",r); if(r+0>0) print int(r+0.5)}}' <<<"$out" | sort -un)
    say "panel $panel mode $mode rates: $rates"
    for rate in $rates; do
      sudo -u "#$DESK_UID" env DISPLAY="$DISPLAY" XAUTHORITY="${XAUTHORITY:-}" xrandr --output "$panel" --mode "$mode" --rate "$rate" || continue
      sleep 3
      phase refresh "refresh-${rate}hz-x11"
    done
    sudo -u "#$DESK_UID" env DISPLAY="$DISPLAY" XAUTHORITY="${XAUTHORITY:-}" xrandr --output "$panel" --auto ;;
  long)
    LONG_MIN=${LONG_MIN:-60}; ROUNDS=${LONG_RUNS:-2}
    phase long "long-${LONG_MIN}min-$SESS_TAG" BENCH_STREAM_S=$((LONG_MIN * 60)) BENCH_CAP=2000 ;;
  power)
    grep -q Discharging /sys/class/power_supply/BAT*/status || die "unplug the charger first: power is measured from the battery"
    phase power "power-$SESS_TAG" ;;
  spikes)
    mkdir -p "$OUT/spikes"
    for s in "$KIT"/spikes/*/run.sh; do
      [[ -e $s ]] || { echo "no spikes in $KIT/spikes"; break; }
      say "spike $(basename "$(dirname "$s")")"
      KIT_RESULTS=$OUT DESK_UID=$DESK_UID SESSION=$SESSION bash "$s" 2>&1 | tee "$OUT/spikes/$(basename "$(dirname "$s")").log"
    done; sync_out ;;
  summary) for w in "$BASE"/results/*/; do [[ -e $w/runs.json ]] && summarize "${w%/}" && rsync -a --exclude profile "$w" "$OUT/$(basename "$w")/"; done; sync_out ;;
  status) ls -la "$OUT"; for s in "$OUT"/*/summary-native.txt; do [[ -e $s ]] && { echo "--- $s"; cat "$s"; }; done ;;
  *) sed -n '2,24p' "$0" ;;
esac
