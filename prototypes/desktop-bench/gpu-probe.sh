#!/usr/bin/env bash
# Which GPU paths does WSL expose? Run as the desktop user's environment.
ls -l /dev/dxg 2>&1; ls /usr/lib/wsl/lib/ 2>&1 | head
dpkg -l | grep -E "mesa|libd3d12|vulkan" | awk '{print $2, $3}'
ls /usr/lib/x86_64-linux-gnu/dri/ | grep -i -E "d3d12|swrast|zink" ; ls /usr/share/vulkan/icd.d/
export XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir WAYLAND_DISPLAY=wayland-0 DISPLAY=:0
for adapter in "" "NVIDIA" "AMD"; do
  echo "== OpenGL adapter='${adapter}'"
  MESA_D3D12_DEFAULT_ADAPTER_NAME="$adapter" GALLIUM_DRIVER=d3d12 glxinfo -B 2>&1 | grep -E "OpenGL renderer|OpenGL version|Video memory|Device:" | head -4
done
echo "== Vulkan"
vulkaninfo --summary 2>&1 | grep -E "deviceName|driverName|apiVersion|GPU id" | head -12
