# Bridge Mini Golf 3D — isolated two-browser online lab (not released)

This is a **loopback-only** experimental web server that runs the **same**
`MiniGolfRound` deterministic TypeScript core and **same** WebGL renderer as the
previous local 3D demo. Its HTTP requests are real, with server authority over
turns, position, scores, and replay prevention.

## Run on Windows (PowerShell 5.1 or later)

In the extracted Bridge source directory, with Node.js 20+ installed:

```powershell
node .\client\staging\bridge-core\activities\online\server.mjs
```

The console prints separate **ALICE** and **BOB** invitation URLs. Open each in
its own Chrome or Edge window **on the same computer**, play alternating turns.

Stop the server with `Ctrl+C`. The port is automatically chosen from available
loopback ports. **No internet, AWS, GitHub, Claude or third-party service** is
required. It is not designed to work across two computers or over public internet.

This uses bundled generated ESM core/renderer modules; no `npm install` or
`tsc` is required just to play the shipped version.

To regenerate both `generated/` files from the canonical TypeScript game logic
and the existing local WebGL renderer, run `node .../online/build-online.mjs`;
this regeneration step **does** require `tsc` in PATH.

## Security and lifecycle

- The loopback listener binds to `127.0.0.1`, not `0.0.0.0`.
- Two independent 256-bit bearer capabilities are minted with Node crypto when
  the demo starts; invitation tokens are carried in URL **fragments**, not HTTP
  request targets or logs. **Treat the links as secrets**.
- Each call must send a valid `Authorization: Bearer ...` header. User identity
  is resolved on the server; the client cannot set actor, ball or score.
- The server validates Host and Origin, uses restrictive browser headers,
  rejects invalid shot payloads, checks the expected round ID/version, and
  only allows player Alice to reset the round.
- Restart generates a fresh round ID to reject requests from older rounds.
- Browser polling updates the two clients every ~800 ms. No live WebRTC,
  Socket.IO, voice channel, Redis or horizontal failover is present.
- The invitations are **demo capabilities, not real Bridge authentication**.
  There is no account revocation or moderation. Do not make this publicly
  accessible through a port-forward, reverse proxy or tunnel.
- Server state is in memory: process stop loses the match. No persistent data
  and no raw input/keystroke collection.

## Tests

```bash
node --test client/staging/bridge-core/activities/online/tests/online.test.mjs
node --experimental-strip-types --test \
  client/staging/bridge-core/activities/tests/activities.test.mjs \
  client/staging/bridge-core/controller-pass/tests/session.test.mjs \
  client/staging/bridge-core/activities/demo/tests/mini-golf-demo.test.mjs \
  client/staging/bridge-core/activities/online/tests/online.test.mjs
tsc -p client/tsconfig.activities-staging.json --noEmit
```

Tests prove actual loopback HTTP authorization, state consistency, replay
and origin rejections. **Real browser input/rendering and remote-device
multiplayer are not certified by these tests.**

## Bridge integration (future)

Keep `ACTIVITIES_V2_PRODUCTION_ENABLED = false` until P7 acceptance and review.
Real integration must replace demo capabilities with existing Bridge user,
channel, session and socket authorization; require explicit per-channel game
permissions and membership; handle disconnect/reconnect, replay, multi-node
fencing, durability and safe rollouts; and run real Chromium / platform E2E.
Do **not** route Controller Pass native input through the game HTTP bearer.

## New in V5: 3D Social Room (same loopback server)

The same `node .../online/server.mjs` command now also prints **SOCIAL ROOM 3D**
invitation links for Alice and Bob. Open those links in two separate browser windows
on the same computer. Use **Join**, then **W/A/S/D**, arrow keys, or on-screen
movement controls. The 3D scene includes a floor, a stage, lounge furniture,
and separate avatar colors. The other browser receives the positions through
real loopback HTTP polling. Use **Leave** to revoke the current room membership.
The two clients can also follow the in-page Mini Golf link using their original
laboratory invitation.

- The social room uses the **existing** `SocialRoom` TypeScript authority core;
  the generated `social-room.mjs` is deterministically compiled from it.
- A user identity is mapped from the server-issued bearer invitation only.
  The client cannot control another user's avatar by providing a user ID.
- Membership grants change on leave/rejoin, preventing delayed previous-session
  movement packets from being applied to the new membership.
- The server enforces bounded coordinates, monotonic input sequence, at least
  50 ms between accepted updates, and a maximum of 4 world units/second.
- The underlying core allows up to 16 people, but the standalone demo
  intentionally issues invitations for only **two** participants.
- Renderer source: `online/social/renderer.mjs`; generated authoritative core:
  `online/generated/social-room.mjs`.
- This demo has no production Bridge identity, live channels, moderation, voice,
  persistence, WebRTC, WAN support or multi-node failover. **Never expose this
  loopback-only HTTP server to the public Internet.**
- The real Chromium WebGL visual check is still **NOT VERIFIED** in the current
  Linux test environment due to a Chromium graphics startup timeout. WebGL
  draw-call contract tests and mock-DOM UI tests pass; they are not a substitute
  for browser-based visual testing on Windows/macOS.

### Social room verification

```bash
node --test client/staging/bridge-core/activities/online/social/tests/*.test.mjs
```

## V6: four-district expanded social world (isolated demonstration)

The V5 single 32×32 floor has been replaced **in the loopback demo only** by
four contiguous, visually distinct 32×32 districts on a shared 64×64 X/Z map:

| District | World coordinates | Visual content |
| --- | --- | --- |
| Merkez Meydan | x -16..16, z -16..16 | fountain, stage and lights |
| Yeşil Park | x 16..48, z -16..16 | trees, garden and benches |
| Oyun Salonu | x -16..16, z 16..48 | arcade cabinets and decorative portal |
| Etkinlik Meydanı | x 16..48, z 16..48 | event stage and lamps |

Cross from district to district **by walking** with the existing keys or
on-screen movement buttons. Camera follows your avatar; the UI displays a
4-quadrant minimap, district name and your position. Mini Golf remains reachable
through the explicit link; **the portal artwork is not an executable game portal**.

The server constructs `SocialRoom(...,{expandedWorld:true})`. Production and
legacy rooms remain in the old bounded mode. New geography and zone assignment
come from the canonical TypeScript `world-map.ts`; the offline build generates
`generated/world-map.mjs`, imported by server and WebGL renderer. The server
rejects out-of-bounds coordinates, unauthorized inputs, speed hacks and replay;
zone identity is always calculated from the accepted position.

`SocialRoom.snapshotFor(userId)` filters avatars farther than 28 world units,
while reporting the real total occupant count. Renderer likewise omits distant
static decoration and nonlocal avatars. These are **small prototype interest
filters**, not a distributed streaming/LOD engine. Furniture is decorative;
collision, waypoint navigation, animation, accessible 2D fallback, world asset
streaming and real voice proximity are still missing.

Verification in this increment uses Node unit tests, actual loopback HTTP
requests, mocked DOM tests, mocked WebGL draw calls and strict TypeScript.
Real pixel-level Chromium verification remains NOT VERIFIED in this environment.

The loopback-only deployment and bearer-invitation limitations described above
remain in force. Do NOT expose this server over a tunnel or public reverse proxy.

## V7 — Collision and game portals (isolated laboratory)

The four-district demo now enforces server-authoritative swept avatar collision
against shared static obstacles. To access the arcade's ten game portals, walk
through the world; only the Mini Golf portal is functional in the local demo.
The other nine gates are intentionally labelled as planned. The social renderer
also displays basic direction and stride derived from validated avatar positions.
These additions do not turn the lab into a public multiplayer Bridge service.

Run: `node server.mjs` in this directory after `node build-online.mjs`
(or use the already compiled files in the standalone demo ZIP). Both URLs
remain local-only, and only the issuing process holds the invitation tokens.

## V8 — Session presence and safe reconnection (isolated laboratory)

The four-district social room now has server-side membership presence leases. After
15 seconds of no accepted movement or verified heartbeat, an avatar is removed
and its membership generation is revoked. The social client renews active
memberships every 3 seconds with `POST /api/room/heartbeat`, separate from
read-only room-state polling. If disconnected, it locks input and portal
controls until the server is reachable; expired membership **requires an
explicit Join**, and receives a new generation. Reusing the old generation
is rejected.

`SocialRoom.expireInactive()` and `SocialRoom.heartbeat()` are TypeScript
source-of-truth APIs and compile deterministically to the generated ESM demo.
No Bridge account, session cookie, remote server, privileged input or voice
integration is added. Do NOT expose the lab through a public port forward.

Tests: `client/staging/bridge-core/activities/tests/presence.test.mjs`,
`online/social/tests/room-http.test.mjs`, and
`online/social/tests/room-client.test.mjs`.

## V9 — Private party invitations and host-controlled access (isolated laboratory)

The **social room only** can now be switched between Open and Private by an
active, authenticated host. The web UI exposes a private-room toggle, guest
join request, host Approve/Deny, and Kick buttons. The lobby is visible to an
invited guest, but a guest waiting for approval receives neither live avatar
coordinates nor actual occupant count.

- The server derives host/guest identity solely from its two process-local
  randomly minted bearer capabilities; client-provided actor fields are rejected.
- Enabling Private immediately ejects a previously joined guest and revokes the
  guest membership generation. Old movement/heartbeat/portal commands fail.
- An authenticated guest must request access while the host is joined. A request
  expires after 60 s; a host approval expires after 30 s and is consumed on
  successful join. Denial and a 2 s cooldown prevent repeated request spam.
- After a Kick, the guest cannot rejoin until the host approves a new request.
- In Private mode, host leave or presence expiration ejects the guest and clears
  pending or approved invitations. Rejoining does NOT restore access grants.
- The owner must prove a valid live membership generation to change privacy,
  approve/deny, or revoke a guest.
- V9 applies only to the standalone **127.0.0.1** Activities laboratory. Mini Golf
  matchmaking remains independent. All invitations are demo-only capabilities,
  **not** real Bridge friends, channels or session authentication.
- Do not expose this laboratory over WAN, tunneling or a reverse proxy. Production
  implementation requires integration with Bridge real accounts, blocks/friends,
  server/channel ACLs, durable revocation, cross-node coordination and real E2E.
- Browser DOM tests use a mocked environment; real Chromium/WebGL pixel acceptance
  remains NOT VERIFIED on the present Linux host.

Run the complete staging test suite from repository root:

```bash
node --experimental-strip-types --test $(find client/staging/bridge-core/activities client/staging/bridge-core/controller-pass -name '*.test.mjs' | sort)
tsc -p client/tsconfig.activities-staging.json --noEmit
```

## V10 — Ten-game arcade (isolated laboratory, 2026-12-21)

`node server.mjs [port] [seats]` now also prints **ARCADE** links for Alice, Bob and
`guest3…guestN` (`seats` 2–16, default 4; guests can use only the arcade). Open each link in its own
window on this computer, choose a game, **Create lobby**, let the others **Join**, and the host
presses **Start**. All ten games are playable; every social-world portal now opens its game.

Rules, physics and scenes live in `../games/*.ts` and are compiled by `build-online.mjs` into
`generated/games/*.mjs`, shared by the server (authority) and the browser (rendering only).
Details, evidence and gaps: `docs/p7-p10-offline/ACTIVITIES-V2-ARCADE-20261221.md`.

```bash
node --experimental-strip-types --test client/staging/bridge-core/activities/tests/games.test.mjs
node --test client/staging/bridge-core/activities/online/arcade/tests/arcade-http.test.mjs
```
