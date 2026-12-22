#!/usr/bin/env bash
# usage: try-app.sh <name> <wayland|x11> [ENV=VALUE ...] : one run of one prototype as the desktop user; prints its log and errors.
name=$1; display=$2; shift 2
out=$(mktemp -d /tmp/bench-try.XXXXXX)
exe=/opt/bridge-desktop-bench/target/release/bench-$name
args=()
if [[ $name == electron ]]; then exe=/opt/bridge-desktop-bench/electron-linux/electron; args=(/opt/bridge-desktop-bench/electron-app --ozone-platform=$display); fi
env -i HOME=/home/fatih PATH=/usr/bin:/bin XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir DISPLAY=:0 \
  $([[ $display == wayland ]] && echo WAYLAND_DISPLAY=wayland-0 || echo GDK_BACKEND=x11) \
  BENCH_OUT=$out/app.log BENCH_FIXTURE_DIR=/opt/bridge-desktop-bench/fixture BENCH_WEB_DIR=/opt/bridge-desktop-bench/web BENCH_PROFILE=$out/profile \
  VK_ICD_FILENAMES=/opt/mesa-dzn/share/vulkan/icd.d/dzn_icd.x86_64.json "$@" \
  timeout 60 "$exe" "${args[@]}" >"$out/stderr.log" 2>&1
echo "exit=$?"; cat "$out/app.log" 2>/dev/null | cut -c1-80; grep -v -i "dzn is not a conformant" "$out/stderr.log" | tail -n "${TAILN:-8}"
