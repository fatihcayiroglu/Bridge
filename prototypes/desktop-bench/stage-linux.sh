#!/usr/bin/env bash
# Copy the built prototypes, Electron runtime, fixture and web UI to a location the desktop user can read.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
src=/root/bridge-desktop-bench
dst=/opt/bridge-desktop-bench
rm -rf "$dst"; mkdir -p "$dst/target/release" "$dst/results"
cp "$src"/target/release/bench-{tauri,gpui,iced,slint} "$dst/target/release/"
cp -r "$src/electron-linux" "$src/fixture" "$src/web" "$dst/"
cp -r "$here/electron" "$dst/electron-app"
chmod -R a+rX "$dst"; chown -R 1000:1000 "$dst/results"
# Chromium's setuid sandbox helper must be root-owned and setuid to keep the sandbox on for a normal user.
chown root:root "$dst/electron-linux/chrome-sandbox"; chmod 4755 "$dst/electron-linux/chrome-sandbox"
ls -la "$dst" "$dst/target/release"
du -sh "$dst"/target/release/* "$dst/electron-linux"
