d=$(ls -d /root/bridge-desktop-bench/cargo/registry/src/*/gpui-0.2.2 | head -1)
sed -n 120,175p "$d/src/platform/linux/wayland/client.rs"
echo ==== compositor globals
export XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir WAYLAND_DISPLAY=wayland-0
command -v wayland-info >/dev/null || apt-get install -y -qq wayland-utils >/dev/null 2>&1
wayland-info 2>/dev/null | grep -E "^interface" | sed 's/ *name:.*//' | head -40
