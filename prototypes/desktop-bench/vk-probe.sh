#!/usr/bin/env bash
export XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir WAYLAND_DISPLAY=wayland-0 DISPLAY=:0
export VK_ICD_FILENAMES=/opt/mesa-dzn/share/vulkan/icd.d/dzn_icd.x86_64.json
vulkaninfo --summary 2>&1 | grep -E "deviceName|driverName|apiVersion|deviceType|WARNING" | head -12
