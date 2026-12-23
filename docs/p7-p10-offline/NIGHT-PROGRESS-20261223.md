# Progress of the autonomous night, 2026-12-22 to 23

Kept while the work goes on, so that it can be taken up at any commit. Start: `e65b7d5a` on
`feat/p7-p10-continuation`. Laboratory evidence unless stated: headless GPUI tests and a real
server on one Linux machine (WSL), no physical devices.

| Commit | What | Evidence |
| --- | --- | --- |
| `010fe857` | Message report and edit history answered 404 where every client calls them; mounted | `message-item-mount-contract.test.ts`, live run |
| `3379d8a2` | Native client reports messages; report queue readable; audit entry ids no longer lost | live run on a real server |
| `be9b39c0` | Parallel builds of the online games wiped each other (Quality Gate 51162077360) | 4 runs in a row, 65 of 65 |
| `c2584bc4` | grid 1.0.1 in the GPUI benchmark (GHSA-38c5-483c-4qqp); measured commit still named | `cargo check --locked` |
| `c89e3245` | Buttons for keyboard and assistive technology; hard-coded texts translated; lost focus recovered; password prompt drawn whichever panel is open | 519 client tests |
| `ab6f7d7b` | The two source contracts follow the served route | release-integrity tests, 196 of 196 on a clean copy |
| `f354c6f8` | Roles, AutoMod and community panels could read no answer of a real server, giving a role went to a route that does not exist, changing one sent null; fixed | hermetic contract test, `the_panels_work_on_a_real_server` (roles, AutoMod stopping a message, preferences, watch words, both exports, kick, invite link) |
| `67bcc9c8`, `e358c5f3` | About 100 notices and errors of the client in ten languages; Windows and macOS jobs for the client in CI | 519 client tests; first CI run: see below |
| `b410166d` | All ten games played by three native clients on a real server (`live_games.rs`, Mini Golf in `live_world.rs`); a refused sign-in is shown in words; the first connection after signing in is tried again | 521 client tests; `live_games` 3/3 in 85 s (lab, one Linux machine, 2026-12-23) |
| `323dcfd9` | The avatar belongs to the account (migration 107): another device shows the same one; in the personal export | 47 server suites (1 of them needs `docs/`, runs in CI); live: a second entry with another look got the kept one |
| `acdbbf28` | Controller Pass across three processes with a hostile server in between; GPUI's accessibility layer gets its macOS adapter (it did not compile there) | `bridge-game-input` 38 tests, the X11 ones 7 times in a row; macOS: CI |
| `50cdaa11` | Score, clock, turn and events of all ten games in ten languages (78 patterns; names are filled in last) | client 524 passed; every line in the recorded TypeScript matches is recognised |
| `04314ba2` | After a lost connection the client goes back into the world and to its seat in the running match by itself; macOS has no capture targets, so that list is left out there | client 525 passed; live: `a_lost_connection_comes_back_to_the_running_match` cuts the TCP connections of one of three clients; `live_games` 4/4, `live_world` 1/1 |
| `30da44fc` | Updates are wired into the client (they never were: a new version would have been rolled back after two starts); installers can repair, upgrade and uninstall; Bridge.app brings its first version; drafts and the outbox keep their keys in the macOS Keychain (macOS had no store and did not compile) | client 538 passed, `update_flow` 4/4, real app on trial under Xvfb became current; Windows and macOS: CI |
| `aa598027` | No kick of a real server was in its audit log: the roles router answers first and did not write one. Both routes share one implementation now; a contract test lists every route that is hidden by an earlier one. The native client sends the reason; it follows the system language on Windows and macOS | 14 server suites, 454 tests; client 538 passed. The live check noted here at first was not one: the new check had not compiled and an older build ran. Checked for real afterwards, see the next row |
| `498d6197` | The voice mixer asks macOS for the interactive class (its wake-ups came 8 ms late, so audio would have run dry); copied files are flushed in a way Windows allows, also in the fallback of an update | live messaging 2/2 twice, 75 s apart, with the kick and its reason in the audit log. One earlier run failed after that step for a reason that was not captured; runs without a pause hit the sign-in limit and the automatic ban, as they should |
| `830cbe38` | Joining a voice channel on Linux left four connections to the audio server open each time (the server has 64 for the whole desktop); all callers share one now. Large files on slow lines: the time limit follows the size, silence of 30 s ends a request. A retry without a connection names the connection, not a missing right | new `device_connections` test: 32 left after 8 joins before, at most 1 after; live: an upload cut in the middle sends only the two missing parts of 8 MB and arrives byte for byte; `live_games` 4/4 (three runs before the audio fix failed, same test, server full); `live_messaging` 3/3; client 538 passed |
| no change | Chess (draw, underpromotion, rematch), Draw Together and Watch Together with two and three native clients | `live_chess`, `live_draw_watch` on a real server |

## CI

| Run | Commit | Result |
| --- | --- | --- |
| Rust / GPUI 51168088870 | `be9b39c0` | success |
| Quality Gate 51168081006 | `be9b39c0` | Node 22.19 job failed: two source-text contracts still named the old router of `010fe857`; contracts now check the served route |
| Rust / GPUI 51173959778 | `ab6f7d7b` | success |
| Quality Gate 51173953240 | `ab6f7d7b` | success |
| Rust / GPUI 51177730688 | `e358c5f3` | failed: formatting of two test lines (mine); macOS: a deprecated alias in vendored `xattr`; Windows: compiled and Clippy clean for the first time, 44 tests stopped at a panic of the vendored test window. All fixed in the next commit |
| Rust / GPUI 51185540099 | `b410166d` | Windows client green for the first time; macOS failed (compile errors behind `cfg`) |
| Rust / GPUI 51192154980 | `04314ba2` | all green except macOS: one compile error left, no key store there |
| Quality Gate 51185545902 | `b410166d` | success, every job |
| Rust / GPUI 51195059923 | `30da44fc` | installers pass on Linux and macOS; macOS client compiles and is Clippy clean for the first time; failed: formatting in `bridge-core` (mine), tests that expect Turkish on an English Mac, two real-time audio tests on the macOS runner, icon path of the MSI |
| Rust / GPUI 51197735859 | `aa598027` | installers pass on Linux, Windows (MSI: 15 checks) and macOS (with a real Keychain); macOS client: every test but two of the audio mixer; Windows: one new test, a real fault; Linux: the live test did not compile (mine) |
| Quality Gate 51197742501 | `aa598027` | success, every job |
| Rust / GPUI 51202446803 | `498d6197` | every job green but macOS client: one audio test (`pulse_ring_policy_...60ms_stall`, a Linux-only policy) fails on the virtual machine, whose own probe shows pauses up to 64 ms; the mixer test passes since the thread asks for the interactive class |
| Rust / GPUI 51209048709 | `830cbe38` | 10 of 11 jobs green, with the audio connections in a private PipeWire; macOS client: the same one audio test on the virtual machine |
| Rust / GPUI 51256030633 (PR 768) | `85c10447` | macOS client: the same audio test. Correction to the rows above: its log shows every 1 ms sleep of the probe ending about 8 ms late, all the time. That is macOS grouping timers, not only pauses of the machine. The mixer now asks for the real-time policy (`keep_time.rs`); the test is unchanged. Whether that is enough: next run |
| Rust / GPUI 51259624957 (PR 768) | `1606312d` | success, every job: the unchanged audio test passes on macOS since the mixer uses the real-time policy |
| iOS 51259624977 (PR 768) | `1606312d` | failed once at I07: the link was confirmed with Open, the app came back, its channel did not open within 30 s. `85c10447` passed, and only Rust client code lies between. Cause not known; the journey now records where the link stopped |
| Rust / GPUI 51265566677 (PR 768) | `abd1f421` | Windows client: the 60 ms stall test failed with its own verdict `HOST_INTERFERENCE_INCONCLUSIVE`; it ran side by side with 39 others. The audio tests now run one after another on Windows as on macOS; tests and limits unchanged |
