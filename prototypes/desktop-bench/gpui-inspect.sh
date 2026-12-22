d=$(ls -d /root/bridge-desktop-bench/cargo/registry/src/*/gpui-0.2.2 | head -1)
echo "gpui=$d"; ls "$d/src/platform/windows/" | head -30
b=$(ls -d /root/bridge-desktop-bench/cargo/registry/src/*/blade-graphics-* | head -1); echo "blade=$b"
grep -rn "API_VERSION\|api_version\|dynamic_rendering\|NoSupportedDeviceFound" "$b/src/vulkan" | head -12
grep -n "fxc\|dxc\|hlsl\|compile_shader\|target_os" "$d/build.rs" | head -20
