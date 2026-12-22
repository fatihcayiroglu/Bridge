b=$(ls -d /root/bridge-desktop-bench/cargo/registry/src/*/blade-graphics-0.7.1 | head -1)
grep -n "swapchain" "$b/src/vulkan/init.rs" | head -20
grep -n "Rejected\|log::warn\|log::info" "$b/src/vulkan/init.rs" | head -30
