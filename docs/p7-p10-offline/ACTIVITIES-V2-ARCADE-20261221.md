# Activities V2 — ten-game arcade (2026-12-21)

**Branch:** `feat/p7-p10-continuation` (base `origin/sync/bridge-20261220` @ `cc0f90ca`).
**Status: loopback lab, not released.** `ACTIVITIES_V2_PRODUCTION_ENABLED` stays `false`; nothing in
`server/` or the production client imports this code. Supersedes the per-game status table in
`ACTIVITIES-V2-IMPLEMENTATION-20261115.md` (nine games were "catalog definition only").

## What exists now

All ten catalogue games have an original, server-authoritative rules engine with real physics, a
3D scene, multiplayer lobbies and tests. They share one infrastructure rather than ten copies:

| Layer | File | Responsibility |
|---|---|---|
| Kit | `activities/games/kit.ts` | Deterministic math, seeded RNG (Mulberry32), circle/box/segment collision, strict input parsing |
| Match host | `activities/games/match.ts` | Lobby → playing → finished → restart; host-only start; per-seat membership generations; monotonic input sequence (replay protection); per-seat token-bucket rate limit; fixed 20 Hz step with bounded catch-up; disconnect detection, reconnect grace and forfeit; per-viewer filtered snapshots; `Arcade` registry with capacity cap and garbage collection |
| Scene contract | `activities/games/scene.ts` | Render-agnostic primitives (box / ball / cyl) + focus + HUD text. Static geometry stays in code and is never sent over the network |
| Games | `activities/games/{golf,pool,tower,kart,parkour,football,hideseek,dodgeball,escape,lastone}.ts` | Rules, physics, view filtering, scene builder |
| HTTP adapter | `activities/online/arcade/routes.mjs` | `/api/arcade/*`: create/join/start/restart/leave/heartbeat/input/state + NDJSON fetch stream |
| Renderer | `activities/online/arcade/renderer.mjs` | One WebGL renderer for all ten games: lit meshes, orbit camera, 2D minimap, `dispose()` |
| Client | `activities/online/arcade/client.js`, `index.html` | Lobby browser, keyboard / mouse-drag camera / on-screen touch controls, aim, drop and interact panels, reconnect on stream loss, `aria-live` HUD |

| Game | Rules and physics actually implemented |
|---|---|
| Mini Golf 3D | 3 original holes; rolling friction, wall rebounds, slope zones, lip-out speed, 8-stroke cap; turn order; lowest total wins |
| 8-Ball Pool 3D | 16-ball rack (8 centred, mixed back corners); sub-stepped elastic collisions, cushions, 6 pockets; open table → group assignment; fouls (scratch, no contact, wrong first contact, no rail); ball-in-hand with validated placement; eight on break re-spotted; early/fouled eight loses |
| Tower Chaos 3D | Crane position from the server clock (clients only press "drop"); falling blocks; centre-of-mass stability check over every level; misses and collapses cost lives; 8 s auto-drop prevents stalling |
| Mini Kart Racing | Original 10-point circuit; throttle/brake/drag, speed-scaled steering, grip/drift, off-track cap, barrier rebound, kart collisions; ordered checkpoints (shortcuts never count); 3-s countdown; 3 laps; finishing order |
| Parkour Party | 14-platform original course; gravity, jump edge-trigger, landing on crossed tops, moving platforms carry runners, side walls, fall respawn at last checkpoint; podium |
| Mini Football | Team assignment, player/ball physics, dribble by contact, kick reach + cooldown, open goal mouths, goals, kickoff reset, 3-min clock, draw handling |
| Hide & Seek 3D | Walled garden maze; seeker frozen in hide phase; tag needs range **and** line of sight; tagged hiders join seekers. **Anti-wallhack:** a viewer only receives players that are teammates or in line of sight within range |
| Dodgeball Arena | Split court (centre line enforced), pick-up, server-computed throws (sub-stepped, no tunnelling), hits eliminate, brace-to-catch eliminates the thrower |
| Escape Room 3D | Cooperative two rooms; three private digit notes and a private lever-pattern painting (clues visible only to the examiner); range-checked interactions; keypad with team-wide wrong-code cooldown; levers + two simultaneous pressure plates open the exit |
| Last One Standing | 10×10 crumbling grid; crack → drop timers; jump over gaps; shove with cooldown; standing on a hole eliminates; last survivor wins |

Social world: all ten arcade portals now launch. Mini Golf keeps its original two-player lab (`/`);
the other nine return exactly `/arcade/#game=<id>`, and the social client refuses any other shape.

## Identity in this lab

The lab still uses process-local bearer invitations (`alice`, `bob`, `guest3…guestN`, N ≤ 16). Guests
can reach **only** `/api/arcade/*`. **This is not Bridge authorization.** Before any production
integration the actor must come from the Bridge session, membership from channel/server ACLs, and
revocation from account/role changes (see "Not done").

## Evidence (this machine, Windows 11, Node 26.13.0)

| Check | Result |
|---|---|
| Full staging suite (`activities` + `controller-pass`, `--experimental-strip-types`) | **146/146 pass** (baseline before this batch: 124/124) |
| `tsc -p client/tsconfig.activities-staging.json --noEmit` (TypeScript from `server/node_modules`) | clean, strict |
| `tests/games.test.mjs` | 18 tests: each game's rules, physics and win conditions; malformed input rejected for all ten; match-host lifecycle; 16-player match |
| `online/arcade/tests/arcade-http.test.mjs` | 4 tests over real loopback HTTP: **16 authenticated seats in one shared match** with streamed snapshots; 401/403/409/429 paths, identity smuggling, stale generation, replay, superhuman input, non-member blindness; static allowlist; WebGL draw contract for all ten scenes |
| Real Chromium (Claude desktop browser pane) | Two tabs (Alice, Bob) created/joined/started Mini Football; WebGL scene, HUD and minimap rendered; page reload → **Rejoin** with a new generation; keyboard movement reached the server and moved the avatar. Two bugs found and fixed: `hidden` panels overridden by CSS, and quick key taps lost between input samples |

## Not done

- Bridge account/channel authorization, durable revocation, moderation hooks (report/kick from a match), multi-node state.
- Only Mini Football was exercised by hand in a real browser; the other nine are verified by unit, HTTP and draw-contract tests only. No physical mobile device, no screen-reader pass.
- Visual fidelity is deliberately simple (primitive meshes, one light): original but not art-directed. No audio.
- No client-side prediction/interpolation: rendering follows server snapshots (≤ 20 Hz).
- 16 users validated on one host over loopback, not across a network.
- CI: pushes to `feat/**` trigger no workflow, so this batch has no CI evidence.
