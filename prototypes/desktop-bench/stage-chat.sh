#!/usr/bin/env bash
# Stage the chat workload into /opt/bridge-desktop-bench without disturbing the list-workload binaries.
set -euo pipefail
src=/root/bridge-desktop-bench
dst=/opt/bridge-desktop-bench
cp "$src/target/release/bench-tauri" "$src/target/release/bench-gpui-chat" "$dst/target/release/"
cp "$src/web/chat.html" "$src/web/chat-app.js" "$src/web/chat.js" "$src/web/anim.gif" "$dst/web/"
cp "$src/fixture/chat.json" "$src/fixture/anim.gif" "$dst/fixture/"
cp "$src/src/electron/main.js" "$src/src/electron/preload.js" "$dst/electron-app/"
chmod -R a+rX "$dst"
ls -la "$dst/target/release" "$dst/web"
