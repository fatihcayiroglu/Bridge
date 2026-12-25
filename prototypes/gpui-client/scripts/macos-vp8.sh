#!/bin/bash
# Runs a command with what a macOS build with video (feature `macos-vp8`) needs:
#   scripts/macos-vp8.sh cargo build --release -p bridge-gpui-client --features gpui/runtime_shaders,macos-vp8
# libvpx comes from Homebrew (`brew install libvpx`) or from VPX_PREFIX, and is linked statically.
set -euo pipefail
prefix=${VPX_PREFIX:-$(brew --prefix libvpx)}
[ -f "$prefix/lib/libvpx.a" ] || { echo "no static libvpx in $prefix" >&2; exit 1; }
# The crate asks the linker for a static library of this name; only that one is in this folder.
export VPX_LIB_DIR="$prefix/lib" VPX_INCLUDE_DIR="$prefix/include" VPX_STATIC=1
VPX_VERSION=$(sed -n 's/^Version: *//p' "$prefix/lib/pkgconfig/vpx.pc")
export VPX_VERSION
export LIBCLANG_PATH=${LIBCLANG_PATH:-$(dirname "$(xcrun --find clang)")/../lib}
exec "$@"
