native-mediasoup — Spike 3: native (non-browser) client for Bridge's mediasoup SFU
================================================================================
media-join (Rust): Socket.IO client for Bridge's sfu:* protocol + webrtc-rs 0.17.3 PeerConnections
mapped onto mediasoup WebRtcTransports the way mediasoup-client does it. It joins a room, creates a
send transport, produces a 440 Hz Opus tone, creates a recv transport, consumes its own producer
back through the SFU, decodes the Opus and checks the tone frequency.

harness/ : sfu-harness.mjs = signalling-compatible stand-in for server/socket/handlers/mediasoup,
  same mediasoup version (3.31.0, prebuilt Linux worker in node_modules), same router codecs and
  transport options as server/socket/handlers/mediasoup/config.ts. No auth/DB/permissions.
node/bin/node : Node.js v22.21.1 (official linux-x64 build) to run the harness offline.

run.sh (root, no desktop needed):
  case loopback-127 : harness listening on 127.0.0.1
  case lan-ip       : harness listening on the machine's LAN address (real NIC path)
  optional          : BRIDGE_URL=https://... BRIDGE_TOKEN=<jwt> BRIDGE_CHANNEL=<voice channel id>
                      [BRIDGE_SERVER_ID=<server id>] ./run.sh   -> also joins the real Bridge server
                      (loopback through the production SFU; nothing is stored).
Results: $KIT_RESULTS/spikes/native-mediasoup/
  *-result.json        client view: step timings, RTP packets sent/received, decoded tone
  *-harness-stats.json mediasoup producer/consumer stats (server-side ground truth)
  *-harness.log, *-client.log, run.log (PASS/FAIL lines), system-info.txt
PASS = more than 100 RTP packets came back through the SFU and decode to 400..480 Hz.
