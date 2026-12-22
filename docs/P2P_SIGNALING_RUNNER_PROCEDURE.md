# P2P signaling-volume measurement: portable runner procedure

- **Status:** P2P signaling-volume risk is **OPEN / BLOCKED**. This procedure is **NOT EXECUTED**.
- **Plan and rationale:** `P2P-SIGNALING-MEASUREMENT-PLAN.md`.
- **Source review 2026-11-07** (integration HEAD `4992d125`): the event names (`server/socket/handlers/voice.ts`), the `'*'` bucket of 200 per 60 s, the throttle log line, the Redis key `bridge:window:socketrl:<userId>:*`, `MAX_VOICE_PEERS` = 25, `TURN_HOST`/`TURN_SECRET`/`FORCE_TURN`, and `page.js`'s `cand` and `iceTransportPolicy` records all match the source. §2a was added. The measurement itself is still not executed.
- **Scope:** this file is the runnable procedure for an external machine. Nothing here may be replaced by a STUN mock, a host-only session or a non-relayed connection presented as relay evidence.

## 1. What is measured (code on this branch)
- **Signaling events:**
  - P2P signaling uses `webrtc:offer`, `webrtc:answer` and `webrtc:ice-candidate` (`server/socket/handlers/voice.ts`).
  - Each locally gathered candidate is one emit (`client/js/webrtc.ts`, `onicecandidate`).
- **Limit:**
  - These events have no per-event limit. They count only in the general per-user bucket `'*'`: 200 per 60 s (`RL_SOCK_EVENT_MAX`/`_WIN`, `server/socket/socketRateLimit.ts`).
  - The dead `voice:signal` key was removed in `211b7575`.
- **Over-limit behaviour:** dropped **silently**. The server logs `[RateLimit] Socket global throttled: user=<id>` (`socketRateLimit.ts`) and sends nothing to the client.
- **Counter storage:** in Redis, the bucket is the sorted set `bridge:window:socketrl:<userId>:*` (`server/lib/redisAdapter.ts`, `slidingWindowCount`). Members are `<ms>:<uuid>` with score = ms, so the key holds a timestamp for every counted event.
- **Room cap:** `MAX_VOICE_PEERS` (default 25).

## 2. Prerequisites (the reasons this is BLOCKED in the cloud container)
| Need | Minimum |
|---|---|
| STUN | reachable over UDP from every client (public, or on a separate routed network) |
| TURN | coturn on a routable address. Bridge configured with `TURN_HOST` and `TURN_SECRET` (`server/lib/turnConfig.ts`, time-limited HMAC credentials) and udp/tcp/tls listeners. `FORCE_TURN=true` for relay-only runs |
| Interfaces | at least one client with 2 NICs and IPv4 + IPv6 |
| Clients | 25 browser instances (Playwright Chromium; 6 per 4 vCPU with video off) or real devices |
| Server | 2 Bridge nodes (`BRIDGE_MULTI_NODE=true`) on one Redis, clients split across nodes |
| Isolation | not the media lab's PostgreSQL/Redis/coturn, and never while MEDIA-11 diagnostics run |
| Clock | NTP on all hosts. Record `chronyc tracking` offsets before and after |

## 2a. Server configuration (production limits, not test limits)
- Start both Bridge nodes with the **production rate-limit defaults**. Do **not** use `scripts/e2e-server.js` or its environment. It raises `RL_SOCK_EVENT_MAX` to 20,000 (and other limits), and a run with that limit cannot show throttling.
- Leave `RL_SOCK_EVENT_MAX` and `RL_SOCK_EVENT_WIN` unset (200 per 60,000 ms).
- Put the startup `limits.effective` and `limits.overridden` log lines of each node in the run header. A run whose `overridden` list names any socket or rate limit is invalid for this measurement.

## 3. Instrumentation (diagnostic only; none ships enabled)
1. **Browsers:**
   - Inject `scripts/medialab/lib/page.js` (Playwright `addInitScript`). It already records every `icecandidate` (`ev:'cand'`, type, protocol) and every ICE and connection state change with `Date.now()`.
   - Inject `scripts/p2p-signaling/socket-tap.js` as well (built 2026-11-07, `3e342488`). It observes the app's sockets through Socket.IO's own `onAny`/`onAnyOutgoing` (client 4.8.3) without wrapping `emit`. It records `{t, dir:'tx'|'rx', event, peer}` for the three event names, plus socket connects and disconnects, and **never** the SDP, candidate strings or tokens (tested against a real Socket.IO server and client). Export `window.__p2pSig.drain()` together with `__ml.events` into `browser-<client>.jsonl`, adding `client` to every line.
1a. **Raw ICE capture (opt-in, controlled runs only):** inject `scripts/p2p-signaling/ice-capture.js` after an init script that sets `window.__bridgeP2pDiag = { rawIce: true, runId: '<run id>' }`. Without that flag it does nothing; nothing in the product sets it.
   - **Why structured, not raw lines:** the original requirement asked for full raw ICE candidate logging. A raw candidate line carries the ICE ufrag (an ICE credential) in its extensions, and SDP carries the ICE password, so raw lines and SDP are never stored. Instead every field a raw line contains is kept, except the ufrag. Measured in Playwright Chromium 1.63: local lines carry `generation`, `ufrag` and `network-cost`, but **no** `network-id`, and the SDP has none either. `networkId` is therefore null in Chromium; it is kept for browsers that provide it. The table below is the exact record format (`window.__p2pRawIce.records`, one JSON object per event, never written to a log):

     | `ev` | Fields | Answers |
     |---|---|---|
     | `pc-created` | `pc`, `iceTransportPolicy` (never `iceServers`) | relay-only runs (P8) |
     | `local-candidate` | `type` (host/srflx/relay/prflx), `protocol`, `address`, `port`, `priority`, `foundation`, `component`, `relatedAddress`, `relatedPort`, `tcpType`, `relayProtocol`, `networkId`, `networkCost`, `url` (STUN/TURN server) | STUN reachability (srflx with a public address), TURN availability (relay), interfaces and IPv4/IPv6 (address family; one host `foundation` per interface base address, which also works for mDNS hosts; `networkCost` distinguishes Wi-Fi/cellular/wired cost classes) |
     | `remote-candidate` | the same fields, parsed from the received line; extensions other than `network-id`/`network-cost` dropped | what the peer offered |
     | `remote-end-of-candidates` | `pc` | remote gathering finished |
     | `gathering-complete` | `pc` | local gathering finished |
     | `gathering-state`, `ice-state`, `connection-state` | `pc`, `state` | ICE and connection transitions; restarts (`disconnected`/`failed` → `checking`) |
     | `candidate-error` | `pc`, `errorCode`, `url` | unreachable STUN/TURN (e.g. 701), wrong TURN credentials (401) |
     | `selected-pair` | `pc`, `reason` (`connected`, `pair-change`, `on-demand`), `state`, `nominated`, `rttMs`, `requestsSent`, `responsesReceived`, `local`/`remote` {`type`, `protocol`, `address`, `port`, `priority`, `relayProtocol`, `networkType`, `url`} | the path actually used: host/srflx/relay, UDP/TCP/TLS, which interface |
     | `selected-pair-change` | `pc` | path changes (network change, ICE restart) |
     | `ice-restart-requested` | `pc` | app-initiated retries (`restartIce()`) |
     | `selected-pair-unavailable` | `pc`, `reason` | `getStats` had no selected pair yet |

   - **Signaling drops, socket reconnects and throttling** come from `socket-tap.js` (`dir`, `event`, `peer`, `socket-connect` with `sid`) and the server logs, not from this capture.
   - **Never records** SDP, the raw candidate line, the ufrag or ICE password, or ICE-server usernames or credentials.
   - **Interfaces under mDNS:** Chromium hides host addresses behind `.local` names unless the page holds a camera or microphone permission. Voice calls do hold one. Where hosts are mDNS, the distinct host foundations still count the interfaces, and srflx/relay addresses carry the public family. The address family of an mDNS host is not visible.
   - **Storage:** drain the records with `window.__p2pRawIce.drain()` and write them with `scripts/p2p-signaling/evidence-store.mjs` (`openEvidenceDir(base, runId).append(...)`, then `.seal()`).
     - The directory is 0700 and files are 0600. It refuses a location inside any Git work tree, an existing run directory, symlinks, and any record carrying SDP, ICE credentials, raw candidate lines, tokens, cookies or ICE-server credentials.
     - `seal()` writes `SHA256SUMS`.
   - **For analysis:** produce the sanitized summary with `node scripts/p2p-signaling/evidence-store.mjs summarize <evidenceDir> > <runDir>/ice-summary.json`. It contains types, protocols, address **classes**, states, the number of distinct host interfaces per address class from host foundations (`localInterfaces`; `localNetworks` from network ids only where a browser exposes them), restart and pair-change counts, and selected-pair types; never an address, port or network id. Raw evidence never leaves the evidence directory and is never committed. Reports quote only the summary.
   - **Verified so far:** in real Chromium on loopback (host candidates only; `e2e/tests/p2p-ice-capture.spec.ts`). This is a test of the capture, not a measurement.
2. **Redis, read-only:** sample once per second for each test user:
   - `ZCOUNT bridge:window:socketrl:<userId>:* <now-60000> +inf`, which is the bucket value.
   - `ZRANGEBYSCORE ... WITHSCORES`, once at the end of each run.
3. **Server logs:** keep the full JSON logs of both nodes. Count `Socket global throttled` lines per user and minute.
4. **Do not change rate-limit code to measure it.**

## 3a. Browser launch configuration
- **Chromium:** Playwright Chromium, headful or `--headless=new`. Use **no** `--force-webrtc-ip-handling-policy`, no `--disable-features=WebRtcHideLocalIpsWithMdns` overrides, and no fieldtrials, so ICE gathering is the shipped default.
- **Media:** `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream` (fake capture is acceptable: this measures signaling, not media).
- **Multi-interface client:** run its browser on the multi-NIC host itself, not through a proxy or a namespace that hides interfaces. Record `ip -o addr` in the run header.
- **Relay-only runs (P8):** server-side `FORCE_TURN=true`. The client's `RTCPeerConnection` config must then show `iceTransportPolicy: "relay"`. `page.js` records it in its `created` event as `cfg.iceTransportPolicy`, without credentials.
- **Real devices (optional):** Chrome/Safari with remote debugging. Capture `chrome://webrtc-internals` dumps per device.

## 3b. Reproducible commands (run on the test host)
```bash
# Redis bucket sampler: one JSONL line per user per second (read-only).
USERS="u1 u2 ..."   # test user ids
while sleep 1; do now=$(date +%s%3N); for u in $USERS; do
  n=$(redis-cli -h "$REDIS_HOST" ZCOUNT "bridge:window:socketrl:$u:*" $((now-60000)) +inf)
  echo "{\"t\":$now,\"user\":\"$u\",\"bucket\":$n}"; done; done >> redis-buckets.jsonl

# Throttle lines per user and minute, from both nodes' JSON logs:
grep -h 'Socket global throttled' node-*.log | sed -E 's/.*"time":"([^"]{16}).*user=([^ "]+).*/\1 \2/' | sort | uniq -c
```
- **Retries and reconnects:** count them from the browser JSONL.
  - ICE restarts: `ev:'ice'` transitions disconnected → checking on an existing `pc`.
  - New peer connections to the same remote after failure: a new `created` with the same peer.
  - Socket reconnects: wrap Socket.IO `connect`/`disconnect` in the init script.
  - Report per user: drops (server throttle lines), ICE restarts, peer-connection recreations, socket reconnects.

## 4. Runs (from the plan)
| Run | Description |
|---|---|
| P1 | 2 peers, STUN only |
| P2 | 2 peers, STUN + TURN (udp/tcp/tls) |
| P3 | 2 peers, as P2 on the multi-NIC IPv4/IPv6 client |
| P4 | 6 peers, sequential joins, then camera toggles |
| P5 | 12 peers, as P4 |
| P6 | 24 present, then the 25th joins; it toggles its camera; then its interface goes down and up (ICE restart) |
| P7 | 25 peers, all join within 10 s |
| P8 | as P6, with `FORCE_TURN=true` (relay only) |

Repeat P6 and P7 three times. Keep every attempt.

## 5. Raw log formats (one JSONL file per browser, per node, plus Redis)
- **Browser:**
  - `{"t":<ms>,"client":"c07","pc":3,"ev":"cand","type":"relay","protocol":"udp"}`
  - `{"t":<ms>,"client":"c07","dir":"tx","event":"webrtc:ice-candidate","peer":"<socketId>"}`
- **Redis:** `{"t":<ms>,"user":"<id>","bucket":<ZCOUNT>}`
- **Node:** the server's own JSON log lines, unmodified.
- **Run header:** Bridge commit, browser version, coturn version, interface list, ICE policy and clock offsets.

## 6. Results to compute
- Candidates per peer connection, by type and protocol.
- Offer, answer and ice-candidate events per user per minute, sent and received.
- The peak bucket value per user, and peak divided by 200.
- Throttled events per user, each matched to its client effect: missing candidate, ICE failure, `restartIce`, reconnect, or a missing remote peer.
- The 25th joiner's events per minute, compared with the 72–96/min estimate.

## 6a. Analysis tool
- `node scripts/p2p-signaling/analyze.mjs <runDir> [--json]` computes §6 and the §7 verdict for one run directory: `run-header.json`, `browser-*.jsonl`, `redis-buckets.jsonl`, `node-*.log`.
- **Verdicts:**
  - **INVALID:** a rate or socket limit is overridden (§2a), or the header lacks `limits.overridden`.
  - **BLOCKED** (external prerequisites not proven by the run's own evidence):
    - no `ice-summary.json` (raw capture not enabled);
    - no server-reflexive candidate with a **public** address (STUN not reachable from outside);
    - P2/P3/P8 without a relay candidate;
    - P8 without `iceTransportPolicy: "relay"` on every peer connection, or with any selected pair not relayed;
    - P3 without 2 interfaces and IPv4 + IPv6, both in the header and in non-mDNS candidates;
    - P6–P8 with fewer than 25 clients;
    - fewer than two Bridge node logs;
    - no Redis bucket samples for every test user;
    - no `testUserIds`;
    - no signaling records.
  - **FAIL:** any throttle line, or a peak above 200 together with a client effect.
  - **REVIEW:** a peak above 200 without a client effect.
  - **PASS:** only P6–P8 within the bucket, with the margin.
  - **OBSERVED:** P1–P5 otherwise.
- **Drops:** each client's `socket-connect` record carries its socket id. A signaling event sent to socket P but never received by the client owning P counts as dropped (`clientEffects.signalingDropped`); events to unknown sockets are reported separately.
- **Limitation:** peer-connection recreation is not derivable from `page.js` (its `created` event has no peer). ICE failures and restarts and socket reconnects are reported.
- The tool's tests use **synthetic** fixtures. They prove the tool, not Bridge's signaling volume. **No measurement has been made.**

## 7. Acceptance criteria
- **PASS (risk not established):** in P6–P8 (all repeats), no user's bucket exceeds 200 within 60 s, and no `Socket global throttled` line appears during joins or renegotiation. Record the measured margin.
- **FAIL (defect established):** any throttled signaling event during P1–P8, or a peak above 200 with a client-side effect.
  - Then, and only then, add a bounded per-user P2P bucket, distributed and fail-closed like `'sfu:*'` (`90c90a5b`), sized from the measured peak.
  - It needs regression tests that fail first: two sockets of one user share the bucket; over-limit events are refused with `error:ratelimit`; the general bucket no longer counts these events; `socket-rate-limit-keys.test.ts` still passes.
- **BLOCKED:** missing reachable TURN, multi-NIC client, or 25 clients. Never substitute a host-only or mocked run.
