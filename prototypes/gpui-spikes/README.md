# GPUI capability spikes

Time-boxed feasibility spikes for "can Rust + GPUI reach Bridge feature parity". Not production
code. Results and estimates: `docs/p7-p10-offline/GPUI-CAPABILITY-SPIKES.md`.

| Dir | Spike | Binary |
|---|---|---|
| `text-field/` | 1. Composer text field with IME, selection, caret, clipboard, undo, multi-line, Turkish casing, emoji, and an RTL probe. Tests cover the editing model, GPUI `TestAppContext` and Turkish case mapping. | `text-field-demo` |
| `a11y/` | 2. AccessKit on a GPUI window (AT-SPI). `atspi_dump.py` = libatspi verification client. | `a11y-demo` |
| `media-join/` | 3. Native client for Bridge's mediasoup SFU (webrtc-rs). `harness/` = signalling-compatible SFU stand-in with mediasoup 3.31.0. | `media-join` |
| `screencast/` | 4. Portal ScreenCast + PipeWire video + system audio monitor (separate cargo workspace). | `screencast-probe` |
| `vendor/` | Patched `gpui 0.2.2` and `xattr 0.2.3`; see `vendor/PATCHES.md`. | |
| `kit/` | Live-USB kit sources (`run.sh`, `README.txt`, `packages.txt` per spike); staged by `scripts/stage-kit.sh` to `D:\bridge-linux-live-kit\spikes\`. | |
| `scripts/` | WSL build/test scripts. Run from Windows: `wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash <script>`. | |
| `logs/` | Evidence from the WSL runs. | |

## Build (WSL only; Smart App Control blocks local Windows executables)

```
wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash /mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-spikes/scripts/setup-wsl.sh      # once
wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash .../scripts/cargo.sh test -p bridge-text-field
wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash .../scripts/cargo.sh build --release -p bridge-text-field -p bridge-a11y-spike -p bridge-media-join
wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash .../scripts/cargo-sc.sh build --release
wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash .../scripts/harness-setup.sh  # npm install mediasoup 3.31.0 + socket.io
```
`cargo.sh` rsyncs this folder to `/root/gpui-spikes/src` (ext4) and builds with
`CARGO_TARGET_DIR=/root/gpui-spikes/target` using the desktop-bench toolchain (Rust 1.100.1).

## Test scripts (WSLg)
- `text-gui-test.sh` — shaping probe (Wayland + X11) and xdotool e2e → `logs/text-field/`
- `a11y-test.sh` (`BACKENDS="x11 wayland"`) — AT-SPI dump + actions → `logs/a11y/`
- `media-test.sh` — harness + native client loopback → `logs/media/`
- `screencast-test.sh` — private PipeWire graph, fake screen node + null-sink tone → `logs/screencast/`
- `stage-kit.sh`, `kit-dryrun.sh` — stage to D: and dry-run the staged packages → `logs/kit-dryrun/`

GUI windows from these scripts appear on the Windows desktop (WSLg) for up to 30 s; keyboard input
from the desktop reaches them.

## Composer IME behavior

The shell-independent `text-field/src/model.rs` shows preedit immediately and records the completed
composition as one undo step. An empty preedit or platform cancellation restores the text and
selection from before composition and preserves redo history. Commit and unmark apply the configured
message limit to the replacement at grapheme boundaries. The GPUI adapter preserves UTF-16 selection
direction and offsets, including when it replaces line breaks with spaces for a single-line field.

The headless GPUI tests exercise the input-handler contract. Physical Turkish keyboard, native
Windows IME and visual caret and selection in bidirectional text still require platform validation.

## Native signaling request lifetime

`media-join` registers a Socket.IO request ID before sending and applies one deadline to the send and
the acknowledgement. Response, timeout, send failure and cancellation all release the registration.
The unit tests exercise these paths without a running SFU.
