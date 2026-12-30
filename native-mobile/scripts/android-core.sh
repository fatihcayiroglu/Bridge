#!/usr/bin/env bash
# Builds rust/bridge-mobile for the four Android ABIs into the app's jniLibs (never committed).
# Needs: ANDROID_NDK_HOME (or ANDROID_NDK_ROOT), cargo-ndk, and the four rustup targets.
# Usage: native-mobile/scripts/android-core.sh [debug|release]
set -euo pipefail
profile="${1:-debug}"
here="$(cd "$(dirname "$0")" && pwd)"
rust="$here/../../rust"
out="$here/../android/app/src/main/jniLibs"
ndk="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
if [ -z "$ndk" ] || [ ! -d "$ndk" ]; then
  echo "android-core: ANDROID_NDK_HOME is not set to an NDK" >&2
  exit 2
fi
command -v cargo-ndk >/dev/null || { echo "android-core: cargo-ndk is missing (cargo install cargo-ndk --locked)" >&2; exit 2; }
flags=(--locked -p bridge-mobile)
[ "$profile" = release ] && flags+=(--release)
cd "$rust"
# 26 is the app's minSdk; the library may not use anything newer.
cargo ndk --platform 26 -t arm64-v8a -t armeabi-v7a -t x86_64 -t x86 -o "$out" build "${flags[@]}"
for abi in arm64-v8a armeabi-v7a x86_64 x86; do
  test -s "$out/$abi/libbridge_mobile.so" || { echo "android-core: $abi was not built" >&2; exit 1; }
done
echo "android-core: $profile libraries in $out"
