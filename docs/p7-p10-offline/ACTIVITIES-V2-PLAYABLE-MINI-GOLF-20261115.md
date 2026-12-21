# Bridge P8 Activities V2 — Mini Golf 3D local playable slice (2026-11-15)

**Status: PLAYABLE LOCAL 2-PERSON DEMO ONLY, FEATURE FLAG OFF; NOT PRODUCTION.**

## User experience implemented

The self-contained `client/staging/bridge-core/activities/demo/mini-golf-playable.html` opens as an offline HTML page. It uses real WebGL terrain/obstacles/cup/balls/flag/aim indicator, responsive HUD, angle and power sliders, shoot/restart controls, score table, winner/tie text and keyboard controls. Two players take turns *on the same computer*.

The demo is generated from the actual `client/staging/bridge-core/activities/mini-golf.ts` deterministic `MiniGolfRound`, not a second physics/score implementation. Rendering and the rules engine are independent. Changes made to the TypeScript core can be rebundled with `node client/staging/bridge-core/activities/demo/build-demo.mjs` (requires locally available `tsc`). No CDN, paid service, telemetry, browser network requests, package install or user credentials are used. The demo should open directly with a browser from `file://` because scripts are inline.

## Run

1. From the output ZIP or the repository, double-click `client/staging/bridge-core/activities/demo/mini-golf-playable.html` in Edge, Chrome or Firefox with WebGL enabled.
2. Use **Angle** and **Power** sliders to aim, then **Vur** to shoot. Two local players alternate turns. Use **Yeniden başlat** to restart.
3. Keyboard outside the range control: Left/Right = change angle; Up/Down = power; Space = shoot. The current game uses one obstacle and one hole. A direct shot into the wall is blocked; aim around it.

## Truthful acceptance status

- Existing in-memory game authority retains its authentication **assumption**: `actorId` must come from the real Bridge server once integrated. The local demo passes turn identity from the local UI, **not** network authentication.
- Existing `ACTIVITIES_V2_PRODUCTION_ENABLED = false`, production activity allowlist and media modules are deliberately untouched.
- Implemented 3D geometry is WebGL, not a screenshot or placeholder; browser output on the user's GPU needs real device verification.
- Only turn-based 2-player local play. No Svelte or Electron production integration, Socket.IO, server-side session/identity, Redis cross-node state, WebRTC, mobile clients, persistence, avatar room visuals, 3D physics friction/bounce, animation, second course, real multiplayer, or platform device tests.
- `MiniGolfRound` uses deterministic bounded displacement and simple obstacle rejection (not realistic full rigid-body physics). This intentionally prevents pretending the full mini-game is finished.
- Security of the local demo is **not** a claim about multiplayer security. Never reuse the browser's `actorId` as authoritative in a network transport.

## Offline checks run

```bash
node --experimental-strip-types --test \
  client/staging/bridge-core/activities/tests/activities.test.mjs \
  client/staging/bridge-core/controller-pass/tests/session.test.mjs
node --test client/staging/bridge-core/activities/demo/tests/mini-golf-demo.test.mjs
tsc -p client/tsconfig.activities-staging.json --noEmit --pretty false
node client/staging/bridge-core/activities/demo/build-demo.mjs
```

Five new tests exercise reproducible build, real WebGL triangle submission using a test double, turn transition, UI control behavior, cap/restart, and missing WebGL handling. They are **not a browser-verified screenshot or hardware acceptance test**.

This session attempted Chromium headless and verified that even a trivial `data:` URL fails to start in the isolated Linux environment. Browser E2E on Windows/macOS or another functioning Chromium environment remains OPEN. Zero claim of completed browser E2E.

## Next stage

- Test on a real Chromium/Edge/Firefox machine, inspect 3D rendering, manually exercise a full turn and confirm it remains playable.
- Build server-authoritative Socket.IO session with real authenticated voice-channel permission checks, replay/rate limits, disconnect cleanup, and cross-node ownership.
- Add one real online two-player E2E scenario with isolated server and permission-revocation negative cases.
- Expand Mini Golf courses and physics (friction / hazard / bounce) and then 3D Social Room.
- Keep the catalog's remaining 9 games as planned, rather than falsely claiming them playable.
- Merge feature patches into the latest 2026-11-15 Claude/Codex integrated branch **only after** verifying its actual tree and reviewing conflicts. The recovery base tree here is older.
