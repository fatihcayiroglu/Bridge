#!/usr/bin/env bash
# Removes what install-user.sh installed and the versions Bridge added since. Accounts, drafts and
# settings ($XDG_DATA_HOME/bridge-gpui, the keyring) stay.
set -euo pipefail
data=${XDG_DATA_HOME:-$HOME/.local/share}
root=$data/bridge
[[ -x $root/bridge-launcher ]] || { echo "Bridge is not installed in $root" >&2; exit 1; }
"$root/bridge-launcher" --bridge-shell-remove
rm -f "$root/bridge-launcher" "$data/applications/bridge.desktop" \
  "$data/icons/hicolor/256x256/apps/bridge.png"
rmdir "$root"
if command -v update-desktop-database >/dev/null; then update-desktop-database "$data/applications"; fi
echo "removed Bridge from $root"
