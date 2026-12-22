# Bridge desktop architecture: decision status and evidence comparison (2026-12-10)

**Production reference:** candidate `bridge-codex-native-takeover-20261209b` (tar SHA-256 `207ad728…94e6`). It is unchanged and immutable. Its desktop shell is Electron 42.11.18.

On 9 December the candidate passed three gates (details in `.evren-handoff/codex-20261122/continuation/evren-takeover/work-20261209.note.md`):
- **PRODUCT,** on the Azure Linux VM: every B_ marker was 0. That includes server coverage ≥ 91%, client coverage ≥ 90% and the Electron contract suite.
- **NATIVE,** run locally in WSL.
- **MEDIA-11,** on the Azure Linux VM: 12 acceptance batches, matrix 67 PASS.

**This document does not start or propose a production migration.**

## 1. Has a final desktop architecture been approved?

**No.** The records say:

| Record | What it decides |
|---|---|
| [ADR-0014](../ADR-0014-cross-platform-client-architecture.md) D2 | Electron stays the desktop shell. Status: "Accepted as direction". Its own reversal rule needs a measured budget breach **and** an alternative with media and device parity on every target. |
| [DESKTOP-SHELL-DECISION.md](DESKTOP-SHELL-DECISION.md), 2026-11-11 | Sets out Electron against Tauri 2 for the owner. It makes no decision. |
| [DESKTOP-ARCHITECTURE-EVALUATION.md](DESKTOP-ARCHITECTURE-EVALUATION.md), section "2 December 2026: owner decision" | Electron is the **temporary** production shell. Rust + GPUI is **not rejected** as the long-term architecture. The owner approved native Linux GPU validation from a live USB and asked for shared Rust services to start. |

The current state is **"Electron for now, GPUI under evaluation"**. The rest of this document sets out the evidence a final decision needs and what is still missing.

## 2. Evidence levels

| Label | Meaning |
|---|---|
| **M** | Measured in this repository, with raw data at the location given. |
| **V** | Verified only in a virtual or software-rendered environment: WSLg, lavapipe or virtual PipeWire devices. This is not evidence from physical hardware. |
| **U** | Unmeasured. Nothing in the repository supports a claim either way. |

The synthetic benchmarks (list and chat workloads in `prototypes/desktop-bench/`) used the same seeded data for every candidate, but they are not the production application. Only Electron and GPUI have real Bridge clients. Tauri, Iced and Slint exist only as benchmark windows.

## 3. Comparison by criterion

### 3.1 RAM and CPU

| Measure | Electron | GPUI | Tauri 2 | Slint | Iced |
|---|---|---|---|---|---|
| Idle list, PSS (MB), WSL GPU run | 370 (AMD) | 135 (lavapipe) | 344–397 | 184–186 | 99 (CPU renderer) |
| Chat workload, RSS after load (MB) | 703 (GPU) / 613 (CPU) | 152 | 638 | — | — |
| Chat workload, process-tree CPU (s) | 6.9 (GPU) | 66.3 (CPU rasterising) | 23.1 | — | — |
| Scroll CPU (% of one core) | 52 | 378 (lavapipe) | 103–114 | 20–28 | 98 |
| Memory growth over a 2-minute session | +23 MB (about 5 MB/min, still rising) | +0.8 MB | — | 0 | — |
| Native Windows, idle working set / private (MB) | 322 / 173 (**M**) | U | U | U | U |

- **Evidence level:** **M** on WSLg, synthetic workloads. Source: the [evaluation](DESKTOP-ARCHITECTURE-EVALUATION.md); raw data in `prototypes/desktop-bench/results/`.
- **GPUI caveat:** its CPU figures come from software Vulkan and say nothing about hardware rendering.
- **Production app (09b Electron against the 09b GPUI client, same server and session): U.**

### 3.2 Startup and responsiveness

| Measure | Electron | GPUI | Tauri 2 | Slint | Iced |
|---|---|---|---|---|---|
| Warm launch to first frame (ms) | 905 (WSL, AMD) / 616 (Windows) | 216–237 | 2,562–3,280 | 986 | 1,161 |
| Cold launch (ms) | 4,033 (software compositing in 10 of 10 cold launches) | 2,213 | 5,314 | 3,350 | 1,920 |
| Channel switch, 2,000 messages (ms) | 62–72 | 5 | 504 | — | — |
| New message to frame, p50/p95 (ms) | 4/8 | 3/7 | 44/49 | — | — |
| Key to frame, p50/p95 (ms; upper bound, small sample) | 16/29 | 20/27 | 27/44 | — | — |

- **Evidence level:** **M/V**: WSLg, X11 through XWayland, synthetic workloads.
- **Physical input:** latency through physical input devices (`uinput`) is packaged in the live-USB kit but **has not been run**.

### 3.3 GPU acceleration and rendering

| Candidate | What the evidence shows |
|---|---|
| Electron | Used D3D11 on both GPUs under Windows (**M**). Under WSL, the NVIDIA path mostly fell back to software compositing, and every cold launch fell back (**V**). Not checked on a real Linux desktop. |
| GPUI | **No hardware path has been measured anywhere.** Its Linux renderer (Blade) rejected WSL's non-conformant Vulkan (Dozen). The Windows renderer (DirectX 11) and the macOS renderer (Metal) have never run: Smart App Control blocks unsigned builds on the owner's PC, and no Mac is available. |
| Tauri 2 (WebKitGTK) | Used the GPU, but managed only 8 fps in the chat workload (**V**). |
| Slint | Used OpenGL on both GPUs, with the lowest scrolling CPU of any candidate (**V**). |
| Iced | wgpu found no GPU adapter under WSL, so it ran only on its CPU renderer (**V**). |

The native Linux kit, `D:\bridge-linux-live-kit` (2,819 checksums, approved on 2 December), would measure all of this on the real AMD and NVIDIA GPUs. **Its results folder is empty: it has not been run.**

### 3.4 WebRTC voice, video and screen sharing

| Capability | Electron | GPUI client | Tauri 2 | Slint / Iced |
|---|---|---|---|---|
| Voice through the production SFU | **M**: the MEDIA-11 acceptance batches pass on 09b | **V**: on 09b, the NATIVE gate markers `GPUI_VOICE_LIVE`, `GPUI_VOICE_DEVICES` and `GPUI_MANDATORY_VOICE` are 0. That covers live two-client voice on virtual PipeWire devices. | U: WebKitGTK WebRTC is unqualified; WebView2 is untested | U: no media engine |
| Echo cancellation, noise suppression, gain control | Chromium's own, in production | U: webrtc-rs has none, so libwebrtc would be needed | U | U |
| Camera video | **M**: the A12 packaged A/V run | U: only in a spike, not in the client | U | U |
| Screen share with system audio | **M**: in production | **V**, partial: a spike captured PipeWire video at 30.0 fps and audio from the sink monitor. The portal flow is untested. | U | U |
| Reporting host pauses separately from audio timing failures | not applicable | Verified on the native Linux VM on 9 December. 30 of 30 runs with an injected pause failed and were labelled host interference; none was labelled a product failure. | — | — |

### 3.5 Windows, Linux, macOS and Wayland

| Candidate | Windows | Linux X11 | Linux Wayland | macOS |
|---|---|---|---|---|
| Electron | **M**: native, D3D11 | **V** | **V** (WSLg) | U here; production builds exist |
| GPUI | U: type-checked only | **V** (lavapipe) | **V**, and only with the local `xdg_wm_base` v1 patch | U |
| Tauri 2 | U: WebView2 is blocked on the owner's PC; WebView2 158 is present on the Azure Windows VM | **V** | **V** | U |
| Slint | U | **V** | **V** | U |
| Iced | U | **V** | Exits after the first frame (**V**) | U |

No candidate has evidence from physical Linux, a physical Wayland compositor (GNOME or KDE) or macOS.

**Windows build, 10 December (Azure Windows VM: Server 2025, no GPU, Rust 1.100.1, MSVC 14.44).** All four alternatives now build natively for Windows in release mode with exit 0, including GPUI's DirectX 11 renderer. Binary sizes:

| Binary | Size |
|---|---|
| bench-gpui | 6.4 MB |
| bench-gpui-chat | 7.2 MB |
| bench-iced | 9.6 MB |
| bench-slint | 12.6 MB |
| bench-tauri | 8.5 MB |

The fixture regenerated on the VM matches the local hashes. None of the alternatives can run the workloads there yet, because run-command executes as SYSTEM in session 0, where there is no desktop compositor:

| Candidate | Session-0 result |
|---|---|
| Electron | Completes in software (Basic Render Driver); frames timer-paced, so not a presentation measurement. |
| GPUI | Creates a Direct3D 11.1 device on the Basic Render Driver, then fails creating presentation resources (DXGI 0x887A0022). |
| Iced | wgpu: "Invalid surface"; tiny-skia: no frame in 90 s. |
| Tauri | WebView2 cannot start (0x80080005). |
| Slint | No OpenGL driver, so it falls back to software rendering, which lacks the rendering notifier the benchmark uses. This one is a VM limitation, not a session-0 one. |

Running the workloads needs an interactive desktop session on the VM. Evidence: `.evren-handoff/codex-20261122/continuation/evren-takeover/windows-vm-desktop-bench-build-20261210.log` and `windows-vm-desktop-bench-session0-20261210.log`.

### 3.6 Security and process isolation

| Candidate | Strengths | Gaps |
|---|---|---|
| Electron | Sandboxed renderer with `contextIsolation` and no Node in the renderer; navigation and permission policies; IPC sender checks; a signed-update policy. The Electron contract suite is part of PRODUCT (**M**). | Inherits Chromium's attack surface, so Bridge must keep up with Electron security releases. |
| GPUI client | Memory-safe Rust and no web content engine, so the UI has no script-injection surface. Drafts are encrypted through the OS keystore (`GPUI_DURABLE_DRAFTS` = 0). | No sandbox split, no code signing and no signed update chain yet. Depends on a vendored, patched, pre-1.0 GPUI (**V**). |
| Tauri 2 | Rust host with a command allow-list. | The renderer is the OS WebView, so its security patches follow the OS release cycle rather than Bridge's (**U** for Bridge). |
| Slint / Iced | Same as GPUI in principle. | Nothing built (**U**). |

### 3.7 Accessibility

| Candidate | Evidence | Missing |
|---|---|---|
| Electron | The client accessibility tests run inside PRODUCT (**M**). | No run with a physical screen reader (P9-09 is blocked). |
| GPUI | AccessKit support is a local patch to six files (`prototypes/gpui-spikes/vendor/PATCHES.md`). On 09b, the AT-SPI history, keyboard and persistence gates pass under WSLg (**V**). | The Orca listening test and Windows UIA with NVDA have **not been run**. |
| Tauri 2 | Would inherit the WebView's accessibility. | Unmeasured for Bridge (**U**). |
| Slint / Iced | — | Not audited. |

### 3.8 Feature parity

- **Electron:** the whole product, which passed PRODUCT on 09b.
- **GPUI client:** has these features:
  - login;
  - servers and channels;
  - paged history;
  - sending with acknowledgement;
  - reconnect and refusal handling;
  - encrypted durable drafts;
  - voice;
  - AccessKit.

  Still missing:
  - edits, deletes and reactions;
  - attachments and DMs;
  - video and screen share inside the client;
  - notifications, tray, deep links and updater;
  - 2FA and password masking;
  - activities and an offline store equal to the web client's.

  For scale: the Rust code (client, voice and shared services) is about 26,000 lines. The web client's `js/` and `activities/` folders hold about 58,700 lines.
- **Tauri 2:** would reuse the Svelte UI unchanged. The host would need porting: IPC, updater, tray, deep links and permissions.
- **Slint / Iced:** benchmark list only.

### 3.9 Installer size and automatic updates

| Candidate | Shipped | System dependency | Updates |
|---|---|---|---|
| Electron | 327 MB runtime (Linux) / 357 MB (Windows), plus the app | none | `electron-updater` with a signed-update policy, in production |
| GPUI | 13.5–15.9 MB | Vulkan driver | none built |
| Tauri 2 | 7.1 MB | WebKitGTK stack, about 136 MB installed (Ubuntu); WebView2 (Windows) | Tauri's own updater. It uses a new key format, so existing update signatures do not carry over. |
| Slint | 18.6 MB | OpenGL driver | none built |
| Iced | 12.6 MB | — | none built |

No installer, delta update or rollback has been built for any candidate other than Electron (**U**).

### 3.10 Long-term maintainability

- **Electron:** no migration cost. Bridge must follow Electron's release cadence and keep shipping the large runtime.
- **GPUI:**
  - Pre-1.0, with API churn. Its upstream repository moved on 30 November.
  - Three local patches must be maintained: Wayland `xdg_wm_base` v1, `xattr` and AccessKit.
  - The spike estimate is **38–56 engineer-weeks** for text input, accessibility, the media engine and screen share alone. That excludes the rest of the UI, packaging, signing and updates.
  - The shared Rust services in `rust/` are useful whichever shell wins.
- **Tauri 2:** a thin host to maintain, but three WebView engines to qualify for media.
- **Slint:** its licence conditions must be checked before any commitment.
- **Iced:** upstream describes itself as experimental.

## 4. Scores with today's evidence

The weights are those in the evaluation's [matched benchmark requirements](DESKTOP-ARCHITECTURE-EVALUATION.md#matched-benchmark-requirements). Scores run from 0 to 5. They are judgements from the evidence above, not measurements. Unproven capability is not scored as failure.

Two scores changed since 1 December, both for GPUI:
- **Features 1 → 2:** the real client, with messaging, durable drafts, AccessKit and voice, passed the 09b NATIVE gate.
- **Media 0 → 1:** live voice through the SFU, on virtual devices only.

| Criterion (weight) | Electron | GPUI | Tauri 2 | Slint | Iced |
|---|---|---|---|---|---|
| Features and reliability (25%) | 5 | 2 | 3 | 1 | 1 |
| Performance (20%) | 3 | 4 (hardware unproven) | 1 | 4 | 2 |
| Media (20%) | 5 | 1 | 2 | 0 | 0 |
| Compatibility (15%) | 4 | 2 | 3 | 3 | 1 |
| Security (10%) | 4 | 3 | 3 | 3 | 3 |
| Maintenance and migration (10%) | 5 | 1 | 3 | 2 | 1 |
| **Weighted** | **4.35** | **2.20** | **2.40** | **2.00** | **1.20** |

### Finding

The evidence does not yet support a final decision either way.

- **Against migrating now:** no alternative has met the media, accessibility, compatibility and update requirements. Under the evaluation's own rule, a critical media or accessibility gap rules out a migration recommendation.
- **Against settling on Electron permanently:** GPUI's measured advantages on CPU rendering are large and repeatable:
  - about a fifth of Electron's memory;
  - about 4× faster startup;
  - about 12× faster channel switching;
  - flat memory over the session.

  Its cost under hardware rendering is the open question.
- **Tauri 2 on Linux** failed the chat workload outright: 8 fps, with 96% of frames dropped. It stays open only for Windows and macOS, and that would mean a different web engine on each OS.
- **Slint** had the lowest CPU cost on the GPU, but has no Bridge client and no media or accessibility work.
- **Iced** showed no hardware rendering path and was not stable on Wayland here.

### Recommendation

1. Keep Electron as the production shell of 20261209b.
2. Keep GPUI with shared Rust services as the leading long-term candidate.
3. Make the final decision once the pass marks in section 5 are met or failed.

## 5. What a final decision needs

Each measurement is reproducible and has a pass mark.

| # | Measurement | Pass mark | Needs |
|---|---|---|---|
| 1 | Native Linux GPU run of the live-USB kit on AMD and NVIDIA, under Wayland and X11. Workloads: list, chat, uncapped, cold start, refresh-rate sweep, 60-minute sessions, battery. | GPUI's chat CPU at or below Electron's on the GPU; frame p99 ≤ 17 ms at 60 Hz; no renderer fallback (`softwareOrWrongGpuRuns` = 0) | **The owner boots the USB.** The kit is ready (`D:\bridge-linux-live-kit\START-HERE.md`) and never mounts an internal disk. |
| 2 | Production-equivalent run: the 09b Electron app and the 09b GPUI client against one frozen 09b server. Same account, same seeded community, same scripted session: login, channel switch, message stream, composing, voice with 2, 5 and 10 participants. | Report both. No pass mark until (1) is known. | Can run in WSL now, with software rendering, reported as **V**. Repeat on native Linux with (1). |
| 3 | Native Windows builds of GPUI (DirectX 11), Tauri (WebView2), Slint and Iced on the existing Azure Windows VM. That VM has Smart App Control off, WebView2 158, 2 vCPU, 16 GB RAM and Hyper-V video, so rendering is software only. | Each builds, starts and completes the workloads. Memory and startup are recorded as Windows/software results. | Toolchain installed and all four candidates built on 2026-12-10. **Runs need an interactive desktop session on the VM:** autologon of a benchmark account with a VM restart, or owner RDP restricted to the owner's IP. Either needs owner approval. |
| 4 | Orca listening test (Linux) and NVDA (Windows) on the GPUI client | Every step in `ORCA-SCRIPT.txt` is announced | The physical session from (1); NVDA also needs (3). |
| 5 | Video and screen share in the GPUI client, with echo cancellation, noise suppression and gain control (libwebrtc) | The MEDIA-11-equivalent scenarios pass from a native client | Engineering work; see the estimate in 3.10. |
| 6 | macOS (Metal) for any candidate | The same workloads | A Mac. None is available. |
| 7 | Signed installer and update, with rollback, for the chosen candidate | The same policy as `docs/DESKTOP_AUTO_UPDATE.md` | Signing credentials, from the owner. |

Item 2 can start without approval and is the next step of this workstream. Items 1, 3, 6 and 7 need the owner.

## 6. Reproducibility

- **Benchmark sources and runners:** `prototypes/desktop-bench/`, including the run scripts, `configs-*.json` and the summarisers.
- **Raw data:** `prototypes/desktop-bench/results/`.
- **GPUI client:** `prototypes/gpui-client/`. Its gate results are in the 09b NATIVE receipt, `D:\bridge-build\integration\bridge-codex-native-takeover-20261209b\207ad728…\run.LIT9mhog\` (`NATIVE.log`, `NATIVE.pass`).
- **Spikes:** `prototypes/gpui-spikes/` and [GPUI-CAPABILITY-SPIKES.md](GPUI-CAPABILITY-SPIKES.md).

Writing this document changed no production code, gate or candidate.

## 7. Windows interactive benchmark (10 December, evening)

**Setup.**
- **Host:** the Azure Windows VM, inside the owner's RDP desktop (session 2, `bridgewinadmin`). The runs were started as one-shot scheduled tasks with the interactive logon type, so no password was stored. Nothing was restarted, and autologon was not enabled.
- **Hardware:** 2 vCPU, 16 GB, High performance power plan.
- **Display:** RDP at 1920×1080, reported at 32 Hz. Every presented frame rate is therefore capped near 32 fps, the same for every candidate.
- **No GPU.** The renderer logs show that Electron (both configurations), Tauri (WebView2) and GPUI all drew through Microsoft's Basic Render Driver (WARP, a CPU implementation of Direct3D 11). Iced used wgpu (on the same software device) or its tiny-skia CPU renderer. **Every number in this section is software rendering.** The hardware-accelerated evidence is unchanged from section 3.3 and the live-USB kit.

**Method.**
- The workloads are identical to the earlier runs: the seeded 10,000-message list, and the 2 × 2,000-message chat workload.
- 10 rounds per configuration, with the order rotated each round. All configurations interleave in one matrix (`run-win-matrix.ps1`).
- Process-tree samples every 150 ms.

**Data quality.**
- A first matrix (`win-rdp-10r-20261210`) silently lost memory and CPU samples for single-process apps. The cause was a PowerShell 5.1 `.Count` bug in the runner, now fixed. That matrix is kept as evidence but not used.
- The figures below come from the rerun, `win-rdp-10r-b-20261210`.

### List workload (median [min–max] of 10 runs)

| Configuration | Complete | Start (ms) | fps | Frame p99 (ms) | Idle working set (MB) | CPU while scrolling (cores) | Processes |
|---|---|---|---|---|---|---|---|
| Electron (WARP) | 10/10 | 824 [791–919] | 32 (display cap) | 31.4 | 292 [291–298] | 0.01 | 4 |
| Electron `--disable-gpu` | 10/10 | 829 | 32 | 31.4 | 291 | 0.00 | 4 |
| Tauri 2 (WebView2, WARP) | 10/10 | 1,929 [1,871–2,667] | 32 | 31.4 | 323 | 0.11 | 7 |
| GPUI (DirectX 11 on WARP) | 10/10 | 256 [249–269] | 11.9 [11.0–12.0] | 95 | 63 | 1.41 | 1 |
| Iced (tiny-skia CPU) | 10/10 | 155 [149–167] | 45.4 (not capped; 11% dropped) | 46.5 | 32 | 0.92 | 1 |
| Iced (wgpu on WARP) | 10/10 | 542 | 9.3 | 131 | 61 | 0.29 | 1 |
| Slint | **0/10** | — | — | — | — | — | — |

Slint failed in every run. The VM has no OpenGL, so Slint falls back to its software renderer, which does not provide the frame-timing hook this benchmark uses. That is a limitation of the benchmark's instrumentation on this VM, not a measured Slint defect.

### Chat workload (median of 10 runs)

| Configuration | Start (ms) | Channel switch, 2,000 msgs (ms) | Message to frame p50/p95 (ms) | Messages shown of 200 | fps | Frame p99 (ms) | Idle working set (MB) | Total CPU (s) |
|---|---|---|---|---|---|---|---|---|
| Electron | 1,016 | 63 | 17 / 30 | 199 | 32 | 35 | 403 | 6.7 |
| Electron `--disable-gpu` | 965 | 64 | 17 / 24 | 200 | 32 | 34 | 403 | 6.7 |
| Tauri 2 (WebView2) | 2,134 | 62 | 18 / 24 | 200 | 32 | 34 | 429 | 8.4 |
| GPUI | 284 | 75 | 33 / 78 | 134 | 11.6 | 244 | 68 | 17.8 |

**Key-to-frame latency was not obtained on the VM.** Windows refused to bring the app window to the foreground for the background task that injected the keys (`focusedForKeys=False`), so none of the 30 injected keys reached any candidate. The typing phase still waited the same 12 s in every run. The WSL measurements in section 3.2 remain the only key-latency evidence.

### Accessibility: what Windows UI Automation exposes (3 repetitions each, identical every time)

| Candidate | List window | Chat window |
|---|---|---|
| Electron, no assistive technology detected | 9 empty panes | 9 empty panes |
| Electron with `--force-renderer-accessibility` (the state with NVDA running) | 49 text elements including the first message; editable document | about 13,000 elements; editable composer |
| Tauri 2 (WebView2) | 49 text elements including the first message; editable document | 9 empty panes 2 s after first frame |
| GPUI benchmark build (no AccessKit) | nothing (0 elements) | nothing |
| Iced | nothing | — |

The Bridge GPUI client carries the AccessKit patch, but its Windows (UIA) adapter has only been type-checked. No physical NVDA run has been made for any candidate.

### Voice, video and screen sharing

None of the five benchmark prototypes contains a media engine, so there is nothing to measure on this VM, which also has no audio or camera devices. The media evidence is unchanged from section 3.4:
- **Electron:** production MEDIA-11 pass on 09b.
- **GPUI client:** live two-client voice on virtual Linux devices.
- **Everything else:** unmeasured.

### What the Windows run changes

- **Windows compatibility.** All four alternatives build natively. Electron, Tauri, GPUI and Iced complete identical workloads on Windows. GPUI's DirectX path works.
- **Memory and startup.** Under software rendering the native toolkits again use a fraction of Electron's memory:
  - GPUI 63 MB and Iced 32 MB, against 292 MB for Electron and 323 MB for Tauri;
  - startup 155–542 ms, against 824 ms (Electron) and 1,929 ms (Tauri).
- **Frame rate.** In software, Chromium's compositor holds the display rate at almost no CPU. GPUI on WARP manages only 12 fps while using 1.4 cores, and drops a third of the streamed chat messages. That is the opposite of the WSL CPU-rendering result for GPUI (60 fps on lavapipe). GPUI's Windows renderer depends on a real GPU, so its frame-rate case still rests entirely on hardware that has not been measured.

### Ranking with all evidence to date

The criteria weights are those of section 4. Scores run from 0 to 5 and are judgements from the evidence.

Changes against section 4:
- **GPUI:** compatibility 2 → 3 (native Windows build and run); performance 4 → 3 (best memory and startup, worst software frame rate and CPU on Windows; hardware unmeasured).
- **Iced:** compatibility 1 → 2 (Windows works).
- **Tauri:** performance 1 → 2 (fine on Windows apart from the slowest startup; collapsed on Linux WebKitGTK).

| Rank | Candidate | Features (25%) | Performance (20%) | Media (20%) | Compatibility (15%) | Security (10%) | Maintenance (10%) | **Weighted** |
|---|---|---|---|---|---|---|---|---|
| 1 | **Electron** | 5 | 3 | 5 | 4 | 4 | 5 | **4.35** |
| 2 | Tauri 2 | 3 | 2 | 2 | 3 | 3 | 3 | 2.60 |
| 3 | GPUI + shared Rust services | 2 | 3 | 1 | 3 | 3 | 1 | 2.15 |
| 4 | Slint | 1 | 4 (Windows unmeasured) | 0 | 3 | 3 | 2 | 2.00 |
| 5 | Iced | 1 | 2 | 0 | 2 | 3 | 1 | 1.35 |

### Recommendation

**Electron, with shared Rust services behind it, is the best-supported desktop architecture on the evidence available.** It is the only candidate that passes the media, accessibility and feature requirements, and it holds the display rate at the lowest CPU in software rendering on both Windows and Linux. Its costs are measured and real:
- 4–9× the memory of the native toolkits;
- a 300+ MB runtime;
- startup that is slower than GPUI's and Iced's.

**No migration is recommended now.** The decision rule of the evaluation still applies: a critical media or accessibility gap rules out migrating, and GPUI has both.

GPUI keeps its place as the long-term candidate only on the strength of its memory and startup. Three results would change the ranking:
1. hardware-GPU frame rate and CPU from the live-USB kit (section 5, item 1);
2. GPUI video and screen share in the Bridge client;
3. NVDA and Orca passes on the GPUI client.

Tauri is not recommended: on Linux WebKitGTK it fails the chat workload, so it would split Bridge across engines.

Production 20261209b was not changed.
