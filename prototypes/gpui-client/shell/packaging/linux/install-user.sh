#!/usr/bin/env bash
# Per-user Linux install of the GPUI client (no root), the layout of shell/src/update/layout.rs:
#   $XDG_DATA_HOME/bridge/bridge-launcher
#   $XDG_DATA_HOME/bridge/versions/<version>/bridge-gpui
#   $XDG_DATA_HOME/bridge/install-state.json        (written by bridge-launcher --bridge-shell-init)
# and registers bridge:// with a desktop entry + xdg-mime (same entry as deeplink::linux_desktop_entry).
#
# usage: install-user.sh <version> <dir containing bridge-launcher and bridge-gpui>
# The release archive and its detached signature are verified by the owner's release procedure
# before this runs (docs/p7-p10-offline/GPUI-UPDATE-SIGNING.md); this script does not download.
set -euo pipefail
version=${1:?version}
src=${2:?source dir}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "bad version: $version" >&2; exit 2; }
data=${XDG_DATA_HOME:-$HOME/.local/share}
root=$data/bridge
if [[ -e $root/install-state.json ]]; then
  echo "Bridge is already installed in $root; it updates itself." >&2
  exit 1
fi
exec_path=$root/bridge-launcher
if [[ $exec_path =~ [[:space:]\"\'\\\$\`%] ]]; then
  echo "install path needs quoting; use a path without spaces, quotes or %: $exec_path" >&2
  exit 2
fi
umask 077
mkdir -p "$root/versions/$version"
install -m 0755 "$src/bridge-launcher" "$root/bridge-launcher"
install -m 0755 "$src/bridge-gpui" "$root/versions/$version/bridge-gpui"
"$root/bridge-launcher" --bridge-shell-init "$version" bridge-gpui

mkdir -p "$data/applications"
cat > "$data/applications/bridge.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Bridge
Comment=Bridge chat and voice
Exec=$exec_path %u
Icon=bridge
Terminal=false
Categories=Network;Chat;InstantMessaging;
MimeType=x-scheme-handler/bridge;
StartupWMClass=bridge
EOF
xdg-mime default bridge.desktop x-scheme-handler/bridge
if command -v update-desktop-database >/dev/null; then update-desktop-database "$data/applications"; fi
echo "installed Bridge $version in $root"
