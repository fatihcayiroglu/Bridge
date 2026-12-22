#!/usr/bin/env bash
# Build the native Linux GPU validation kit in WSL (Ubuntu 24.04, the same release as the live USB) and write it
# to D:\bridge-linux-live-kit. The spikes/ folder there belongs to the GPUI spike work and is left as it is.
# usage: pack-kit.sh   (after build-linux.sh has built the Rust prototypes)
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
src=/root/bridge-desktop-bench
dest=/mnt/d/bridge-linux-live-kit
stage=$(mktemp -d /root/kit-stage.XXXX)
node_dir=/root/.cache/bridge-codex-media11.gf7UH6TL/node-v24.20.0-linux-x64
trap 'rm -rf "$stage"' EXIT

echo "== uinput helper (static)"
mkdir -p "$stage/bench/bin" "$stage/bench/target/release"
gcc -O2 -Wall -Wextra -static -o "$stage/bench/bin/uinput-keys" "$here/uinput-keys/uinput-keys.c"

echo "== benchmark payload"
cp "$src"/target/release/bench-{gpui,gpui-chat,tauri,iced,slint} "$stage/bench/target/release/"
cp -a "$src/electron-linux" "$src/fixture" "$src/web" "$stage/bench/"
mkdir -p "$stage/bench/electron-app"; cp "$here"/electron/{main.js,preload.js,package.json} "$stage/bench/electron-app/" 2>/dev/null || cp "$here"/electron/* "$stage/bench/electron-app/"
tar -C "$stage/bench" -czf "$stage/bench.tgz" .
tar -C "$node_dir/.." -czf "$stage/node.tgz" "$(basename "$node_dir")"

echo "== runtime packages (from the libraries the binaries link)"
{
  echo "# test tools"
  echo "mesa-utils vulkan-tools mesa-vulkan-drivers xdotool x11-xserver-utils rsync fonts-noto-color-emoji pciutils"
  echo "# libraries linked by the benchmark binaries (ldd + dpkg -S on Ubuntu 24.04)"
  # Libraries Electron ships in its own folder belong to no package and are skipped.
  for b in "$stage"/bench/target/release/bench-* "$stage/bench/electron-linux/electron"; do ldd "$b"; done \
    | awk '/=> \//{print $3}' | sort -u | while read -r lib; do
        [[ $lib == "$stage"* ]] && continue
        dpkg -S "$lib" 2>/dev/null || dpkg -S "$(realpath "$lib")" 2>/dev/null || dpkg -S "${lib/#\/lib/\/usr\/lib}" 2>/dev/null || echo "UNOWNED: $lib" >&2
      done | cut -d: -f1 | sort -u | tr '\n' ' '
  echo
} > "$stage/packages.txt"
cat "$stage/packages.txt"

echo "== scripts"
mkdir -p "$stage/native"
cp "$here"/native/{run-kit.sh,sampler.sh,gen-configs.mjs,summarize-native.mjs} "$stage/native/"
cp "$here"/native/run-kit.sh "$stage/run-kit.sh"
cp "$here"/{run-benchmark-linux.mjs,summarize-chat.mjs,summarize-long.mjs} "$stage/"
cp "$here"/native/START-HERE.md "$stage/"

mkdir -p "$dest/spikes" "$dest/results"
for f in bench.tgz node.tgz packages.txt run-kit.sh run-benchmark-linux.mjs summarize-chat.mjs summarize-long.mjs START-HERE.md; do cp "$stage/$f" "$dest/$f"; done
rm -rf "$dest/native"; cp -r "$stage/native" "$dest/native"
(cd "$dest" && find . -path ./results -prune -o -name SHA256SUMS.txt -prune -o -type f -print | sort | xargs sha256sum > "$stage/sums" && mv "$stage/sums" SHA256SUMS.txt)
du -sh "$dest"; ls -la "$dest"
