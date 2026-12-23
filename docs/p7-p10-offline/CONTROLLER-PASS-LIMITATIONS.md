# Controller Pass: off by default, and what is still open

**Status (2026-12-23): disabled by default.** The owner decided that it stays so until both of these are complete:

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
| Linux, Wayland | games that run through XWayland work in automated tests in a real compositor (sway); a game that is itself a Wayland window is never offered and never receives anything | not tried by hand |
| macOS | implemented with `CGEventPost`, behind the Accessibility permission that macOS asks the person for; checked by CI on a Mac, **not tried by hand**: no real game, no real permission dialog | builds; not tried by hand (no Mac available) |

### Wayland

- No Wayland protocol tells which process has the keyboard, so for a native Wayland window the check before each event ("is the approved game in front?") is impossible. The RemoteDesktop portal does not help: it injects into whatever is in front. Such games therefore stay unsupported instead of unchecked.
- XWayland loses the keyboard focus as soon as a Wayland window or the lock screen gets it, so the check works for its windows, and XTEST reaches X11 windows only. Both were measured, not assumed (`rust/bridge-game-input/tests/wayland.rs`: another window in front, the pointer over another window, a locked screen).
- Bridge's own window is a Wayland window there. A host who comes back to it **ends** control; on Windows and X11 this only pauses it.
- The stop key is seen while the game has the keyboard. Elsewhere it is not, but then nothing is injected either, and the stop button is in the window.
- GNOME may show its own question before the first simulated input. Not tried.

### macOS

- Two sources must agree on the game in front (`NSWorkspace` and the window server). A locked screen, a password field, programs of macOS and programs of other users are never a target.
- Clicks in the top 52 points of a window that does not fill the display are refused: they could hit its title bar.
- Whether a real game accepts such input, and whether the stop key is seen in every program, needs a person at a Mac.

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
