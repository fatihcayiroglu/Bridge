# P8–P10 open architecture decisions — options, security implications, recommendation

Written 2026-11-25 (Claude) from the v23 source. **Nothing here is an approval.** Each section names the decision
owner and what can (and does) continue without the decision. Recommendations are engineering advice only.

---

## 1. Game SDK transport (P8-06 / X-P8-D)

How does a game on the user's machine talk to Bridge (presence, party, voice state)?

| Option | How | Security implications | Cost |
|---|---|---|---|
| A. Local WebSocket/HTTP server in the desktop app (loopback, e.g. 127.0.0.1:random) | Game SDK connects to a port the Electron app opens | Any local process, and any web page via DNS-rebinding or `fetch('http://127.0.0.1:…')`, can reach it unless every request is authenticated and Origin/Host are pinned. Port discovery leaks that Bridge is installed. This is the classic attack surface of game-chat RPC servers. | Medium |
| B. Named pipe / Unix domain socket owned by the desktop app | Game SDK opens `\\.\pipe\bridge-sdk-<user>` / `$XDG_RUNTIME_DIR/bridge-sdk` | Not reachable from web pages; OS ACLs restrict to the same user. Other same-user processes can still connect, so the app must still require a per-game grant (consent + token). | Medium; native code per OS |
| C. Server-side only: game backend → Bridge public API with OAuth | No local channel; the game's server calls Bridge on behalf of a user who authorised it | No local attack surface. Requires the OAuth/bot scopes that exist (`lib/botScopes.ts`) plus a new `game.presence` scope. Cannot carry low-latency positional voice data. | Low (reuses public API) |
| D. Deep links only (`bridge://`) | Game opens links to join a party/voice channel | Minimal surface; no data flows from game to Bridge; cannot do presence or positions. | Very low |

**Recommendation:** **C now, B later.** C delivers permissioned presence and party joins with the existing
OAuth/consent model and no local listener; B is the only option fit for positional voice and is the right native
channel once desktop packaging (WASM/Electron decisions) settles. **Reject A** (web-reachable local server).
The staged protocol (`client/staging/bridge-core/gaming/game-sdk-protocol.ts`) is transport-agnostic and fits both.
**Continuing without a decision:** in-Bridge spatial voice (below), user-set game activity (done), protocol contracts.

## 2. Gaming overlay (P8-05)

| Option | Security / anti-cheat implications |
|---|---|
| A. DLL injection / graphics hooking (D3D/Vulkan present hooks) | Flagged or banned by kernel anti-cheats (Vanguard, EAC, BattlEye); crash risk inside the game; highest attack surface. |
| B. Separate always-on-top transparent window (Electron `BrowserWindow`, click-through) | No injection; works with anti-cheat; does not show over exclusive-fullscreen games (only borderless). Must never capture game frames. |
| C. No overlay; OS notifications + second-screen/mobile companion | Zero risk; weakest UX. |

**Recommendation:** **B**, borderless-only, click-through by default, opt-in per game, no screen capture. Never A.
Needs the owner's scope decision because it is a new desktop surface.

## 3. Advanced codecs and hardware acceleration (P8-03 / P8-04 / X-P8-C)

Current state (v23): mediasoup 3.31.0 router offers VP8, VP9 (profile-id 2 only) and H264; a client codec plan exists
behind `bridge:media:codec-negotiation` (off); the server keeps a requested SVC mode.

| Option | Implications |
|---|---|
| A. Add VP9 profile-id 0 and AV1 to the router codec list | Server config change → must re-run MEDIA-11 and the browser matrix; AV1 software encoding is CPU-heavy, so the client must keep the power-efficient gate (already implemented). |
| B. Keep router list; enable the client plan for screen share only (VP9 L1T3 where profile 2 is shared) | Lowest risk; benefits few browsers because profile 2 is rare. |
| C. Status quo (VP8 simulcast) | Proven; no SVC. |

**Recommendation:** **A, staged**: add VP9 profile 0 first (widest support), measure with MEDIA-11 + CPU numbers,
then AV1 behind the same flag. Owner approval needed per the "do not change the proven media stack" rule.

## 4. WASM plugin packaging (P8-08)

Options: (A) ship `.wasm` + manifest uploaded by server admins; (B) curated marketplace only; (C) both with
signing. Security: unsigned admin uploads are code execution inside a sandbox whose limits are tested but whose
supply chain is not. **Recommendation:** C — signature (ed25519, key pinned per instance) required, marketplace
curated; `BRIDGE_WASM_PLUGINS` stays off by default until signing exists.

## 5. Transport evolution (P8-01 QUIC/WebTransport)

Options: (A) WebTransport via an HTTP/3 server in front of Node; (B) keep Socket.IO/WebSocket, improve resume;
(C) WebRTC data channels for latency-sensitive game data. Security: A adds a new protocol stack and certificate
requirements; downgrade protection already exists in the dormant negotiation module. **Recommendation:** B now, C
for game data (reuses the existing mediasoup/DTLS stack), A only with measured reconnect gains.

## 6. High availability: Redis and PostgreSQL (P9)

| Layer | Options | Recommendation |
|---|---|---|
| Redis | Sentinel (failover, single writer) vs. Cluster (sharding) vs. managed | **Sentinel**: the app relies on single-writer semantics and fencing (097); Cluster's cross-slot limits would break multi-key scripts. Fences already refuse a stale owner after failover. |
| PostgreSQL | Streaming replica + Patroni vs. managed HA vs. logical replication | **Streaming replica + Patroni** (or managed equivalent); reads stay on the primary until read-your-writes paths are audited. |
| Region (N7) | one writable region per record vs. multi-primary | **One writable region per record** (already the brief's recommendation); multi-primary conflicts with fencing. |

Paid infrastructure is not provisioned without approval; everything above can be exercised locally (the
multinode lab already runs PostgreSQL + Redis + several app nodes).

## 7. Discovery weights (N9) and AI moderation retention (N6)

* **N9:** options (A) fixed published weights, (B) per-instance admin weights, (C) learned ranking. Learned ranking
  needs interaction data retention, which raises privacy obligations. **Recommendation:** A with the existing
  explanation surface; revisit only with measured data and an approved retention policy.
* **N6:** keep moderation inputs only as long as the report lives; **never** send private or encrypted content to a
  model (`moderationProvider` already refuses encrypted content).

## 8. End-to-end encryption (D6)

Options: (A) no E2EE, truthful capability statements (current); (B) MLS (RFC 9420) for DMs/groups;
(C) Signal-protocol-style pairwise for DMs only. Security: B/C remove server-side moderation and search for those
conversations and need key backup and device verification UX; doing it partially is worse than not claiming it.
**Recommendation:** A until a reviewed design exists; if pursued, B (MLS) scoped to DMs first. Integrity checks
(SHA-256 on uploads) are **not** encryption and are never described as such.

## 9. Owner decisions for the November 28 continuation

These recommendations are pending. N1 already preserves both the frozen and expanded scopes. ADR-0014 retains Electron while the isolated architecture evaluation proceeds.

| Decision | Recommended option | Security and privacy implications | Implementation consequence | Requirement IDs affected |
|---|---|---|---|---|
| D6 E2EE | Retain the current capability statements. Review MLS for DMs before changing the contract. | Requires key/device verification, recovery and a policy for abuse reports, retention and searchable data. | No encryption claim for resumable transfer or relay. Application ownership and file integrity work can proceed. | P7 B4, P8-09, P8-10, X-P8-G, X-P8-H |
| N7 regions and HA | One write region per record, PostgreSQL streaming failover and Redis Sentinel. Set regional RPO/RTO before acceptance. | Preserves fencing and provides a clear residency rule. Operator access, failover placement and replicas must obey it. | Local single-region failover can proceed. Cross-region routing, recovery targets and production topology remain pending. | P9-01, P9-02, P9-03, P9-05, X-P9-A, X-P9-B, X-P9-C, X-P9-D, X-P9-F |
| N9 discovery ranking | Publish fixed weights after measuring quality. Keep the existing user-selected sorts and factual search-match explanations. | Avoids collecting behavioral ranking inputs. Protect listings and eligibility from popularity manipulation. | Ranking activation, recommendation evaluation and personalization controls remain pending. | P10-01, X-P10-A |
| N6 moderation retention | Keep evidence lifetime tied to reports and let human reviewers handle disputed and high-impact outcomes. | Maintains a clear erasure boundary. Access to private and encrypted content requires an explicit policy. | Decide thresholds, approved reviewers/providers, erasure precedence and review evidence. | P7 B5, X-P10-E, X-P10-H |
| Community Memory consent and retention | Start with scoped opt-in communities, permission checks at retrieval and revocation/deletion propagation. Review private indexing separately. | Retention and provenance need consistent access checks through index builds, reads and erasure. | The existing semantic search can be hardened independently. New Memory indexing, storage and onboarding need policy approval. | P10-03, X-P10-D, X-P10-E |
| Game SDK transport | Review an HTTPS backend integration with consent and short-lived scopes. Evaluate local IPC separately for latency-sensitive positions. | Existing local candidate revokes grants on account changes and uses per-account quotas. Third-party clients need a credential lifecycle review. | Pilot the default-off candidate in a controlled lab. OAuth client registration, published transport contract and game position integration remain pending. | P8-06, X-P8-D, X-P10-I |
| Gaming overlay | Separate transparent click-through window with per-installation opt-in and borderless-mode acceptance. | Rendering stays outside game processes and exposes only the active voice roster to the overlay. | Verify real Windows/macOS game sessions and compositor restrictions before public activation. | P8-05, X-P8-D, X-P8-I |
| WASM signing and packaging | Signed manifests and binaries with instance-pinned author keys and curated distribution. | Publisher verification complements capability revocation and bounded runtime execution. | Define artifact format, key rotation, revocation and inventory before accepting uploads or marketplace distribution. | P8-08, X-P8-F, X-P10-I |
| N4, N15, N17 developer APIs | Plan a versioned webhook signature transition and review bot-token expiry/rotation separately. Keep parity and rate limit checks in the acceptance gate. | Authenticated delivery identifiers and bounded credential lifetimes shrink replay and credential-use windows. | Update version contracts and interoperability fixtures before changing live sender or bot behavior. | X-P8-F, X-P10-I |
| Payment activation | Implement provider-neutral entitlements with explicit issuer authority before reviewing payment activation. | Payments introduce financial data, dispute handling and authorization requirements. | Payment collection, provider provisioning and value transfer need explicit approval. | P10-05, X-P10-F |
| QUIC and HTTP/3 | Improve WebSocket recovery first and consider an HTTP/3 edge experiment against measured reconnect targets. | New transport needs compatible certificate, proxy, downgrade and fallback policies. | Keep the current protocol. Prototype only on an isolated endpoint with comparable loss and handover tests. | P8-01, P8-02, X-P8-A, X-P9-H |
| Desktop and mobile platform changes | Retain Electron/Svelte 5 and current mobile shell. Evaluate equivalent prototypes in isolation before any migration. | Keep system permissions, sandboxing, credentials and native media controls intact. | Measure equivalent features on real platforms. Prioritize official packages and selected hardware/compositors per the Linux matrix. | P8-03, P8-04, P8-05, X-P8-I, X-P8-J, P9-07, X-P9-H |
| D8 portability depth | Keep the conservative metadata scope until scope and consent for identity/history/file transfers are approved. | Prevents a migration from restoring restricted or expiring content without authority. | Offline conversion experiments can progress with synthetic metadata. Bridge writes and external interoperability need separate validation. | P7 C2–C4, P8-11, X-P8-H, X-P10-I |
