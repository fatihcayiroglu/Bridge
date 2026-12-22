# session-lib.sh — shared by the GPUI spike run.sh scripts (sourced, not executed).
# run.sh runs as root in an Ubuntu live session; GUI/portal/PipeWire work must run as the
# logged-in desktop user inside their session. This finds that user and its session env.
set -u
SPIKE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
: "${KIT_RESULTS:?KIT_RESULTS must be set to a writable directory}"

log() { echo "[$(date +%H:%M:%S)] $*" | tee -a "$OUT/run.log"; }

init_out() {
  OUT="$KIT_RESULTS/spikes/$1"
  mkdir -p "$OUT"
  : > "$OUT/run.log"
  # scratch dir writable by the desktop user; copied into $OUT by collect()
  WORK=$(mktemp -d /tmp/spike-$1-XXXX); chmod 777 "$WORK"
}

collect() { cp -r "$WORK"/. "$OUT"/ 2>/dev/null; }

detect_desktop() {
  DESK_USER=${KIT_DESKTOP_USER:-}
  DESK_TYPE=unknown
  if [ -z "$DESK_USER" ] && command -v loginctl >/dev/null; then
    for s in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{print $1}'); do
      t=$(loginctl show-session "$s" -p Type --value 2>/dev/null)
      st=$(loginctl show-session "$s" -p State --value 2>/dev/null)
      if { [ "$t" = wayland ] || [ "$t" = x11 ]; } && [ "$st" = active ]; then
        DESK_USER=$(loginctl show-session "$s" -p Name --value); DESK_TYPE=$t; break
      fi
    done
  fi
  [ -z "$DESK_USER" ] && DESK_USER=$(getent passwd 999 | cut -d: -f1)   # Ubuntu live user
  [ -z "$DESK_USER" ] && DESK_USER=ubuntu
  DESK_UID=$(id -u "$DESK_USER")
  DESK_RUNTIME=${KIT_RUNTIME_DIR:-/run/user/$DESK_UID}   # override only for WSLg dry runs
  DESK_WAYLAND=$(ls "$DESK_RUNTIME" 2>/dev/null | grep -m1 -E '^wayland-[0-9]+$' || true)
  # DISPLAY/XAUTHORITY of the session's Xwayland/X server, taken from the shell process env
  local shell_pid
  shell_pid=$(pgrep -u "$DESK_UID" -x gnome-shell | head -1)
  [ -z "$shell_pid" ] && shell_pid=$(pgrep -u "$DESK_UID" -f 'plasmashell|kwin|sway|Xwayland' | head -1)
  DESK_DISPLAY=:0; DESK_XAUTH=""
  if [ -n "$shell_pid" ] && [ -r "/proc/$shell_pid/environ" ]; then
    local d x
    d=$(tr '\0' '\n' < "/proc/$shell_pid/environ" | sed -n 's/^DISPLAY=//p' | head -1)
    x=$(tr '\0' '\n' < "/proc/$shell_pid/environ" | sed -n 's/^XAUTHORITY=//p' | head -1)
    [ -n "$d" ] && DESK_DISPLAY=$d
    DESK_XAUTH=$x
  fi
  [ -z "$DESK_XAUTH" ] && DESK_XAUTH=$(ls "$DESK_RUNTIME"/.mutter-Xwaylandauth.* 2>/dev/null | head -1)
  log "desktop user=$DESK_USER uid=$DESK_UID type=$DESK_TYPE wayland=${DESK_WAYLAND:-none} display=$DESK_DISPLAY xauth=${DESK_XAUTH:-none}"
}

# as_desk [wayland|x11] cmd...  — run in the desktop session. x11 hides WAYLAND_DISPLAY so GPUI
# uses its X11 backend (Xwayland on a Wayland session).
as_desk() {
  local mode=$1; shift
  local wl=()
  [ "$mode" = wayland ] && [ -n "$DESK_WAYLAND" ] && wl=(WAYLAND_DISPLAY="$DESK_WAYLAND")
  runuser -u "$DESK_USER" -- env -u WAYLAND_DISPLAY \
    HOME="$(getent passwd "$DESK_USER" | cut -d: -f6)" USER="$DESK_USER" \
    XDG_RUNTIME_DIR="$DESK_RUNTIME" DBUS_SESSION_BUS_ADDRESS="unix:path=$DESK_RUNTIME/bus" \
    DISPLAY="$DESK_DISPLAY" ${DESK_XAUTH:+XAUTHORITY="$DESK_XAUTH"} "${wl[@]}" \
    ${VK_ICD_FILENAMES:+VK_ICD_FILENAMES="$VK_ICD_FILENAMES"} LANG=C.UTF-8 "$@"
}

system_info() {
  {
    echo "date: $(date -Is)"; uname -a; lsb_release -ds 2>/dev/null
    echo "session: $DESK_TYPE user=$DESK_USER"
    echo "--- GPU"; lspci -nn 2>/dev/null | grep -iE 'vga|3d|display'
    echo "--- vulkan"; (command -v vulkaninfo >/dev/null && as_desk wayland vulkaninfo --summary 2>&1 | sed -n '1,60p') || echo "vulkaninfo not installed"
    echo "--- portal backends"; ls /usr/share/xdg-desktop-portal/portals/ 2>/dev/null
  } > "$OUT/system-info.txt" 2>&1
}
