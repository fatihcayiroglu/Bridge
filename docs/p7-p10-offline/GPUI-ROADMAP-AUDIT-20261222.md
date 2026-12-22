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
| Native 3D rendering in the client | `NOT_STARTED` in the client | `prototypes/gpui-arcade` renders Last One Standing with `bridge-soft3d` (CPU rasteriser) in a standalone GPUI window | GPU path (wgpu) and embedding in the client |

## Activities V2 and native games

| Requirement | Status | Evidence | Gap |
|---|---|---|---|
| Ten mini-games, TypeScript, server-authoritative | `VERIFIED` (lab) | `client/staging/bridge-core/activities/games/*.ts`; ledger rows unchanged | — |
| Shared Rust game core | `IN_PROGRESS` (ledger said `NOT_STARTED`: stale) | `rust/bridge-game-core`: kit, scene contract, protocol, Last One Standing (full), Hide & Seek (full: rules, anti-wallhack view, scene; 4 seeded runs covering both endings), Mini Football (full: physics, kicks, goals, kickoffs, clock, HUD; 4 matches to full time incl. a draw), Dodgeball Arena (full: pick-ups, sub-stepped throws, hits, catches, both draws; 5 runs plus a scripted catch), Escape Room (full: private clues, keypad with cooldown, levers, plates, both doors; replays TypeScript's input log incl. every rejection code; new `Intent::Interact`), Mini Golf (full: three holes, slopes, rebounds, cup capture, stroke limit, turns, leaving; replays the input log incl. wrong_turn and ball_in_motion), Parkour Party (full: gravity, jumps, moving platforms that carry runners, landings, side walls, falls and respawns, checkpoints, podium and grace period, ranking; replayed input log), 8-Ball Pool (full: rack, sub-stepped physics, cushions, pockets, fouls, groups, the eight, ball in hand and its placement checks, a player leaving; replayed input log with every rejection code), Tower Chaos stability rule, Mini Kart track; parity vectors `vectors/*.json`, `tests/parity.rs` (26/26). `kit` carries V8's own `Math.hypot`, `sin`, `cos`, `atan2` (fdlibm), bit-identical on 200k inputs each, since the platform libm differs in the last bit for 3–14% of inputs and Pool's collisions amplify that. `js_round`, `js_to_fixed` and `js_hypot` reproduce `Math.round`, `toFixed` and V8's `Math.hypot` bit for bit | Kart and Tower rules beyond the ported parts |
| GPUI 3D prototype | `IMPLEMENTED_UNVERIFIED` | `prototypes/gpui-arcade` (Last One Standing, local bots, keyboard) | other games; networking (by design out of scope) |
| WASM sharing of the Rust core with the web | `NOT_STARTED` | — | — |

## Controller Pass (§7)

| Requirement | Status | Evidence | Gap |
|---|---|---|---|
| Host-side permission state machine | `VERIFIED` (contract) | `client/staging/bridge-core/controller-pass/session.ts`; `tests/session.test.mjs` 18/18 on Node 26 (2026-12-22) | TypeScript only; no Rust port for the native client |
| Signaling auth, DataChannel transport, native input adapter, host UI | `NOT_STARTED` | README items 1–5 | — |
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
3. Controller Pass: Rust port of the host state machine (same 18 contract cases), then the server
   signaling and DataChannel transport.
