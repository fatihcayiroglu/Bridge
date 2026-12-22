#!/usr/bin/env bash
# Linux build dependencies for the desktop prototypes (free Ubuntu packages and the official Rust toolchain).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends build-essential pkg-config curl ca-certificates \
  libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev librsvg2-dev \
  libxkbcommon-dev libxkbcommon-x11-dev libwayland-dev libx11-xcb-dev libxcb1-dev libxcb-render0-dev libxcb-shape0-dev libxcb-xfixes0-dev \
  libfontconfig-dev libfreetype-dev libasound2-dev libssl-dev libzstd-dev libvulkan1 libvulkan-dev mesa-vulkan-drivers libgl1-mesa-dri libegl1 \
  mesa-utils vulkan-tools fonts-dejavu-core unzip > /dev/null
echo APT_EXIT=0
base=/root/bridge-desktop-bench
mkdir -p "$base/download"
cd "$base/download"
url=https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init
curl -sSfL "$url" -o rustup-init
curl -sSfL "$url.sha256" -o rustup-init.sha256
echo "$(cut -d' ' -f1 rustup-init.sha256)  rustup-init" | sha256sum -c -
chmod +x rustup-init
RUSTUP_HOME=$base/rustup CARGO_HOME=$base/cargo ./rustup-init -y --no-modify-path --profile minimal --default-toolchain 1.100.1 >/dev/null 2>&1
RUSTUP_HOME=$base/rustup "$base/cargo/bin/rustc" --version
echo "--- renderers"
glxinfo -B 2>/dev/null | grep -E "OpenGL renderer|Device:" || echo "glxinfo unavailable"
vulkaninfo --summary 2>/dev/null | grep -E "deviceName|driverName" || echo "no vulkan device"
