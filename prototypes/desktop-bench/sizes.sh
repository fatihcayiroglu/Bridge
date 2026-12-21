#!/usr/bin/env bash
# Shipped sizes of the prototypes and the system libraries each depends on (Ubuntu 24.04).
base=/opt/bridge-desktop-bench
echo "== shipped files (bytes)"
du -sb "$base/electron-linux" "$base/electron-app"
stat -c '%s %n' "$base"/target/release/bench-*
echo "== system packages the webview needs (installed KiB)"
for p in $(dpkg -l | awk '/^ii/ && /webkit2gtk-4.1-0|javascriptcoregtk-4.1-0|libsoup-3.0-0|libgtk-3-0/ {print $2}'); do
  dpkg-query -W -f='${Installed-Size} ${Package}\n' "$p"
done
echo "== shared libraries linked (count)"
for b in "$base"/target/release/bench-*; do printf '%s %s\n' "$(ldd "$b" | wc -l)" "$(basename "$b")"; done
printf '%s %s\n' "$(ldd "$base/electron-linux/electron" | wc -l)" electron
