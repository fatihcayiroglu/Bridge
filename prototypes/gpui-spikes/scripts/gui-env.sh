# source me: run GUI programs in WSLg as desktop user uid 1000 on lavapipe.
# GUI_BACKEND=x11 (default) | wayland
export GUI_BIN=/tmp/gpui-spikes-bin
mkdir -p $GUI_BIN && chmod 755 $GUI_BIN
stage_bin() { for b in "$@"; do install -m 755 "/root/gpui-spikes/target/release/$b" "$GUI_BIN/$b"; done; }
as_user() {
  local backend=${GUI_BACKEND:-x11}
  local wl=""; [ "$backend" = wayland ] && wl="WAYLAND_DISPLAY=wayland-0"
  setpriv --reuid=1000 --regid=1000 --init-groups env -u WAYLAND_DISPLAY \
    HOME=/home/fatih USER=fatih XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir DISPLAY=:0 $wl \
    VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json LANG=C.UTF-8 \
    ${DBUS_SESSION_BUS_ADDRESS:+DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS} \
    "$@"
}
