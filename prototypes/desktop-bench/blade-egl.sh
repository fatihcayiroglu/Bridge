b=$(ls -d /root/bridge-desktop-bench/cargo/registry/src/*/blade-graphics-0.7.1 | head -1)
grep -n "fn create_surface\|Wayland\|Xlib\|Xcb\|get_platform_display\|PLATFORM_\|wl_egl_window\|BadNativeWindow\|create_platform_window_surface\|create_window_surface" "$b/src/gles/egl.rs" | head -40
sed -n 395,440p "$b/src/gles/egl.rs"
grep -n "fn find_supported_device\|surface_support\|get_physical_device_surface_support\|NoSupportedDeviceFound" -n "$b/src/vulkan/surface.rs" "$b/src/vulkan/init.rs" | head
sed -n 50,75p "$b/src/vulkan/surface.rs"
