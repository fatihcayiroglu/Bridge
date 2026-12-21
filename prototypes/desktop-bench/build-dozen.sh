#!/usr/bin/env bash
# Build Mesa's Vulkan-on-D3D12 driver (Dozen) for WSL into /opt/mesa-dzn; the system Mesa is untouched.
set -euo pipefail
v=25.2.8
base=/root/bridge-desktop-bench/mesa
mkdir -p "$base"; cd "$base"
export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq --no-install-recommends meson ninja-build python3-mako python3-yaml python3-packaging bison flex \
  glslang-tools libdrm-dev libwayland-dev wayland-protocols libx11-dev libxext-dev libxrandr-dev libx11-xcb-dev \
  libxcb-dri3-dev libxcb-present-dev libxshmfence-dev libxxf86vm-dev libexpat1-dev zlib1g-dev libzstd-dev \
  spirv-tools libclang-cpp18-dev cmake pkg-config >/dev/null
if [[ ! -f mesa-$v.tar.xz ]]; then
  curl -sSfLO "https://archive.mesa3d.org/mesa-$v.tar.xz"
fi
[[ -f mesa-$v.tar.xz.sig ]] || curl -sSfLO "https://archive.mesa3d.org/mesa-$v.tar.xz.sig"
# Verify the release signature; the signing key is fetched by the ID the signature names.
export GNUPGHOME=$base/gnupg; mkdir -p -m 700 "$GNUPGHOME"
key=$(gpg --list-packets "mesa-$v.tar.xz.sig" 2>/dev/null | grep -o 'keyid [0-9A-F]*' | head -1 | cut -d' ' -f2)
gpg --batch --keyserver hkps://keys.openpgp.org --recv-keys "$key" >/dev/null 2>&1 || gpg --batch --keyserver hkps://keyserver.ubuntu.com --recv-keys "$key" >/dev/null 2>&1
gpg --batch --verify "mesa-$v.tar.xz.sig" "mesa-$v.tar.xz" 2>&1 | grep -E "Good signature|Primary key fingerprint|using"
gpg --batch --verify "mesa-$v.tar.xz.sig" "mesa-$v.tar.xz" >/dev/null 2>&1
[[ -d mesa-$v ]] || tar -xf "mesa-$v.tar.xz"
# Ubuntu's Meson (1.3) is older than Mesa 25.2 requires; use a private, pinned one.
apt-get install -y -qq python3-venv python3-pip >/dev/null
[[ -x $base/venv/bin/meson ]] || { python3 -m venv "$base/venv"; "$base/venv/bin/pip" install -q "meson==1.6.1" mako pyyaml packaging; }
export PATH="$base/venv/bin:$PATH"
cd "mesa-$v"
meson setup build --wipe --prefix=/opt/mesa-dzn -Dbuildtype=release \
  -Dvulkan-drivers=microsoft-experimental -Dgallium-drivers= -Dplatforms=x11,wayland \
  -Dglx=disabled -Degl=disabled -Dgles1=disabled -Dgles2=disabled -Dopengl=false -Dllvm=disabled -Dvideo-codecs= \
  >"$base/meson.log" 2>&1 || { tail -40 "$base/meson.log"; exit 1; }
ninja -C build >"$base/ninja.log" 2>&1 || { tail -40 "$base/ninja.log"; exit 1; }
ninja -C build install >/dev/null
ls /opt/mesa-dzn/share/vulkan/icd.d/
