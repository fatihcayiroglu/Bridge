# Bridge Activities V2 — actual loopback multiplayer increment

Status: `P8 ISOLATED DEVELOPMENT / NOT RELEASED`, base recovered tree
`9b39e0cd909e2c009b8eac98a296ceeff3826ef7`.

## New implementation

- Node HTTP server binding exclusively to `127.0.0.1`; real network roundtrips
  between two browser sessions (Alice and Bob) with host-generated invitation
  bearer capabilities.
- Server invokes the **same validated TypeScript MiniGolfRound** and distributes
  its state; no client-supplied actor, physics, score or turn outcomes.
- Authoritative revision and round-ID checks; replay and stale session rejection;
  reset limited to the host; request size, content type, Host/Origin and CSP.
- Browser client with actual shared WebGL scene and ~800 ms score/turn polling.
  Generated core is compiled from the original TS engine; shared renderer source
  is extracted from the existing local hot-seat demo, not reimplemented.
- Live HTTP tests execute real bound loopback sockets and verify two players.

## Not claimed

- **Not an internet-playable production lobby**. Default loopback means same
  computer/two browser windows only. Invitation keys are not Bridge accounts.
- No Bridge Socket.IO wiring, multi-server game persistence, Redis locks,
  voice/channel authentication, anti-abuse at large scale, mobile testing,
  streaming, or real platform-wide 3D browser acceptance.
- 9 other mini-games and 3D Social Room are still only staged as previously
  reported. P7/P9/P10 acceptance remains open.
- The newer Claude/Codex merged 113-path source was not imported and must be
  reconciled manually before touching production.

See `client/staging/bridge-core/activities/online/README.md` for Windows
instructions, security details and exact tests.
