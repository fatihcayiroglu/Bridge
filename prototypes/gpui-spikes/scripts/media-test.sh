#!/usr/bin/env bash
# Spike 3 evidence: real mediasoup 3.31.0 worker (harness) <-> native webrtc-rs client, audio loopback.
source "$(dirname "$0")/env.sh"
out=$SPIKES_WIN/logs/media; mkdir -p $out
export PATH=/root/gpui-spikes/node/bin:$PATH
cp "$SPIKES_WIN/media-join/harness/sfu-harness.mjs" /root/gpui-spikes/harness/
cd /root/gpui-spikes/harness
node sfu-harness.mjs 3901 /tmp/harness-stats.json > /tmp/harness.log 2>&1 &
hp=$!
for i in $(seq 50); do grep -q listening /tmp/harness.log && break; sleep 0.2; done
/root/gpui-spikes/target/release/media-join --url http://127.0.0.1:3901 --channel spike-room --seconds ${SECS:-8} --out $out/media-join-result.json > /tmp/media-join.stdout 2> $out/media-join.stderr.log
rc=$?
kill -TERM $hp; wait $hp 2>/dev/null
cp /tmp/harness.log $out/harness.log; cp /tmp/harness-stats.json $out/harness-stats.json 2>/dev/null
ls -la /root/gpui-spikes/target/release/media-join | awk '{print "binary bytes", $5}'
echo "media-join exit=$rc"
exit $rc
