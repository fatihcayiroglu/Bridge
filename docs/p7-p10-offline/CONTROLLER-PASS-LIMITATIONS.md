# Controller Pass: off by default, and what is still open

**Status (2026-12-22): disabled by default.** The owner decided that it stays so until both of these are complete:

1. physical acceptance (below), and
2. a security review by somebody who did not write it.

Tests in this repository do not count as either.

## How it is kept off

- Without `CONTROLLER_PASS_ENABLED=true` (`server/.env.example`) the server answers every request with `DISABLED` and relays no input.
- The server tells clients after sign-in which experimental features it has (`features:experimental`, `server/socket/experimentalFeatures.ts`). When it says nothing, the native client offers no "ask for control" button (`Features` in `prototypes/gpui-client/app/src/state.rs`; test `experimental_features_are_offered_only_when_the_server_announces_them`).

## Physical acceptance still to be done

| What | Why the tests do not show it |
| --- | --- |
| Two people on two computers, over a real network | every run so far had both sides on one machine |
| A real game, including fullscreen | the "game" in the tests is a small window of our own |
| The screens looked at and used by a person | they are tested through the UI test harness and the accessibility tree only |
| Emergency stop, pause and revocation while a game is under load | measured only on an idle machine |
| UAC prompt, lock screen and user switching during control | not run; the design stops when the approved program loses the foreground |
| Games with anti-cheat | not run; simulated input may be ignored, or may get the player banned |

## Independent review still to be done

- The handshake, key derivation, transcript binding, replay window and rekeying in `rust/bridge-controller-pass`.
- The server's grant handling and the relay of encrypted input (`server/socket/handlers/controller-pass.ts`).
- Injection and the foreground checks in `rust/bridge-game-input`.

## Platform limitations

| Platform | As the host (being controlled) | As the viewer |
| --- | --- | --- |
| Windows | works in automated tests | code builds and is tested on Linux; not tried by hand |
| Linux, X11 | works in automated tests | works in automated tests |
| Linux, Wayland | **refused**: the client says so and injects nothing | not tried by hand |
| macOS | **refused**: no injection is implemented | never built or run (no Mac available) |

## Known limitations of the design

- **Comparing the six digits is the only defence against a server that swaps keys.** People who confirm without comparing have encryption that a malicious server could get around.
- The mouse works like a trackpad: only movement over the pad is sent. The pointer is not locked, so turning endlessly in a first-person game is not possible.
- Keys are sent by letter, not by position. With different keyboard layouts on the two sides, WASD may land elsewhere.
- While the host is in a fullscreen game, only the client window shows who is in control; there is no system notification or overlay.
- The live test against a real server and mediasoup is run by hand, not in CI.
- If the client is killed outright (crash, `kill -9`, power cut) while the controller holds a key, no code of ours runs to release it. Pressing that key once on the host's keyboard does. A lost connection, a vanished controller and a normal exit do release it (`rust/bridge-game-input/tests/x11.rs`).
- Eight of the ten translations were not reviewed by a native speaker.

## Before enabling it

Fill in the two tables above with date, versions, machines and result; attach the review; then the owner decides. Do not enable it in production by configuration alone.
