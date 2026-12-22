# GPUI / P7–P10 roadmap audit against the code (2026-12-22)

Branch `feat/p7-p10-continuation` @ `104e49ba` (plus `main` @ `9888c236` for the security and CI
PRs). Every row below was checked against the source, not against a README or a status file.
Vocabulary as in [`REQUIREMENT-LEDGER-20261221.md`](REQUIREMENT-LEDGER-20261221.md).

The gpui-client README's "Known gaps" list is **stale**: edits, deletes, reactions, attachments,
DMs, voice and screen share are all wired in the client now (rows below). It is corrected in the
same change as this audit.

## GPUI desktop client (`prototypes/gpui-client`)

| Area | Status | Evidence in code | Gap |
|---|---|---|---|
| Channels: history, virtual list, send, outbox with durable queue and replay | `VERIFIED` | `app/src/outbox.rs`, `state.rs`; `tests/outbox_tests.rs` (9), `outbox_kill.rs` (6), `ui_tests.rs` (13) | — |
| DMs and group conversations, inbox, read state | `VERIFIED` | `messaging::Cmd::{LoadInbox, OpenDm, CreateGroup, JoinConv, LoadConv, MarkConvRead, SendConv}`; `tests/messaging_tests.rs` (20) | — |
| Reactions, edit, delete | `IMPLEMENTED_UNVERIFIED` live | `messaging::Cmd::{React{target: ReactTarget}, Edit, Delete}`; unit tests only | live run against a server |
| Threads | `IMPLEMENTED_UNVERIFIED` live | `Cmd::{OpenThread, LoadThread, LeaveThread, ThreadReply}`, `backend.rs` `thread_open` | live run |
| Attachments (upload, fetch, save) | `IMPLEMENTED_UNVERIFIED` live | `Cmd::{UploadAndSend, FetchAttachment, SaveAttachment}`, `upload_sessions.rs` | live run |
| Encrypted drafts, durable across restart | `VERIFIED` | `drafts.rs`; `tests/durable_drafts.rs`, `ui_tests::typed_draft_is_restored_after_an_app_restart` | README still says "in memory": stale |
| Search, notifications, moderation, invites, deep links | `IMPLEMENTED_UNVERIFIED` live | `search/`, `notifications/`, `moderation/`, `Command::UseInvite`, `shell/src/deeplink.rs` (99 tests) | live run |
| Voice (join/leave, devices, PTT, talk key) | `IMPLEMENTED_UNVERIFIED` here | `bridge-voice/src/session.rs`, `devices.rs`, `shell/src/ptt.rs`; live tests `live_voice`, `device_voice` need a server and devices | acceptance run (needs devices) |
| Camera and screen share (VP8, PipeWire portal, Windows VP8 behind a feature) | `IMPLEMENTED_UNVERIFIED` here | `bridge-voice/src/video/*`; live tests `live_video`, `live_screen_pipewire` | acceptance run; MEDIA-11 stays open |
| Chess, Draw Together, Watch Together, Canvas | `IMPLEMENTED_UNVERIFIED` live | `Command::{Chess*, Draw*, Watch*, Canvas*}`, `chess_ui.rs`, `draw_ui.rs`; `live_chess`, `live_draw_watch` | live run |
| Accessibility (AccessKit: UIA / AT-SPI / NSAccessibility) | `IN_PROGRESS` | `app/src/a11y.rs`; `ui_tests::accessibility_tree_reflects_state_and_maps_actions` | step-up dialog not in the tree; NVDA/Orca/VoiceOver runs `BLOCKED` (needs the screen readers) |
| i18n | `IMPLEMENTED_UNVERIFIED` | `app/src/i18n/catalog.rs` | completeness check against the web catalog |
| Window state, single instance, global hotkeys, tray | `IMPLEMENTED_UNVERIFIED` | `shell/src/{window_state,single_instance,global_hotkeys}.rs`, `tray/{native,sni}.rs` | per-OS run |
| Automatic updates (signed manifest, staged hash-checked download, atomic switch, rollback) | `IMPLEMENTED_UNVERIFIED` | `shell/src/update/*`, `bin/bridge-update-sign.rs`; procedure `GPUI-UPDATE-SIGNING.md` | signed release run `BLOCKED` (owner keys) |
| Installers (Linux desktop entry, WiX MSI, macOS bundle) | `IMPLEMENTED_UNVERIFIED` | `shell/packaging/*` | signed builds `BLOCKED` (certificates) |
| **Sign-in screen** (username + masked password in the app) | `IMPLEMENTED_UNVERIFIED` live (was `NOT_STARTED` at audit time) | `ui.rs` `sign_in_view`, `state::SignIn`, `backend::authenticate`; startup credentials still sign in by themselves; `ui_tests::sign_in_form_and_two_factor_step_drive_the_backend`, 5 reducer tests | live run against a server; the form is not in the accessibility tree yet |
| **Two-factor second step** | `IMPLEMENTED_UNVERIFIED` live (was `NOT_STARTED` at audit time): `Api::two_factor_check` with hermetic tests; rejected code keeps the challenge, expired one returns to the password. Before: | `bridge-net` returns `LoginOutcome::TwoFactorRequired`; `backend.rs` turns it into a login failure. Server contract: `POST /api/v1/login` → `202 {requiresTwoFactor, tempToken}`, then `POST /api/v1/2fa/check {tempToken, code}` (TOTP or backup code) | next batch |
| **Password masking** | `IMPLEMENTED_UNVERIFIED` on screen (PR #760; cherry-picked here) | `TextField` had no masked mode; the step-up password dialog drew the password in clear, allowed copy/cut and published it to PRIMARY on Linux | `security/gpui-masked-password` |
| Native 3D rendering in the client | `IN_PROGRESS`: the GPU renderer works in the standalone arcade; not in `prototypes/gpui-client` yet; **no hardware GPU measured** | `prototypes/gpui-arcade` runs all ten games (`--game`, G to switch) through `bridge_game_core::games::Game`. `prototypes/gpui-arcade/gpu3d` (`bridge-gpu3d`, wgpu 30: Vulkan, Metal, DX12, GLES) draws the scene contract with the same meshes, view-projection, model matrix and flat Lambert term as `bridge-soft3d`, renders offscreen and reads frames back as RGBA8 for GPUI's `RenderImage` (GPUI 0.2.2 cannot share a GPU texture with an element). `gpu3d/tests/parity.rs`: GPU and CPU frames of every game agree except at edges, at most 0.124% of pixels, on Vulkan and on GL. WSLg window, Last One Standing with 16 players at 800×500: wgpu on lavapipe 59.1 fps / 4.71 ms per frame, soft3d 29.7 fps / 15.24 ms. `--renderer auto` (default) uses wgpu on any adapter and falls back to soft3d without one or after a GPU error. Rapier was evaluated and **not adopted** for the games: their physics must stay bit-identical to the TypeScript server (golden-vector parity), and a different physics engine on one side would break that. | A hardware adapter run: under WSL every backend resolves to llvmpipe (software), Dozen exposes no Vulkan adapter, and Mesa's d3d12 GL driver crashes (SIGSEGV after a dropped `dxgkrnl` escape) before the first frame. Native Windows/macOS/Linux runs need Smart App Control lifted for unsigned builds, a Mac, or the native Linux kit (`D:\bridge-linux-live-kit`). Embedding the renderer in `gpui-client`. |

## Activities V2 and native games

| Requirement | Status | Evidence | Gap |
|---|---|---|---|
| Ten mini-games, TypeScript, server-authoritative | `VERIFIED` (lab) | `client/staging/bridge-core/activities/games/*.ts`; ledger rows unchanged | — |
| Shared Rust game core | `DONE` for rules and physics (ledger said `NOT_STARTED`: stale); not yet the authority in any server or client | `rust/bridge-game-core`: all ten games ported in full from `games/*.ts` (Last One Standing, Hide & Seek, Mini Football, Dodgeball Arena, Escape Room, Mini Golf, Parkour Party, 8-Ball Pool, Tower Chaos, Mini Kart Racing): rules, physics, input validation and rejection codes, results, views and scenes. `tests/parity.rs` replays TypeScript input logs per game and compares state frame by frame (28/28; positions within 1e-7, most bit-identical). `kit` carries V8's own `Math.hypot`, `sin`, `cos`, `atan2` (fdlibm): the platform libm differs in the last bit for 3–14% of inputs and Pool's collisions amplify that. Vectors regenerate byte for byte from `games/tools/gen-rust-vectors.mjs`. | Wire the Rust core into the native client (gpui-arcade draws Last One Standing only) and, as an option, the server (today `online/arcade` runs the TypeScript modules); `js_sin`/`js_cos` fall back to libm above 2^19·π/2 (no game input comes close); Kart colour order uses byte order where TypeScript uses `localeCompare` (equal for ids like `p0`…`p7`) |
| GPUI 3D prototype | `IMPLEMENTED_UNVERIFIED` | `prototypes/gpui-arcade` (Last One Standing, local bots, keyboard) | other games; networking (by design out of scope) |
| WASM sharing of the Rust core with the web | `NOT_STARTED` | — | — |

## Controller Pass (§7)

| Requirement | Status | Evidence | Gap |
|---|---|---|---|
| Host-side permission state machine | `VERIFIED` (contract) | `client/staging/bridge-core/controller-pass/session.ts`; `tests/session.test.mjs` 18/18 on Node 26 (2026-12-22) | — |
| Rust port for the native client | `VERIFIED` (trace parity) | `rust/bridge-controller-pass`: `tests/parity.rs` replays 273 TypeScript traces (the 18 contract cases, 5 edge cases, 250 fixed-seed fuzz mixes; 15,756 steps, 539 accepted packets) and matches every result, error message, status and input release; 5 of 5 seeded rule mutations caught; fmt, Clippy `-D warnings` and tests clean (2026-12-22) | decides only; the adapter must re-check the foreground process at injection |
| Server signaling: authentication, consent, one grant per host | `IN_PROGRESS` | `server/socket/handlers/controller-pass.ts`, off unless `CONTROLLER_PASS_ENABLED=true`; `server/tests/controller-pass-signaling.test.ts` 25/25 with fake sockets and the in-memory store; 6 of 6 seeded rule mutations caught; one ad hoc live run of the handler on two server processes joined by Redis with real Socket.IO clients passed (cross-node request, concurrent grants, leave, viewer and host disconnect) (2026-12-22) | the live run used a minimal server, not Bridge's own login and voice join, and is not in CI; no client uses it |
| End-to-end encrypted input session | `VERIFIED` (unit) | `rust/bridge-controller-pass/src/e2e.rs`: X25519 with a commitment, HKDF bound to channel, both users and sockets, request, grant and recorded expiry, AES-256-GCM, six-digit code both users must confirm; host gate, replay, rate, revoke and emergency stop on encrypted frames; `tests/e2e.rs` 15/15, 14 of 14 seeded mutations caught (2026-12-22) | Bridge has no verified identity keys, so a server that swaps keys is caught only if the two people compare the code; not externally reviewed |
| Input transport through the media server (mediasoup 3.34.0) | `IN_PROGRESS` | `server/socket/handlers/controller-pass-input.ts` and `prototypes/gpui-client/bridge-voice/src/control.rs`: one data-only transport per party and grant, controller to host only, no direct-connection fallback. `tests/live_control.rs` against the real server (login, voice join, PostgreSQL, Redis, mediasoup worker): 100/100 encrypted events accepted in order (p50 2.4 ms, p95 3.0 ms), then no frame crossed after revoke, expiry or the host leaving; disabling each cutoff in the server makes it fail at that step. Server rules: `server/tests/controller-pass-input.test.ts` 24/24, 8 of 8 mutations caught (2026-12-22) | the live run is loopback on one machine, both clients in one process, and is not in CI; UDP only |
| Native input adapter | `IN_PROGRESS`: Windows and X11 work; Wayland and macOS have none and are refused | `rust/bridge-game-input`: foreground process re-checked immediately before each event, clicks only inside the game's client area, no presses while the host holds Ctrl/Alt/system key, held input released on every end, focus loss, 1.5 s of silence and drop. `tests/rules.rs` 16/16 on encrypted frames with a fake OS; `tests/x11.rs` injects into real windows on Xvfb; `tests/windows.rs` injects into real windows on a Windows Server 2025 runner, elevated window refused ([run](https://github.com/fatihcayiroglu/Bridge/actions/runs/51087058923)); 16 of 16 seeded mutations caught (2026-12-22) | test windows, not games; no window manager in the X11 tests; no anti-cheat, UAC-prompt or real lock-screen run; the client repeats held keys every 400 ms |
| Host and controller screens | `IN_PROGRESS` | `prototypes/gpui-client/app/src/control/` and `control_ui.rs`: ask, approve one program for 1, 3 or 5 minutes, compare the code, pause, revoke, emergency stop (Ctrl+Alt+S, also while a game grabs the keyboard; without a working stop key nothing is approved), input pad, screen-reader nodes, ten languages. 21 session tests with two linked clients, 5 panel tests and 7 GPUI tests; 19 of 20 seeded mutations caught, the last one is covered by a second guard. `control/live_tests.rs` (run by hand) on the real server and media server into a real X11 window: 40/40 key events, p50 6 ms, max 9 ms; revoke, the real stop key and ending the share each ended it (2026-12-22) | not tried by people, in a real game or on two machines; the panel was tested but not looked at on a screen; the live test is not in CI; no system notification when a request arrives during a fullscreen game; pointer movement works like a trackpad (GPUI has no pointer lock) and keys go by letter, not position; translations other than Turkish and English not reviewed |
| Physical-device acceptance | `BLOCKED` | needs devices | — |

## CI

| Requirement | Status | Evidence |
|---|---|---|
| Rust/GPUI formatting, compilation, Clippy (`-D warnings`) and tests in CI | `IN_PROGRESS` (PR) | branch `ci/rust-gpui`: `.github/workflows/rust-gpui.yml` for `rust/` and `prototypes/gpui-client`; before it no CI job built Rust |
| Not covered by that workflow | — | `gpui-spikes` (only its vendored GPUI and the `bridge-text-field` crate the client uses through a path dependency), `gpui-arcade`, `desktop-bench`; Windows and macOS builds of the client |

## Next, in order

1. ~~Sign-in screen with a masked password field and the two-factor step~~ done on this branch, pending a live run.
2. Rust ports of the remaining seven games, each behind golden-vector parity, then their native
   scenes in `gpui-arcade`.
3. Controller Pass: ~~Rust port of the host state machine~~ done (trace parity); server signaling
   done (default off); encrypted input through the media server done, native input on Windows and X11 done,
   host and controller screens built; next a trial between two people in a real game.
