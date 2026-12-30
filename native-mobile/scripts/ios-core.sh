#!/usr/bin/env bash
# Builds rust/bridge-mobile for iPhone and its simulator into native-mobile/ios/Core (never committed):
# BridgeCoreFFI.xcframework (the static library and its C header) and BridgeCore.swift (UniFFI's bindings).
# Runs on macOS with Xcode. Usage: native-mobile/scripts/ios-core.sh [debug|release]
set -euo pipefail
profile="${1:-debug}"
here="$(cd "$(dirname "$0")" && pwd)"
rust="$here/../../rust"
core="$(cd "$here/../ios" && pwd)/Core"
case "$core" in */native-mobile/ios/Core) ;; *) echo "ios-core: unexpected path $core" >&2; exit 1 ;; esac
flags=(--locked -p bridge-mobile)
dir=debug
if [ "$profile" = release ]; then flags+=(--release); dir=release; fi
cd "$rust"
for t in aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios; do
  IPHONEOS_DEPLOYMENT_TARGET=17.0 cargo build "${flags[@]}" --target "$t"
done
cargo build --locked -p bridge-mobile
host="target/debug/libbridge_mobile.dylib"
rm -rf "$core.tmp"
mkdir -p "$core.tmp/bindings" "$core.tmp/headers" "$core.tmp/sim"
cargo run --locked -q -p bridge-mobile --features bindgen --bin uniffi-bindgen -- \
  generate --library "$host" --language swift --out-dir "$core.tmp/bindings"
cp "$core.tmp/bindings/BridgeCoreFFI.h" "$core.tmp/headers/"
cp "$core.tmp/bindings/BridgeCoreFFI.modulemap" "$core.tmp/headers/module.modulemap"
lipo -create "target/aarch64-apple-ios-sim/$dir/libbridge_mobile.a" "target/x86_64-apple-ios/$dir/libbridge_mobile.a" \
  -output "$core.tmp/sim/libbridge_mobile.a"
xcodebuild -create-xcframework \
  -library "target/aarch64-apple-ios/$dir/libbridge_mobile.a" -headers "$core.tmp/headers" \
  -library "$core.tmp/sim/libbridge_mobile.a" -headers "$core.tmp/headers" \
  -output "$core.tmp/BridgeCoreFFI.xcframework"
cp "$core.tmp/bindings/BridgeCore.swift" "$core.tmp/BridgeCore.swift"
rm -rf "$core.tmp/bindings" "$core.tmp/headers" "$core.tmp/sim"
rm -rf "$core"
mv "$core.tmp" "$core"
echo "ios-core: $profile core in $core"
