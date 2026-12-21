# GPUI capability spikes: can Rust + GPUI reach Bridge feature parity?

2026-12-02. Time-boxed feasibility spikes for the four gaps found in the GPUI 0.2.2 audit: text input, screen-reader accessibility, native WebRTC/mediasoup and Linux screen share. Electron remains the production shell. Nothing here changes `client/`, `server/` or `rust/`.

Code: `prototypes/gpui-spikes/` (README there). Evidence: `prototypes/gpui-spikes/logs/`, copied to `.evren-handoff/codex-20261122/continuation/evren-takeover/gpui-spikes-20261202/`. Native-Linux packages: `D:\bridge-linux-live-kit\spikes\`.

## Verdict

| # | Spike | Result | Evidence in this environment |
|---|---|---|---|
| 1 | Text input | **Works**, with gaps in right-to-left text and emoji fonts | 24/24 automated tests. The real-keyboard test passed 3 of 4 runs; the failure is explained under spike 1. A real IME composition (ibus + Mozc over XIM) reached GPUI correctly. |
| 2 | Screen-reader accessibility | **Works on Linux (AT-SPI)**, using a GPUI patch. Windows code type-checks only; it was not run. | libatspi sees the tree, focus, text and caret, receives events, and its actions reach the app. Same result on GPUI's X11 and Wayland backends. Orca listening test not yet done. |
| 3 | Native WebRTC/mediasoup | **Works against a real mediasoup 3.31.0 router.** Not run against the production server. | The native Rust client joins, sends Opus, receives its own stream back through the SFU and decodes the 440 Hz test tone. Passed on 127.0.0.1 and on the LAN address. |
| 4 | Screen share and system audio (Linux) | **Partial.** The PipeWire half works. The portal half needs a real desktop. | Video consumed at exactly 30.0 fps, and system audio captured from the sink monitor. WSL has no ScreenCast portal backend, so the portal run is packaged for the live USB. |

The December 2 overnight follow-up passed 32 composer tests, including eight GPUI headless tests, and four native-signaling tests. The composer restores the original text and selection after preedit cancellation, preserves redo and commits composition as one undo action. The signaling prototype bounds send plus acknowledgement by one deadline and drops pending registrations after cancellation, failure or expiry. The workspace now has a lockfile resolved offline against its existing manifests. The previous lockfile and first locked-build failure are preserved. These checks leave real native IME, visual bidi and live SFU behavior of the new prototype source open. [Composer log](../../prototypes/gpui-spikes/logs/overnight-20261202-text-field-test.log) · [Signaling log](../../prototypes/gpui-spikes/logs/overnight-20261202-media-join-test.log)

**Feasibility.** Nothing found blocks parity. Two areas carry the most risk.

- **Accessibility needs a maintained GPUI fork or an upstream contribution.** The adapter is small and works. The large part is deriving a semantic tree from GPUI elements, especially virtualised message lists. Electron gets that from Chromium for free.
- **Media.** webrtc-rs proves the signalling path and audio. It has no echo cancellation, noise suppression or gain control (AEC/NS/AGC). It has no video codecs, and no hardware encoding or desktop capture. For video, noise processing and hardware encoding, Google's libwebrtc is the realistic engine, through LiveKit's Rust bindings or libmediasoupclient. The SDP mapping proven here carries over unchanged.

The rough effort to production quality for these four areas alone is **38–56 engineer-weeks**. That excludes the rest of the UI. The estimates are below.

## Environment and constraints

- **Build environment.**
  - Builds ran in WSL `BridgeP7-Acceptance-20261115` (Ubuntu 24.04.5) with Rust 1.100.1 and the desktop-bench toolchain.
  - GPUI 0.2.2 is vendored with the desktop-bench patches (the `xattr` fix and `xdg_wm_base` v1), plus the spike-2 AccessKit patch. See `prototypes/gpui-spikes/vendor/PATCHES.md`.
- **GUI runs.**
  - GUI tests ran in WSLg as uid 1000, on lavapipe (software Vulkan), because GPUI has no hardware path in WSL.
  - The windows appeared on the owner's desktop. Desktop keystrokes reached them once ("QWWERFG…" was sent during a probe run).
- **No Windows executable was run** (Smart App Control). The Windows code was only type-checked: `cargo check --target x86_64-pc-windows-gnu`.

## Spike 1: text input

**What was built.** `prototypes/gpui-spikes/text-field` has three parts:

- **`model.rs`, a platform-independent editing model.**
  - The caret moves by extended grapheme cluster. Words follow `unicode-segmentation`; Up/Down keeps a goal column.
  - The anchor and focus are tracked separately.
  - Undo and redo coalesce by word. One IME composition is one undo step.
  - UTF-16 conversion for the platform IME. A split surrogate pair rounds down.
  - A message length limit counted per grapheme.
  - Backspace inside Hebrew, Arabic and Indic clusters removes one code point.
- **`turkish.rs`, Turkish/Azeri case mapping.** Rust's `to_uppercase` maps `i→I`, and `to_lowercase` maps `İ→i̇`. Both are wrong for Turkish. The module also provides case-insensitive search folding.
- **`view.rs`, the GPUI view.**
  - The view implements `EntityInputHandler`, the entity-level interface to the platform input handler.
  - Multi-line text wraps through `shape_text`. Its height is measured with `request_measured_layout`.
  - Selection is painted per visual row. The marked text (IME preedit) is underlined.
  - `bounds_for_range` positions the IME candidate window, and `character_index_for_point` handles hit testing.
  - Mouse: click, drag, double-click selects a word, triple-click selects a line. Middle-click pastes the Linux PRIMARY selection.
  - Clipboard: CRLF is normalised.
  - Enter sends the message and Shift+Enter inserts a newline. Enter during a composition never sends.
  - Alt+U / Alt+L apply Turkish upper/lower case.
- **Bug fixed from GPUI's own `examples/input.rs`.** It shifts the IME's new selection by `range.end` instead of `range.start`.

**Results**

| Check | Result |
|---|---|
| `cargo test -p bridge-text-field` | **24 passed, 0 failed.** 3 Turkish case-mapping unit tests, 15 model tests and 6 GPUI `TestAppContext` tests. The GPUI tests cover typing Turkish through the keystroke path, editing bindings, clipboard, Enter/Shift+Enter, Turkish case commands, and the IME contract (marked ranges, UTF-16 offsets after an emoji, reconversion, composition = one undo step). `logs/text-field-test.log` |
| Real X11 key events (xdotool → Xwayland → GPUI X11 backend) | **PASS in 3 of 4 runs.** Typing `dünya ışğüöç İŞĞÜÖÇ`, then Shift+Enter, `ikinci satır`, Ctrl+A, Alt+U and Enter sent `MERHABA DÜNYA IŞĞÜÖÇ İŞĞÜÖÇ\nİKİNCİ SATIR`; the dotted capital İ is correct. Copy, paste and undo were verified. In the failing run an unexpected Enter arrived right after `istanbul`. The window was on the interactive desktop, so outside input is the likely cause, but this is not proven. `logs/text-field/`, `logs/kit-dryrun/E2E-FLAKE-NOTE.txt` |
| Real IME composition (ibus-daemon with XIM + Mozc, GPUI X11) | **PASS.** Preedit `ｋ→か→かん→かんじ`, conversion to `感じ`, then commit. Enter was consumed by the IME, so no message was sent. The final text was `感じ`. A first run failed only because Mozc was in direct-input mode. `logs/text-field/ime/` |
| Shaping probe: Latin and Turkish (real platform text system, Wayland and X11) | **Correct.** Caret x positions are monotonic. Hit-test round trips 14/14 and 20/20. `logs/text-field/probe-*.json` |
| Emoji | **Partial.** ZWJ family and skin-tone sequences shape as one cluster and the caret steps over them whole. But 😀 is drawn by a fallback font that is *not* the colour-emoji font, and 🇹🇷 shapes as two glyphs (no flag), although Noto Color Emoji is installed. Font fallback needs an explicit emoji font. |
| Hebrew/Arabic (right-to-left) | **Partial.** Linux shaping (cosmic-text) renders the text right-to-left. GPUI's `x_for_index` and `closest_index_for_x` assume left-to-right glyph order: hit tests round-trip 2/10 (Hebrew) and 2/14 (Arabic), and carets inside a right-to-left run in mixed text collapse to one x. GPUI's Windows text system hard-codes `bidiLevel: 0` (source review, not run). |

**Gaps before production**

- Auto-grow up to a maximum height, then scroll.
- Mention, emoji and slash-command popups, with atomic mention tokens.
- Markdown styling spans.
- Spellcheck. GPUI has none; this needs e.g. nuspell/hunspell with a Turkish dictionary, plus squiggles.
- Drag and drop.
- A bidi-aware caret, selection and hit-test layer (`unicode-bidi`).
- An emoji font fallback list.
- The Windows IME path (GPUI's Windows backend) and Wayland `text-input-v3`, both untested.
- Accessibility of the field: per-character extents.

**Licensing.** Zed's full editor crate is GPL/AGPL, so it is not reusable in Bridge. GPUI itself is Apache-2.0. Third-party GPUI widget sets (for example `gpui-component`) were not evaluated.

**Estimate to production quality: 9–13 engineer-weeks.**

| Work | Weeks |
|---|---|
| Composer parity without spellcheck | 5–7 |
| Bidi caret and selection | 2–3 |
| Spellcheck | 2–3 |

## Spike 2: screen-reader accessibility (AccessKit)

**GPUI patch** (`vendor/gpui`, feature `accesskit`; see `vendor/PATCHES.md`):

- The new file `src/accessibility.rs` gives every `Window` an AccessKit adapter:
  - Linux uses `accesskit_unix::Adapter` (AT-SPI over D-Bus, with its own thread).
  - Windows uses `accesskit_windows::SubclassingAdapter` on the window's HWND.
- `window.rs` feeds window focus changes from the platform active-status callback, and window bounds from `bounds_changed`.
- The public API:
  - `Window::set_accessibility_tree` and `update_accessibility` publish the tree.
  - `on_accessibility_action` delivers assistive-technology actions to the GPUI main thread through a channel.
  - `accessibility_is_active` reports whether a client is listening.
- About 200 lines in total: 182 in `accessibility.rs`, the rest in `window.rs`, `gpui.rs` and `Cargo.toml`. Every change is behind `cfg(feature = "accesskit")`.

**Demo** (`a11y/`): the window shows a channel:

- a heading;
- a "Mesajlar" list marked as a polite live region, with one list item per message;
- the composer from spike 1, exposed as a multi-line text input with text runs, grapheme character lengths, word starts and selection;
- the "Gönder" button.

Node bounds come from canvas overlays. The tree is rebuilt from app state after each paint and pushed only when it changes. Handled actions: Focus, Click, SetValue, ReplaceSelectedText, SetTextSelection.

**Verification** (`a11y/atspi_dump.py`, libatspi through PyGObject, the same stack as pyatspi and Orca; private D-Bus session with `at-spi-bus-launcher`):

- **App and toolkit.** The application `a11y-demo` appears on the AT-SPI bus with toolkit `GPUI (Bridge spike)`.
- **Tree.**
  - frame "Bridge — #genel"
    - heading "#genel"
    - list "Mesajlar"
      - 3 list items, with Turkish, emoji and RTL text intact
    - entry "Mesaj"
      - states: editable, focusable, focused, multi-line
      - text, caret offset and extents
    - push button "Gönder"
      - action "click"
- **Actions.**
  - `grabFocus` reached the app as AccessKit Focus.
  - `EditableText.setTextContents("Orca'dan merhaba: ığüşöç İĞÜŞÖÇ 👍")` reached the composer as SetValue. Text and caret (33) read back correctly.
  - `doAction(click)` sent the message: the list grew to 4 items.
- **Events received.** `object:text-changed:insert/delete`, `object:text-caret-moved` and `object:children-changed:add` on the list (the live-region path).
- **Backends.** The same result on GPUI's X11 and Wayland backends. `logs/a11y/{x11,wayland}/`
- **Windows.** The patched GPUI and the demo type-check for `x86_64-pc-windows-gnu`. Not run: it needs a signed build or a Windows machine without Smart App Control, plus NVDA or Narrator. `logs/check-windows.log`

**Gaps before production**

- A semantic layer inside GPUI: role, label and description on elements, and the tree derived from the element tree with stable IDs.
- Keyboard navigation within lists.
- Accessibility nodes for virtualised list rows (10,000-message channels).
- Character extents in text runs.
- Announcement policy.
- A macOS adapter.
- Upstreaming to Zed, or maintaining a fork. Discord's Project Phoenix reportedly carries GPUI patches too.

**Estimate to production quality: 10–15 engineer-weeks.**

| Work | Weeks |
|---|---|
| Linux and Windows parity with the Electron ARIA tree | 8–12 |
| macOS | 2–3 |

## Spike 3: native WebRTC and mediasoup

**Signalling.** Read from `server/socket/handlers/mediasoup/index.ts`. Socket.IO with `handshake.auth.token`. The events, in order:

| Client → server | Server → client |
|---|---|
| `sfu:get-rtp-capabilities` | `sfu:rtp-capabilities` |
| `sfu:join` (or `sfu:group-join`) | `sfu:joined`: existing peers, ICE servers, resume token |
| `sfu:create-transport {direction}` | `sfu:transport-created`: id, iceParameters, iceCandidates, dtlsParameters |
| `sfu:connect-transport {dtlsParameters}` | `sfu:transport-connected` |
| `sfu:produce {kind, rtpParameters, appData}` | `sfu:produced` |
| `sfu:consume {producerId, rtpCapabilities}` | `sfu:consumed` |
| `sfu:resume-consumer` | none (no acknowledgement) |

Errors arrive as `sfu:error {operation, requestId, code, message}`.

**What was built.**

- **`media-join`** (Rust, 560 lines).
  - It uses `rust_socketio` 0.6 over WebSocket and **webrtc-rs 0.17.3**. That is the last release with the classic API; 0.20 and later are a rewrite on the sans-io `rtc` crate.
  - It maps each mediasoup transport to its own PeerConnection, as mediasoup-client does:
    - **Send side.** The client creates a local offer. It synthesises a remote answer: `ice-lite`, the server's ICE and DTLS parameters, `setup:passive`, and the same mid and payload type. It then calls connect-transport with DTLS role `client`, and produces with the SSRC and cname from the local SDP.
    - **Receive side.** The client synthesises a remote offer from the consumer's `rtpParameters`, answers it, then connects and resumes.
  - Payload: a 440 Hz Opus tone (libopus). The received audio is decoded and its frequency estimated.
- **`harness/sfu-harness.mjs`**, a signalling-compatible stand-in for the SFU handlers:
  - same mediasoup version, 3.31.0 (prebuilt worker);
  - same router codecs and transport options as `config.ts` / `rooms.ts`;
  - **no** authentication, database, permission checks or multi-node routing.

**Results** (`logs/media/`, `logs/kit-dryrun/native-mediasoup/`)

| Step (ms from start) | 127.0.0.1 | LAN address |
|---|---|---|
| Socket connected / joined | 66 / 82 | 65 / 78 |
| Send transport ICE + DTLS connected | 307 | 311 |
| Produced | 313 | 318 |
| Receive transport connected | 605 | 412 |
| RTP received back (8 s) | 400 packets, 0 decode errors, 442 Hz, RMS 5666 | 401 packets, 442 Hz |

Server-side ground truth from mediasoup `getStats` in the standalone run: the producer received 412 packets at score 10 (about 56 kbit/s). The consumer sent 400 packets at score 10.

The first attempt failed in DTLS because the client reported role `auto`. That is now fixed: the sending side declares `client`, as mediasoup-client does.

**Not done: the real Bridge server.** It needs PostgreSQL and migrations, a user, a JWT and a voice channel. That was out of the time box. `media-join` already accepts `--token/--channel/--server-id`, and the kit runs it when `BRIDGE_URL`, `BRIDGE_TOKEN` and `BRIDGE_CHANNEL` are set. The only differences from the harness are auth and permission checks; the media path is identical.

**Library comparison**

| | libmediasoupclient (C++, through FFI) | webrtc-rs 0.17 (Rust) | LiveKit `libwebrtc` crate (`webrtc-sys` 0.3.55) |
|---|---|---|---|
| Licence | ISC; libwebrtc is BSD-3 | MIT/Apache-2.0 | Apache-2.0; libwebrtc is BSD-3 |
| Engine | Google libwebrtc, which you build yourself. The repository's latest release tag is `webrtc-m140` (June 2026). | Pure Rust | Google libwebrtc m150, downloaded as prebuilt static libraries at build time |
| Fit with mediasoup | Native mediasoup-client API (Device, Transport, Producer) | **Proven here** with SDP synthesis | PeerConnection API, so the same SDP synthesis applies |
| Codecs | All libwebrtc codecs: Opus, VP8, VP9, AV1, H.264 (H.264 depends on the build) | None bundled. The app brings libopus, libvpx, openh264 and so on. | libwebrtc codecs plus hardware encoders in the crate: VAAPI, NVIDIA (including AV1), Jetson; VideoToolbox on macOS |
| AEC/NS/AGC | libwebrtc APM | **None** | APM exposed (`apm.rs`) |
| Bandwidth estimation, simulcast, SVC | Full | Basic RTP/RTCP interceptors. No mature send-side estimator (source knowledge, not measured). | Full |
| Desktop capture | libwebrtc `desktop_capture`, if built | None | `desktop_capturer` exposed (PipeWire, WGC, ScreenCaptureKit through libwebrtc) |
| Build cost | Highest: depot_tools/gn per platform plus `cxx` bindings | Cargo only. The whole `media-join` is 12.5 MB stripped. | Cargo plus a C++ toolchain and a large prebuilt download. Size not measured. |

**Recommendation.** Use the LiveKit `libwebrtc` crate as the media engine, with the mediasoup SDP mapping from `media-join`. That combination supplies echo cancellation, video codecs, hardware encoding and congestion control, which webrtc-rs would require rebuilding. Keep webrtc-rs only for headless tools and tests.

**Estimate to production quality: 10–14 engineer-weeks** on the libwebrtc path, or 18–26 on webrtc-rs.

| Work | Weeks |
|---|---|
| Audio devices, echo cancellation and noise suppression; mute and speaking detection | 3–4 |
| Video and simulcast/SVC per `encodings.ts` | 3–4 |
| Reconnect and resume (`resumeToken`), ICE restart, TURN | 2–3 |
| Build/CI per OS | 2–3 |

## Spike 4: screen share and system audio on Linux

**What was built.** `screencast/`, a separate cargo workspace so that its tokio-based `ashpd` does not unify with GPUI's async-io `ashpd`.

- **Video.** `screencast-probe` uses `ashpd` 0.12 for the ScreenCast portal: CreateSession → SelectSources (monitor or window; cursor embedded, hidden or as metadata) → Start (the user dialog) → OpenPipeWireRemote. It then opens a PipeWire video stream with pipewire-rs 0.8 on the shared node.
- **Video measurements.** Negotiated format, size and framerate; frames and fps; inter-frame intervals; buffer memory type (MemPtr, MemFd, DmaBuf); and compositor PTS → arrival offset from `SPA_META_Header`, which it requests.
- **System audio.** A PipeWire capture stream with `stream.capture.sink=true`, i.e. the default sink's monitor. The portal has no audio. It measures rate, RMS, peak and the dominant frequency.

**Lab results in WSL** (private PipeWire 1.0.5 graph; `logs/screencast/`):

- **Video.**
  - Source: GStreamer `videotestsrc` 1280×720 at 30 fps, published as a `Video/Source` node.
  - Negotiated BGRx 1280×720 at 30/1. Measured **30.0 fps** over 177 frames.
  - Inter-frame interval: p50 33.34 ms, p95 33.45 ms, max 33.6 ms.
  - Buffers: MemPtr.
  - PTS→arrival jitter (p95 − p50) 0.14 ms. GStreamer's PTS is not CLOCK_MONOTONIC, so no absolute latency is claimed. The probe detects that case.
- **System audio.** A 440 Hz tone was played into a null sink. Captured as F32LE stereo at 48 kHz (effective rate 48,349 Hz over the run), with an estimated frequency of **437 Hz** and RMS 0.258, as expected for that amplitude.
- **Portal.** It fails as expected: "A portal frontend implementing `org.freedesktop.portal.ScreenCast` was not found". WSL has `xdg-desktop-portal` but no backend.

**Gaps before production**

- Zero-copy DMA-BUF into the encoder, through VAAPI or libwebrtc.
- Cursor-metadata compositing.
- Restore tokens (`PersistMode`), so the dialog is not shown every time.
- Per-application audio by selecting the PipeWire node, and excluding Bridge's own output from the system-audio capture (echo).
- Windows: Windows.Graphics.Capture or DXGI duplication, plus WASAPI loopback.
- macOS: ScreenCaptureKit.

LiveKit's libwebrtc `desktop_capturer` covers some of this.

**Estimate to production quality: 9–14 engineer-weeks.**

| Work | Weeks |
|---|---|
| Linux video and audio | 3–5 |
| Windows | 3–5 |
| macOS | 3–4 |
| Encoder integration | shared with spike 3 |

## Estimate summary

| Area | Engineer-weeks |
|---|---|
| Text input | 9–13 |
| Accessibility | 10–15 |
| Media engine (libwebrtc path) | 10–14 |
| Screen share and system audio | 9–14 |
| **Total for these four areas** | **38–56** |

These figures exclude the rest of the Bridge UI, packaging and signing, and auto-update. Risk multipliers: GPUI is pre-1.0 and its API churns, and a fork must be maintained for the accessibility (and possibly IME/bidi) patches.

## What the native Linux run must confirm

Kit: `D:\bridge-linux-live-kit\spikes\` (`SPIKES-INDEX.txt`). Each directory has `run.sh`, `README.txt`, `packages.txt` and the release binary. `KIT_INTERACTIVE=1` enables the manual parts.

**gpui-text-field**

1. The probe and window run on a real GPU (Vulkan, not lavapipe), on both GPUI backends: native Wayland under GNOME, and X11 through Xwayland.
2. The xdotool e2e passes with no other input; it was 3 of 4 in WSLg.
3. Manual, following `MANUAL-IME.txt`:
   - Turkish Q and F layouts, including ı/İ.
   - Dead keys.
   - ibus Mozc and Pinyin on **Wayland (`text-input-v3`)**, which is untested so far.
   - The candidate window sits at the caret.
   - Emoji picker and flag rendering, including whether 🇹🇷 shows as colour.
   - Clipboard with other apps, and PRIMARY selection.
   - Caret behaviour in right-to-left text.

**gpui-a11y**

1. The AT-SPI dumps match WSLg on both backends.
2. The **Orca listening test** in `ORCA-SCRIPT.txt`:
   - focus and role announcements;
   - Turkish letter echo;
   - live-region announcement of a new message;
   - flat review;
   - mouse review, which depends on extents and screen coordinates; untested on Wayland.

**native-mediasoup**

1. The loopback and LAN cases pass on real hardware and network.
2. If credentials are available, the real Bridge server case (`BRIDGE_URL`, `BRIDGE_TOKEN`, `BRIDGE_CHANNEL`). This proves auth, permission checks and the production mediasoup router with a native client.

**screencast-pipewire**

1. Lab mode at 1080p60.
2. The **portal flow in GNOME**:
   - the dialog appears;
   - fps for monitor and window sources;
   - buffer type (DmaBuf versus MemFd);
   - real compositor-to-app latency, because GNOME stamps CLOCK_MONOTONIC;
   - system audio from the real sink monitor while media plays.

## Files

| Path | What it holds |
|---|---|
| `prototypes/gpui-spikes/text-field/` | Spike 1 crate and tests |
| `prototypes/gpui-spikes/a11y/` | Spike 2 demo and `atspi_dump.py` |
| `prototypes/gpui-spikes/vendor/gpui/src/accessibility.rs` | The AccessKit patch |
| `prototypes/gpui-spikes/media-join/` | Spike 3 client and `harness/` |
| `prototypes/gpui-spikes/screencast/` | Spike 4 |
| `prototypes/gpui-spikes/kit/` | Live-USB kit sources |
| `prototypes/gpui-spikes/scripts/` | All WSL build and test scripts |
| `prototypes/gpui-spikes/logs/` | All evidence (also copied to the handoff folder) |
| `D:\bridge-linux-live-kit\spikes\` | Staged kit. Release binary SHA-256 in `logs/stage-kit-manifest.txt`. |

### Native Bridge development client

The separate prototype now contains the real REST and Socket.IO messaging client, a retained virtual list, encrypted in-memory drafts and an AccessKit tree. Frozen B reached the compiler's successful finish line for the API, app and test targets. The shell runner then reported a parsing failure, so its original wrapper status is preserved. An actual isolated Bridge server accepted authentication, permitted messaging and reconnect traffic, and refused an unauthorized channel write. The first live suite identified the refresh-cookie path and older-history cursor bugs, with native fixes staged after that run.

The new WSLg/Xwayland evidence driver selects discoverable channels and submits Turkish and emoji text through the app's accessible composer. Physical Linux rendering, Orca listening, native capture and mediasoup parity remain open. Secure draft persistence across restarts still requires an OS-backed key provider. [Native workstream and evidence](../../.evren-handoff/codex-20261122/continuation/WORKSTREAM-D.md)

#### December 2–3: native voice, durable drafts and audio devices (development loop, not yet frozen)

These results come from the development loop: the live source tree run against an already-built isolated server stage. Acceptance still needs a frozen stem and the frozen gate.

- **Two native clients against the real Bridge server.** Both use real authentication, PostgreSQL, Redis and mediasoup 3.31.
  - A sends 440 Hz and B sends 660 Hz. Each detects the other's tone: Alice 660.04 Hz, Bob 440.11 Hz, from about 400 RTP packets each, with every frame decoded.
  - No client consumes its own producer. An unauthorized consume is refused. A duplicate consume is refused with `ALREADY_EXISTS`.
  - When Alice leaves, Bob's consumer is cleared and no more of her RTP arrives. When she rejoins, both directions work again.
  - The earlier ICE timeout turned out to be a runner fault: mediasoup advertised `0.0.0.0` because `MEDIASOUP_LISTEN_IP` never reached the server. The client now refuses an unroutable-only candidate set within 1.8 s instead of waiting for the 15 s ICE timeout. [Live log](../../prototypes/gpui-client/logs/iter2-voice-live.log)
- **Voice lifecycle in the app.** One serialized voice session owner tracks a join generation:
  - concurrent joins never overlap and the latest wins;
  - a failed join retries;
  - network loss releases media locally and rejoins on recovery;
  - stale producer events are dropped;
  - leave releases with signaling.
  Mute, deafen and push-to-talk (F8) are exposed as AccessKit switches with a toggled state. The app suite passes (lib 11, state 12, UI 7). [App tests](../../prototypes/gpui-client/logs/iter3-app-tests.log)
- **Durable encrypted drafts.** Drafts are stored in SQLite and encrypted with keys from the operating system credential store (`os_key_provider`).
  - In C's isolated Secret Service fixture (`kind=secret-service`), a draft survives a restart in a new process.
  - Another account's key cannot decrypt it: it fails as Corruption.
  - A deleted key fails closed (Backend), and erase removes every record without minting a new key.
  - No plaintext appears in the database files or the process output.
  **Isolated fixture only: a physical desktop keystore is not yet tested.** [Fixture log](../../prototypes/gpui-client/logs/iter4-durable-drafts-secret-service.log)
- **Real audio device path (cpal 0.18, PulseAudio protocol).**
  - Covered: device enumeration and selection by stable id, mute, deafen, push-to-talk, input and output level meters, and real-time callbacks that only touch lock-free rings and atomics. Unit tests pass 10/10.
  - **End to end through an isolated PipeWire fixture with virtual null-sink devices: passes in the development loop** (not yet frozen). Each speaker plays the other side's microphone tone at 660/440 Hz, at the source's level. Both device streams run at 0.9995× real time. Unmute-to-ear latency is 106 ms. Decoded frames arrive with at most a 23 ms gap. The sender records 0 capture underruns, and the longest device callback is under 1 ms. Mute, push-to-talk and deafen all behave as expected. [Log](../../prototypes/gpui-client/logs/device-voice-GREEN-dev-20261203.log)
  - The first two runs failed because playback was starved. cpal's fixed playback target (two 10 ms periods) is shorter than one PipeWire quantum, so the server pulled only about 30% of real time and filled the rest with silence. Playback now uses a 25 ms period. **No physical microphone or speaker has been tested; a real desktop run is still needed.**
## December 3 native gates by checkpoint

Candidate O passed real SFU voice, virtual PipeWire capture and playback, encrypted drafts, and actual WSLg messaging. Candidate B repeated the SFU proof at 660.064 Hz and 440.115 Hz with 400 and 402 decoded RTP frames. Its separate device gate passed the draft fixture and returned a failure after a 414.375 Hz post-unmute device sample. Capture, codec and playback counters now record that transition without moving the acceptance thresholds. Physical audio, acoustic processing, hot-plug, Electron interoperability, camera, screen sharing and system audio still require their own tests. [Gate evidence](../../.evren-handoff/codex-20261122/continuation/TAKEOVER-STATUS.md#december-3-codex-integration-handoff)
