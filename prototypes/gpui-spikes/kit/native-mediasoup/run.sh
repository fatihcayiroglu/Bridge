#!/usr/bin/env bash
# Native mediasoup client spike (spike 3) — native Linux run. Root. No desktop needed. See README.txt.
source "$(dirname "$0")/session-lib.sh"
init_out native-mediasoup
# Run from local disk/RAM: loading node + node_modules from a USB stick or network mount is slow.
RUN=$(mktemp -d /tmp/native-mediasoup-XXXX)
cp -r "$SPIKE_DIR/node" "$SPIKE_DIR/harness" "$SPIKE_DIR/media-join" "$RUN/"
NODE="$RUN/node/bin/node"; BIN="$RUN/media-join"; HARNESS="$RUN/harness"
chmod 755 "$NODE" "$BIN" "$HARNESS/node_modules/mediasoup/worker/out/Release/mediasoup-worker" 2>/dev/null
{ uname -a; lsb_release -ds 2>/dev/null; ip -4 -o addr show | awk '{print $2, $4}'; } > "$OUT/system-info.txt" 2>&1

verdict() {
  python3 - "$1" <<'PY' | tee -a "$OUT/run.log"
import json, sys
r = json.load(open(sys.argv[1]))
d = r.get("detail", {}); lb = d.get("loopback", {}); op = lb.get("opus") or {}
ok = r.get("ok") and lb.get("rtp_packets_received", 0) > 100 and 400 < (op.get("estimated_frequency_hz") or 0) < 480
print(("PASS" if ok else "FAIL"), "steps_ms=", {k: round(v) for k, v in r.get("steps_ms", {}).items()},
      "rx_packets=", lb.get("rtp_packets_received"), "freq=", op.get("estimated_frequency_hz"), "err=", d.get("error"))
PY
}

run_case() {  # name listen_ip port
  local name=$1 ip=$2 port=$3
  log "case $name: harness on $ip:$port"
  ( cd "$HARNESS" && MEDIASOUP_LISTEN_IP=$ip exec "$NODE" sfu-harness.mjs "$port" "$OUT/$name-harness-stats.json" > "$OUT/$name-harness.log" 2>&1 ) &
  local hp=$!
  for i in $(seq 600); do
    grep -q listening "$OUT/$name-harness.log" 2>/dev/null && break
    kill -0 $hp 2>/dev/null || { log "harness exited early"; break; }
    sleep 0.2
  done
  "$BIN" --url "http://127.0.0.1:$port" --channel spike-room --seconds 8 --out "$OUT/$name-result.json" > /dev/null 2> "$OUT/$name-client.log"
  log "case $name: media-join exit=$?"
  kill -TERM $hp 2>/dev/null; wait $hp 2>/dev/null
  verdict "$OUT/$name-result.json"
}

run_case loopback-127 127.0.0.1 3901
LAN_IP=$(ip -4 -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
if [ -n "$LAN_IP" ]; then run_case lan-ip "$LAN_IP" 3902; else log "no LAN address; lan-ip case skipped"; fi

# Optional: the real Bridge server (needs network + an account token + a voice channel id).
if [ -n "${BRIDGE_URL:-}" ] && [ -n "${BRIDGE_TOKEN:-}" ] && [ -n "${BRIDGE_CHANNEL:-}" ]; then
  log "real server: $BRIDGE_URL channel $BRIDGE_CHANNEL"
  "$BIN" --url "$BRIDGE_URL" --token "$BRIDGE_TOKEN" --channel "$BRIDGE_CHANNEL" ${BRIDGE_SERVER_ID:+--server-id "$BRIDGE_SERVER_ID"} \
    --seconds 8 --out "$OUT/real-server-result.json" > /dev/null 2> "$OUT/real-server-client.log"
  log "real server exit=$?"
  verdict "$OUT/real-server-result.json"
else
  log "real-server case skipped (set BRIDGE_URL, BRIDGE_TOKEN, BRIDGE_CHANNEL[, BRIDGE_SERVER_ID])"
fi
rm -rf "$RUN"
log "done -> $OUT"
