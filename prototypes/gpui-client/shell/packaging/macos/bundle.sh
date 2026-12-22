#!/usr/bin/env bash
# Assembles Bridge.app: the launcher, and the version it installs in Application Support when it is
# first opened. Signing and notarization follow (docs/p7-p10-offline/GPUI-UPDATE-SIGNING.md): the
# version in Resources first, then the bundle.
#
# usage: bundle.sh <version> <dir containing bridge-launcher and bridge-gpui> <Bridge.app>
set -euo pipefail
version=${1:?version}
src=${2:?source dir}
app=${3:?bundle}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "bad version: $version" >&2; exit 2; }
[[ ! -e $app ]] || { echo "already there: $app" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
contents=$app/Contents
mkdir -p "$contents/MacOS" "$contents/Resources/versions/$version"
install -m 0755 "$src/bridge-launcher" "$contents/MacOS/bridge-launcher"
install -m 0755 "$src/bridge-gpui" "$contents/Resources/versions/$version/bridge-gpui"
# The system knows only numbers here.
sed "s/@VERSION@/${version%%-*}/" "$here/Info.plist" > "$contents/Info.plist"
plutil -lint "$contents/Info.plist"
sips -s format icns "$here/../../assets/icon.png" --out "$contents/Resources/Bridge.icns" >/dev/null
echo "made $app"
