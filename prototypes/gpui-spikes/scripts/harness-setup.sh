#!/usr/bin/env bash
# Install the SFU harness (mediasoup 3.31.0 prebuilt worker + socket.io 4.8.3) into /root/gpui-spikes/harness
source "$(dirname "$0")/env.sh"
export PATH=/root/gpui-spikes/node/bin:$PATH
mkdir -p /root/gpui-spikes/harness
cp "$SPIKES_WIN/media-join/harness/"{package.json,sfu-harness.mjs} /root/gpui-spikes/harness/
cd /root/gpui-spikes/harness && npm install --no-audit --no-fund 2>&1 | tail -20
ls node_modules/mediasoup/worker/out/Release/ 2>/dev/null || find node_modules/mediasoup -name 'mediasoup-worker*' | head
sha256sum $(find node_modules/mediasoup -name 'mediasoup-worker' -type f | head -1)
