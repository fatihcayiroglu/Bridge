# P7–P10 continuation — requirement ledger (branch `feat/p7-p10-continuation`)

Started 2026-12-21 from `origin/sync/bridge-20261220` @ `cc0f90ca`, in a separate worktree. `main`,
`sync/bridge-20261220` and `lab/mediasoup-326-baseline` are untouched; no mediasoup, tar, SFU, RTP/RTCP,
congestion-control or MEDIA-11 threshold change is made on this branch.

Vocabulary: `NOT_STARTED` · `IN_PROGRESS` · `IMPLEMENTED_UNVERIFIED` · `VERIFIED` (tests/real run on this
branch, evidence linked) · `BLOCKED` · `ACCEPTED` (never set here: needs owner acceptance evidence).
`NOT_AUDITED` means this session has not re-read the code for that row, so the authoritative state is
the register named in the row, not this file.

## Activities V2 (§5, §6) — audited this session

| Requirement | Status | Evidence / gap |
|---|---|---|
| Ten original 3D mini-games with real rules, physics, scoring, win, restart | `VERIFIED` (lab) | `ACTIVITIES-V2-ARCADE-20261221.md`; `tests/games.test.mjs` |
| Server-authoritative state, anti-cheat input validation, replay + rate limits | `VERIFIED` (lab) | `games/match.ts`; `online/arcade/tests/arcade-http.test.mjs` |
| Lobbies, matchmaking by lobby list, reconnect/disconnect, forfeit | `VERIFIED` (lab) | same; Chromium rejoin observed |
| Shared WebGL rendering, camera, minimap, keyboard/mouse/touch controls | `VERIFIED` for Mini Football in Chromium; `IMPLEMENTED_UNVERIFIED` in a real browser for the other nine (draw contract tested) | — |
| Social-world portals → games | `VERIFIED` (lab) | `tests/world-map.test.mjs`; social client allowlist |
| 16-user shared room / match | `VERIFIED` on one host, loopback | `arcade-http.test.mjs` (16 seats, one match); social room core caps at 16 |
| Four districts preserved | `VERIFIED` | existing world-map tests unchanged and passing |
| Avatar customization and animation | `VERIFIED` (lab) in the native client's social world; the web games still have a colour per seat | `rust/bridge-game-core/src/avatar.rs`; `prototypes/gpui-client/app/tests/live_world.rs` |
| Proper Bridge authorization replacing loopback invitations | `VERIFIED` (lab) for the social world and the matches behind its portals; the web arcade still uses invitations | `server/socket/handlers/social-world.ts`, `server/lib/social-world/game-host.ts`; `server/tests/social-world.test.ts` |
| Moderation / abuse prevention (report, kick, mute) | `VERIFIED` (lab): report, removal and local hiding in the social world; removal also ends the seat in a match | same; audit log `WORLD_REPORT`, `WORLD_REMOVE` |
| Accessibility | `IN_PROGRESS` | labelled controls, focus rings, `aria-live` HUD; no screen-reader or colour-contrast audit |
| Mobile controls on a physical device | `BLOCKED` | needs a device; on-screen pad exists |
| Production enablement | `BLOCKED` | owner acceptance; flag stays `false` |

## Native architecture follow-up (owner's added requirement, 2026-12-21)

| Requirement | Status |
|---|---|
| Keep TypeScript/WebGL working; separate rules / physics / rendering / networking / UI | `VERIFIED`: rules in `games/*.ts`, scene contract in `scene.ts`, renderer in `online/arcade/renderer.mjs`, transport in `routes.mjs` |
| Platform-independent game state and protocol contracts | `IN_PROGRESS` (next batch) |
| Shared Rust game-core, wgpu/Rapier evaluation, GPUI 3D prototype, WASM sharing | `IN_PROGRESS`: `rust/bridge-game-core` has all ten games with TypeScript parity (28/28 replay tests plus catalog and dispatch tests); `prototypes/gpui-arcade` plays all ten natively; wgpu renderer `bridge-gpu3d` matches the CPU reference (≤0.124% edge pixels) and runs twice as fast on lavapipe, but no hardware GPU has been measured; Rapier evaluated and not adopted (would break bit-parity with the TypeScript server); WASM not started. See [GPUI-ROADMAP-AUDIT-20261222.md](GPUI-ROADMAP-AUDIT-20261222.md) |

## Controller Pass (§7)

| Requirement | Status |
|---|---|
| Existing staged session core (`client/staging/bridge-core/controller-pass/`) | `VERIFIED` (contract only, TypeScript): 18/18 on 2026-12-22; audited in [GPUI-ROADMAP-AUDIT-20261222.md](GPUI-ROADMAP-AUDIT-20261222.md) |
| Rust permission and session state machine (`rust/bridge-controller-pass`) | `VERIFIED` (trace parity with the TypeScript core, 273 scenarios) on 2026-12-22 |
| Authenticated server signaling (`server/socket/handlers/controller-pass.ts`) | `IN_PROGRESS`: default off; unit-tested, plus one ad hoc two-node Redis run with a minimal server; used by the native client |
| End-to-end encrypted input through the media server (`rust/bridge-controller-pass/src/e2e.rs`, `server/socket/handlers/controller-pass-input.ts`, `bridge-voice/src/control.rs`) | `IN_PROGRESS`: delivery, revocation, expiry and leaving verified against a real Bridge server and mediasoup 3.34.0 on loopback; not in CI |
| Native input adapter (`rust/bridge-game-input`) | `IN_PROGRESS`: verified with real test windows on Windows and X11; Wayland and macOS refused; no real game yet |
| Host and controller screens (`prototypes/gpui-client/app/src/control/`) | `IN_PROGRESS`: tested with linked clients, GPUI and one live run into a real X11 window; not yet used by two people in a real game |
| Physical-device acceptance | `BLOCKED`: physical devices required |

## P7 (§3), P8 (§4), P9 (§8), P10 (§9)

`NOT_AUDITED` this session. The authoritative registers are `docs/P7_CLOSURE_REGISTER.md`,
`docs/P7_OWNER_DECISION_REGISTER.md`, `docs/p7-p10-offline/IMPLEMENTATION-REGISTER.md`,
`P7-STATUS.md`, `P8-STATUS.md`, `P9-STATUS.md`, `P10-STATUS.md` and
`REQUIREMENTS-MATRIX-P8-P10.md`. No row there changes status because of this branch.

## CI

Pushes to `feat/**` start no workflow (`quality-gate.yml` runs on `main`, `develop`, `p7/**` and PRs;
evidence workflows are PR/dispatch-only, with per-ref concurrency groups). This branch therefore consumes
no CI and has no CI evidence until a PR is opened or a workflow is dispatched.
