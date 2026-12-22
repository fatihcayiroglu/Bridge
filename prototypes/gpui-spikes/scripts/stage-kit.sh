#!/usr/bin/env bash
# Stage spike directories into the live-USB kit: D:\bridge-linux-live-kit\spikes\<spike>\
source "$(dirname "$0")/env.sh"
set -e
KIT=${KIT_DIR:-/mnt/d/bridge-linux-live-kit/spikes}
R=/root/gpui-spikes/target/release
mkdir -p "$KIT"
stage() {  # name, files...
  local name=$1; shift
  local d="$KIT/$name"
  rm -rf "$d"; mkdir -p "$d"
  cp "$SPIKES_WIN/kit/common/session-lib.sh" "$d/"
  cp "$SPIKES_WIN/kit/$name/"* "$d/"
  for f in "$@"; do cp -r "$f" "$d/"; done
  sed -i 's/\r$//' "$d"/*.sh "$d"/*.txt
  chmod 755 "$d"/*.sh
  bash -n "$d/run.sh" && echo "$name: run.sh syntax ok"
}
stage gpui-text-field $R/text-field-demo
stage gpui-a11y $R/a11y-demo "$SPIKES_WIN/a11y/atspi_dump.py"
stage native-mediasoup $R/media-join
mkdir -p "$KIT/native-mediasoup/node/bin" "$KIT/native-mediasoup/harness"
cp /root/gpui-spikes/node/bin/node "$KIT/native-mediasoup/node/bin/"
cp /root/gpui-spikes/node/LICENSE "$KIT/native-mediasoup/node/" 2>/dev/null || true
cp "$SPIKES_WIN/media-join/harness/"{package.json,sfu-harness.mjs} "$KIT/native-mediasoup/harness/"
cp -r /root/gpui-spikes/harness/node_modules /root/gpui-spikes/harness/package-lock.json "$KIT/native-mediasoup/harness/"
stage screencast-pipewire $R/screencast-probe
cat > "$KIT/SPIKES-INDEX.txt" <<'TXT'
GPUI capability spikes (staged by the gpui-spikes session). Each directory: run.sh, README.txt,
packages.txt, release binary built in WSL Ubuntu 24.04 (glibc 2.39). run.sh needs KIT_RESULTS and
writes to $KIT_RESULTS/spikes/<name>/. KIT_INTERACTIVE=1 enables the manual parts (IME, Orca,
portal share dialog). Report: docs/p7-p10-offline/GPUI-CAPABILITY-SPIKES.md in the Bridge workspace.
  gpui-text-field      spike 1  text input (IME, Turkish, emoji, RTL)        needs desktop session
  gpui-a11y            spike 2  AccessKit/AT-SPI + Orca script               needs desktop session
  native-mediasoup     spike 3  native client <-> mediasoup 3.31 SFU         headless
  screencast-pipewire  spike 4  portal ScreenCast + PipeWire + system audio  needs desktop session
TXT
( cd "$KIT" && find . -maxdepth 2 -type f ! -path '*/node_modules/*' -printf '%p %s\n' | sort
  echo; du -sh ./*; sha256sum ./*/text-field-demo ./*/a11y-demo ./*/media-join ./*/screencast-probe ) | tee "$SPIKES_WIN/logs/stage-kit-manifest.txt"
