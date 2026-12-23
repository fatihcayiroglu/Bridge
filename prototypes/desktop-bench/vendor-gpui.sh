#!/usr/bin/env bash
# WSLg's compositor offers xdg_wm_base v1; GPUI 0.2.2 requires 2..=5 and panics (UnsupportedVersion).
# v1 provides every request GPUI sends; later versions only add events. Vendor GPUI with the range widened.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
src=$(ls -d /root/bridge-desktop-bench/cargo/registry/src/*/gpui-0.2.2 | head -1)
dst="$here/gpui-app/vendor/gpui"
rm -rf "$dst"; mkdir -p "$dst"; cp -r "$src/." "$dst/"
f="$dst/src/platform/linux/wayland/client.rs"
grep -q 'wm_base: globals.bind(&qh, 2..=5, ()).unwrap(),' "$f"
sed -i 's|wm_base: globals.bind(&qh, 2..=5, ()).unwrap(),|wm_base: globals.bind(\&qh, 1..=5, ()).unwrap(), // Bridge bench: WSLg offers v1 only|' "$f"
grep -n "Bridge bench" "$f"
# taffy 0.9.2 takes grid 1.0.1 (GHSA-38c5-483c-4qqp); see README.md, "Dependencies since the measurements".
sed -i '/^\[dependencies.taffy\]/,/^$/s/version = "=0.9.0"/version = "=0.9.2"/' "$dst/Cargo.toml"
grep -q '^version = "=0.9.2"' "$dst/Cargo.toml"
