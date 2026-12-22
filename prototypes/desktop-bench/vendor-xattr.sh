#!/usr/bin/env bash
# GPUI 0.2.2 -> gpui_http_client -> zed-async-tar -> xattr 0.2.3 uses libc::ENOATTR, which current libc removed
# for Linux. On Linux ENOATTR is ENODATA. Copy xattr 0.2.3 into gpui-app/vendor/xattr with that one change.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
src=$(ls -d /root/bridge-desktop-bench/cargo/registry/src/*/xattr-0.2.3 | head -1)
dst="$here/gpui-app/vendor/xattr"
rm -rf "$dst"; mkdir -p "$dst"; cp -r "$src/." "$dst/"
sed -i 's/pub const ENOATTR: ::libc::c_int = ::libc::ENOATTR;/pub const ENOATTR: ::libc::c_int = ::libc::ENODATA; \/\/ Bridge bench: ENOATTR == ENODATA on Linux/' "$dst/src/sys/mod.rs"
grep -n "ENOATTR" "$dst/src/sys/mod.rs" | head -3
