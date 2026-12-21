#!/usr/bin/env bash
# Build the desktop prototypes in WSL from this folder (release mode), into /root/bridge-desktop-bench.
# usage: build-linux.sh [app...]   (default: all four Rust apps)
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
base=/root/bridge-desktop-bench
export RUSTUP_HOME=$base/rustup CARGO_HOME=$base/cargo CARGO_TARGET_DIR=$base/target
export PATH="$CARGO_HOME/bin:$PATH"
mkdir -p "$base/src"
rsync -a --delete --exclude target "$here/" "$base/src/" 2>/dev/null || { rm -rf "$base/src"; cp -r "$here" "$base/src"; }
# Shared workload: the seeded fixture, the web UI for Electron, and the embedded Tauri frontend.
node_bin=$(ls -d /root/.cache/bridge-codex-media11.gf7UH6TL/node-v24.20.0-linux-x64/bin/node)
"$node_bin" "$here/generate-fixture.mjs" "$base/fixture" 10000
rm -rf "$base/web"; mkdir -p "$base/web"; cp "$here/web/index.html" "$here/web/app.js" "$base/fixture/messages.js" "$base/web/"
# Chat workload (BENCH_MODE=chat): page, script, seeded data and the animated GIF.
cp "$here/web/chat.html" "$here/web/chat-app.js" "$base/fixture/chat.js" "$base/fixture/anim.gif" "$base/web/"
rm -rf "$base/src/tauri-app/dist"; cp -r "$base/web" "$base/src/tauri-app/dist"
[[ -d "$here/gpui-app/vendor/xattr" ]] || bash "$here/vendor-xattr.sh"
rsync -a --delete --exclude target --exclude dist "$here/" "$base/src/" 2>/dev/null || true
apps=("$@"); [[ ${#apps[@]} -gt 0 ]] || apps=(slint-app iced-app gpui-app tauri-app)
status=0
for app in "${apps[@]}"; do
  start=$SECONDS
  (cd "$base/src/$app" && cargo build --release --color never) >"$base/build-$app.log" 2>&1
  rc=$?
  printf 'BUILD %s exit=%s seconds=%s\n' "$app" "$rc" "$((SECONDS - start))"
  if ((rc)); then status=1; grep -E "^(error|warning: unused)" -A12 "$base/build-$app.log" | head -60; fi
done
ls -la "$base/target/release/" | grep -E "bench-" || true
exit "$status"
