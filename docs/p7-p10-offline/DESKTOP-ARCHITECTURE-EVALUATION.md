# Bridge desktop architecture evaluation

2026-11-28. Electron and Svelte 5 remain the production desktop baseline under ADR-0014. The choices below record current upstream capabilities and the work each candidate needs for a comparable Bridge build.

| Candidate | Production surface it could reuse | Bridge work needed to qualify |
|---|---|---|
| Electron + Svelte 5 | Current Svelte app, Chromium media and client traces, platform IPC, installers, signing and updates | Baseline on each actual compositor and OS. Record process-tree resource use, current browser/renderer and native media performance. [Electron Wayland engineering notes](https://www.electronjs.org/blog/tech-talk-wayland) |
| Tauri 2 + Svelte 5 | Same compiled Svelte UI and web protocols | Implement equivalent IPC, navigation, updater, tray, credentials and deep-link policy. Qualify capture, WebRTC and SFU on WebKitGTK, WKWebView and WebView2. Systems with different WebView/driver builds need distinct runs. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) · [Tauri Linux graphics](https://tauri.app/develop/debug/linux-graphics/) |
| Rust + GPUI | Server API contracts and shared fixtures. GPUI exposes Linux X11/Wayland, macOS and Windows backends. | Build a new UI and native media pipeline with the same security, offline and accessibility behavior. Pin the pre-1.0 framework and verify Linux driver and compositor combinations. [GPUI upstream README](https://raw.githubusercontent.com/zed-industries/zed/main/crates/gpui/README.md) |
| Rust + Iced | Server API contracts and shared fixtures. Iced includes a cross-platform widget set, a WGPU renderer and a software renderer. | Same native pipeline as GPUI. Prove window lifecycle, virtualization, input, semantic accessibility and system integration. Upstream describes Iced as experimental. [Iced upstream README](https://github.com/iced-rs/iced#readme) |
| Rust + Slint | Server API contracts and shared fixtures. Slint supports the three desktop operating systems. | Same native pipeline as GPUI. Verify the toolkit's license conditions, Linux rendering and accessibility backends, rich message handling and media surface composition. [Slint upstream platform and licensing overview](https://slint.dev/faqs) |
| Electron + shared native service | Current Svelte and Chromium client with a separately benchmarked native module for one constrained workload | Specify the IPC trust boundary, crash and reconnect behavior, permissions and package impact. A module-only experiment measures the module, with full desktop baseline retained. |

## Discord comparison

Discord's Project Phoenix announcement describes a Rust-based client that aims to replace Electron and React Native. It describes shared Rust application code and native mobile interfaces, with user testing planned. Discord's CTO identifies GPUI and describes Discord-specific patches. Public release, independently reproduced performance and Bridge-equivalent media behavior were unverified for this evaluation. [Discord Project Phoenix announcement](https://www.youtube.com/watch?v=zgdPbgWaobQ) · [Discord CTO's architecture post](https://x.com/svishnevskiy/status/2118081920194203799) · [Readable mirror of the post](https://nitter.cf/svishnevskiy/status/2118081920194203799)

On November 30 the new upstream `zed-industries/gpui` repository contained its announcement README. The published crate still identifies the Zed repository as its source. A GPUI Bridge prototype needs to pin the actual source and toolchain before measurement. [GPUI repository](https://github.com/zed-industries/gpui) · [GPUI crate manifest](https://github.com/zed-industries/zed/blob/main/crates/gpui/Cargo.toml)

Discord Engineering describes its current Linux Wayland capture path using the system picker and PipeWire. It reports hardware encoding using VA-API on supported Intel/AMD devices and NVENC on supported NVIDIA devices, a portal-based push-to-talk path, and gamescope work. Application-specific audio on Wayland is described as continuing work. Treat these as vendor-reported surfaces until measured with actual equivalent workloads. [Discord Linux engineering report, 2026-11-12](https://discord.com/blog/discord-linux-a-year-of-upgrades)

| Comparison | Bridge evidence | Discord measurement |
|---|---|---|
| Messaging latency, reliability and load | The v25 local one-node lab has measured limits. Use the same scripted workload, client-side timestamps and comparable network for a direct test. | Unverified |
| Voice, camera and screen sharing | A12 packaged Windows Electron and Edge exchanged generated bidirectional A/V. Current Linux evidence is recorded in the Linux matrix. | Latency and quality unverified |
| CPU, RAM, GPU and power | Equivalent release-build workload and process-tree measurements pending. | Unverified |
| Gaming and Linux desktop | Experimental out-of-process overlay on Windows/macOS with contract evidence, and Ubuntu/WSL startup evidence. Linux session behavior varies by compositor. | Vendor reports as above. Direct result unverified. |
| Offline, accessibility, privacy and community management | Use acceptance tasks from P7 and the requirements matrix, with actions, outcomes and OS tools named. | Unverified |

## Matched benchmark requirements

1. Build each isolated candidate in release mode against one frozen Bridge server, recorded binary and source hashes, fixture and normalized feature set. Tauri can reuse the built Svelte renderer. A native UI candidate needs the same user journeys, network and media paths. A partial prototype can report its local workload with explicit limitations.
2. Record host, OS version, physical/VM/WSL environment, compositor, architecture, display settings, driver, power mode, build/runtime versions and network shaping. Interleave candidate runs on the same host. Keep cold and warm starts distinct, with fixed warm-up periods and equal measurement windows.
3. Measure first interactive paint, idle and active process-tree RAM/CPU, GPU, energy, package bytes, input-to-paint and scroll frame times. Use a seeded 10,000-message channel, fixed message and attachment sizes and the same scroll actions. Aggregate independent launches by p50/p95 and by p99 when there are enough samples to estimate it. Record sample counts, raw observations, failures, timestamp source and instrument resolution.
4. Repeat the same 2-, 5- and 10-participant voice scenarios where supported. Include camera, screen and application audio, fixed resolution and codec restrictions, a recoverable transport impairment, and all joins and leaves. Collect sender and receiver audio/video statistics, packet loss, jitter, frame rate, CPU/GPU, eligibility for hardware encoding and time to recover. Connection or device failures count as outcomes.
5. Qualify permission boundaries and hardened packaging, Linux/Windows/macOS native behavior, keyboards and system accessibility, and then score feature completeness/reliability 25%, performance 20%, media 20%, compatibility 15%, security 10%, and maintenance/migration 10%. Critical security, media and compatibility failures preclude a migration recommendation. Compare only equivalent workloads.

The available Windows and WSL Ubuntu environments had no discoverable Rust toolchain or Tauri package cache. A first-run baseline compiled the current Bridge shell and reused the retained Electron 42.11.18 binary. The startup probe passed 20/20 fresh-profile launches under WSLg. Process launch to observed native Wayland readiness was p50 580 ms and p95 710 ms with 50 ms polling and an uncontrolled OS disk cache. This sample covers the unpackaged connection window and leaves authenticated app startup and media workloads unmeasured. Equal-feature alternatives and release-build comparisons are pending. [Linux compatibility matrix](../P7_LINUX_DESKTOP_COMPATIBILITY.md) · [Raw startup evidence](../../.evren-handoff/codex-20261122/continuation/evren-takeover/desktop-wayland-wslg-20261128-benchmark.log)

## 1 December 2026: first matched benchmark (list workload only)

Electron remains the production shell. This run measures one bounded workload and does not qualify any alternative.

**Workload.** The same seeded 10,000-message channel (`prototypes/desktop-bench/generate-fixture.mjs`, seed 1) in a 1200 x 800 window, virtualised 64 px rows. Each run: first frame, 5 s idle, 10 s scripted scroll at 3,000 px/s, 5 s idle, exit. Electron 42.11.18 and Tauri 2 load the identical HTML/JS list. GPUI 0.2.2, Iced 0.14.0 and Slint 1.19.1 draw the same rows natively. Rust 1.100.1 release builds (LTO, stripped). Sources and raw data: `prototypes/desktop-bench/`.

**Environment.** WSL2 Ubuntu 24.04 under WSLg on an AMD Ryzen 7 7735HS laptop (23.2 GB RAM). Software rendering only (Mesa llvmpipe/lavapipe; no GPU driver in this distribution). Every app ran as the desktop user with sandboxing on, on X11 through XWayland. 10 rounds, order rotated each round, a fresh profile per launch, sampled every 150 ms from `/proc` (RSS and PSS of the process tree, user+system CPU).

**Results** (median of runs; p95 across runs in brackets):

| Metric | Electron | Tauri 2 | GPUI | Iced | Slint |
|---|---|---|---|---|---|
| Completed runs | 10/10 | 10/10 | 10/10 | 10/10 | 9/10 |
| Launch to first frame (ms) | 483 [548] | 1,692 [1,788] | 217 [266] | 529 [564] | 1,308 [1,359] |
| Idle memory, PSS (MB) | 309 | 372 | 150 | 162 | 174 |
| Idle memory, RSS (MB) | 597 | 532 | 160 | 166 | 180 |
| Processes | 7 | 3 | 1 | 1 | 1 |
| Idle CPU (% of one core) | 1.2 [31] | 322 [377] | 3.5 [99] | 4.9 [5.8] | 0 [59] |
| CPU while scrolling (% of one core) | 53 | 361 | 369 | 266 | 112 |
| Scroll frame rate (fps) | 60.0 | 37.7 | 59.5 | 212 (not vsync-capped) | 62.1 |
| Frame interval p99 (ms) | 16.8 | 31.1 | 16.8 | 6.8 | 17.5 |
| Shipped binary (MB) | 312 (runtime folder) | 6.7 (+ system WebKitGTK) | 13 | 13 | 18 |

**Compatibility findings**
- On native Wayland (WSLg compositor) Electron, Tauri and Slint completed the workload. GPUI 0.2.2 panicked (`UnsupportedVersion` in its Wayland client). Iced 0.14's GPU renderer could not open a device and its Wayland connection broke.
- GPUI 0.2.2 does not build on Linux with current `libc` (`zed-async-tar` → `xattr` 0.2.3 uses the removed `ENOATTR`). A one-line local patch was needed (`prototypes/desktop-bench/vendor-xattr.sh`).
- On this Windows host, Smart App Control blocks the build scripts that Rust compiles, so no Rust prototype could be built for Windows. Windows and macOS results are missing.
- One Slint run started scrolling but presented no frames until the 90 s limit.

**What this does and does not show**
- With software rendering, Chromium's compositor scrolled at the display rate using the least CPU; the GPU-API toolkits paid for rendering on the CPU. GPU-accelerated desktops may rank them differently.
- WebKitGTK (Tauri) used more than three cores while idle and dropped below 40 fps.
- The native toolkits used about half of Electron's memory and started fastest, apart from Slint.
- No candidate implements Bridge's features here: no network, authentication, media, accessibility, offline store, installer, signing or updates. Under this document's scoring, performance is 20% and these cover the other 80%.
- **Electron stays production.** No alternative has shown the compatibility, media, security and feature completeness this document requires. Next useful measurements: the same workload on a GPU-accelerated Linux desktop and on Windows, then a media scenario in Tauri's system WebViews.

## 1 December 2026 (evening): hardware-accelerated evaluation

Electron remains the production shell; nothing here migrates Bridge. The owner asked for GPUI to be judged on real GPU rendering, not on the software-rendering run above. Everything below is reproducible from `prototypes/desktop-bench/` (scripts named inline); raw data is in `prototypes/desktop-bench/results/` and `D:\bridge-desktop-bench\results\`.

### Correction to the run above

The run above described every candidate as "software rendering only". That was wrong for some of them. As the desktop user, the WSL distribution already had hardware OpenGL through Mesa's D3D12 driver, so the OpenGL-based candidates (Electron, Tauri, Slint) may have used the GPU. Only Vulkan was software: Ubuntu's Mesa has no Dozen driver, so the Vulkan device was llvmpipe/lavapipe. That disadvantaged GPUI and Iced. Those numbers stay as recorded, but the comparison was not like-for-like.

### Hardware and environment

| Item | Value |
|---|---|
| CPU | AMD Ryzen 7 7735HS, 8 cores / 16 threads, 23.2 GB RAM |
| Integrated GPU | AMD Radeon 680M (driver 32.0.21045.5002); it drives the laptop panel |
| Dedicated GPU | NVIDIA GeForce RTX 4060 Laptop, 8 GB (driver 617.42); hybrid graphics, its frames are copied to the AMD-driven panel |
| Display | 1920 x 1080, 125% scaling, 60-144 Hz with dynamic refresh. Windows reported 60 Hz early in the session and 144 Hz during the Windows runs; the Windows Electron runs presented at about 130-144 fps. |
| Power | Windows "Balanced" plan. On battery (43%) for the WSL GPU run; on mains (charging, 97%) by the time the Windows Electron run finished. The WSL and Windows numbers are therefore not directly comparable with each other. |
| Linux side | Windows 11 26300, WSL2 Ubuntu 24.04, WSLg (Weston, presented to Windows over RDP at a fixed 60 fps), Mesa 25.2.8 |
| Not available | A second display, a 120 Hz-only mode, a hardware power meter, macOS (Metal), native Linux on this laptop |

### How hardware use was verified

- **OpenGL (WSL):** Mesa D3D12 (`GALLIUM_DRIVER=d3d12`), with the adapter chosen by `MESA_D3D12_DEFAULT_ADAPTER_NAME=NVIDIA|AMD`.
- **Vulkan (WSL):** Mesa's Dozen driver (Vulkan on D3D12), built from the signed Mesa 25.2.8 release into `/opt/mesa-dzn` without touching the system Mesa (`build-dozen.sh`; tarball signature by Eric Engestrom, fingerprint 5755 1DE1 5B96 8F63 41C2 48F6 8D8E 31AF C324 28A6). Dozen reports itself as non-conformant (Vulkan 1.2).
- **Per-run proof:** `gpu-sampler.ps1` records Windows GPU counters every second while each application runs. It records 3D-engine and other-engine use and dedicated memory per adapter, plus NVIDIA power and utilisation from `nvidia-smi`. `summarize-gpu.mjs` attributes the samples to each run.
- **Adapter mapping:** adapters were identified under a known load: NVIDIA `…12def`, AMD `…10e2b`, and the Microsoft software rasteriser (WARP) `…12d76`. Any activity on WARP would reveal a software fallback.
- **Self-reports:** Electron logs its WebGL renderer and Chromium's `gpu_compositing` status in every run. Tauri's WebKitGTK masks its renderer ("Apple GPU"), so only the counters prove its GPU use.
- **Software fallbacks detected:**
  - Iced asked for Vulkan found no wgpu adapter on Dozen. Forcing `ICED_BACKEND=wgpu` fails with `GraphicsAdapterNotFound`, so the default build silently draws with its tiny-skia CPU renderer. **The "Iced on NVIDIA/AMD" rows below are software rendering.**
  - Electron on WSL's NVIDIA path fell back to software compositing in 8 of 10 runs (9 of 10 uncapped); on AMD it stayed on the GPU.
  - Native Windows Electron with `--disable-gpu` ran on WARP ("Microsoft Basic Render Driver"), visible on the WARP counters.

### Compatibility findings

| Candidate | WSLg Wayland | X11 (XWayland) | Hardware path reached here |
|---|---|---|---|
| Electron 42.11.18 | works | works | WSL: OpenGL via ANGLE on D3D12 (AMD reliable; NVIDIA mostly fell back to software). Windows: Direct3D 11 on AMD and on NVIDIA. |
| Tauri 2 (WebKitGTK 2.52.6) | works | works | WSL: OpenGL on D3D12, both GPUs. Windows (WebView2): blocked, see below. |
| Slint 1.19 (femtovg) | works | works | WSL: OpenGL on D3D12, both GPUs. |
| Iced 0.14 (wgpu) | exits cleanly after the first frame (no protocol error; unresolved) | works | **None**: wgpu finds no adapter on Dozen; tiny-skia software. |
| GPUI 0.2.2 | **fixed**: the panic came from WSLg offering `xdg_wm_base` version 1 while GPUI demands 2-5. Accepting version 1, which has every request GPUI sends, removes it (`vendor-gpui.sh`; local patch, not upstreamed). | works | **None**: Blade, GPUI's Linux renderer, needs Vulkan features Dozen lacks (inline uniform blocks, timeline semaphores, dynamic rendering) and rejects the device (`NoSupportedDeviceFound`). Its OpenGL ES backend (`--cfg gles`) creates a surfaceless EGL display that cannot present to a window (`BadNativeWindow`). GPUI therefore ran only on lavapipe (CPU Vulkan) here. |

- **No native Windows builds of the Rust candidates.** Smart App Control blocks every locally built, unsigned executable. That includes Rust build scripts and a trivial program cross-compiled in WSL (`sac-probe`, Code Integrity event 3077). So GPUI's real Windows renderer could not run (DirectX 11 with DirectWrite, which compiles its shaders with the installed Windows SDK `fxc.exe`), and neither could native Windows Tauri, Iced or Slint. Smart App Control was left on, as instructed.
- **Native Windows Electron does run.** Its binary is not Authenticode-signed, but Windows allows it on reputation.
- **What a hardware GPUI result needs**, without weakening this PC's protection, is one of:
  - native Linux on this laptop (for example from a live USB), with the NVIDIA or AMD driver;
  - a macOS machine (Metal);
  - Windows builds signed with a certificate Windows trusts (an external, paid credential).
- **120 FPS caps:** WSLg presents at 60 fps whatever the application does, so a 120 FPS cap cannot be tested on the Linux side. On Windows the panel ran at up to 144 Hz, so "capped" there means the display rate (about 130-144 fps). Uncapped runs disable Chromium's frame-rate limit and v-sync.

### Results: list workload on GPUs (WSL, 10 rounds, 110/110 runs complete)

The same 10,000-message list and 10 s scripted scroll as above, on X11 through XWayland; each application ran as the desktop user. Each configuration ran 10 times, interleaved and rotated. The table shows medians of runs. GPU columns are mean 3D-engine use on the named adapter while scrolling. Raw data: `results/gpu-10rounds-20261201/` (`summary-gpu.txt`, `summary-mem-cpu.txt`).

| Configuration | Renderer actually used | First frame (ms) | fps | Frame p99 (ms) | Dropped (>25 ms) | GPU 3D % | Idle PSS (MB) | CPU scrolling (% of a core) |
|---|---|---|---|---|---|---|---|---|
| Electron, AMD | ANGLE → D3D12, AMD | 905 | 60.0 | 16.8 | 0% | AMD 7.8 | 370 | 52 |
| Electron, NVIDIA | ANGLE → D3D12, NVIDIA (software compositing 8/10 runs) | 1,397 | 60.0 | 16.8 | 0% | NV 8.5 | 369 | 60 |
| Electron, `--disable-gpu` | CPU | 524 | 60.0 | 16.8 | 0% | — | 268 | 56 |
| Electron, NVIDIA, uncapped | mostly software compositing (9/10) | 1,405 | 680 | 17.4 | 0.4% | NV 9.5 | 370 | 344 |
| Tauri 2, AMD | WebKitGTK GL → D3D12, AMD | 2,562 | 59.9 | 21.0 | 0.2% | AMD 6.5 | 397 | 103 |
| Tauri 2, NVIDIA | WebKitGTK GL → D3D12, NVIDIA | 3,280 | 50.8 | 27.0 | 1.6% | NV 12.3 | 344 | 114 |
| Slint, AMD | femtovg GL → D3D12, AMD | 986 | 61.9 | 17.6 | 0% | AMD 6.5 | 186 | 20 |
| Slint, NVIDIA | femtovg GL → D3D12, NVIDIA | 1,389 | 62.0 | 17.4 | 0% | NV 8.0 | 184 | 28 |
| Iced ("AMD") | **tiny-skia CPU** (no wgpu adapter) | 1,161 | 87.8 | 15.9 | 0% | ~0 | 99 | 98 |
| Iced ("NVIDIA") | **tiny-skia CPU** | 1,142 | 86.4 | 18.0 | 0.1% | ~0 | 99 | 98 |
| GPUI | **lavapipe CPU Vulkan** (no hardware path, see above) | 216 | 59.9 | 16.8 | 0.3% | — | 135 | 378 |

No run used WARP. NVIDIA board power stayed between 2.2 and 5.9 W in every configuration, which is near idle for that GPU.

### Results: native Windows Electron (10 rounds per configuration)

Electron 42.11.18 on Windows 11 with the same list workload (`bench-win.ps1`, `run-benchmark.ps1`, `summarize-win-mem.mjs`). Raw data: `results/win-electron-20261201/`. Medians of complete runs.

| Configuration | Renderer (Chromium's report) | Complete | First frame (ms) | fps | Frame p99 (ms) | GPU 3D % | Idle working set / private (MB) | CPU scrolling (cores) | NVIDIA power (W) |
|---|---|---|---|---|---|---|---|---|---|
| Default (Windows picks) | D3D11, AMD (one run fell back to software) | 9/10 | 616 | 129.9 | 8.5 | AMD 6.0 | 322 / 173 | 0.64 | 2.1 |
| `--force_low_power_gpu` | D3D11, AMD | 8/10 | 623 | 129.5 | 8.5 | AMD 6.0 | 320 / 171 | 0.66 | 2.1 |
| `--force_high_performance_gpu` | D3D11, NVIDIA (frames copied to the AMD panel) | 6/10 | 1,046 | 129.1 | 8.6 | NV 2.0 (other engines 12.8), AMD 4.8 | 347 / 210 | 0.78 | 5.8 |
| NVIDIA, uncapped (no frame limit, no v-sync) | D3D11, NVIDIA | 7/10 | 908 | 862 | 2.3 | NV 3.0, AMD 8.0 | 346 / 209 | 3.27 | 9.1 |
| `--disable-gpu` | WARP ("Microsoft Basic Render Driver") | 8/10 | 533 | 143.5 | 7.1 | WARP 8 | 293 / 103 | 1.55 | 2.1 |

- **Incomplete runs:** 12 of 50 runs stopped presenting frames after scrolling began and hit the time limit (`complete=false`, kept in `runs.json`). They clustered after 20:47, while the desktop was in active use. Chromium pauses animation frames for windows it considers hidden (its default `backgroundThrottling`), which fits, but this was not proven. The configuration was not changed mid-run.
- **Dedicated GPU:** on this hybrid laptop it cost more startup time, memory and power, and gave no frame-rate benefit at the display rate.

### Results: chat workload (WSL, 10 rounds)

A closer Bridge workload, built identically in the web UI (`web/chat.html`, `web/chat-app.js`; Electron and Tauri load the same page) and in GPUI (`gpui-app/src/bin/bench-gpui-chat.rs`). The data is two channels of 2,000 seeded messages each. Messages have bold and italic runs and emoji (Noto Color Emoji), and every tenth carries an animated 48 x 48 GIF (`generate-fixture.mjs`). Each run:

1. First frame.
2. Four channel switches, each rebuilding the whole channel (not virtualised in either implementation).
3. 10 s of incoming messages at 20 per second, each appended and scrolled into view.
4. 30 real key presses at about 130 ms intervals into the composer.

Each time is read in the frame callback that follows the change (`requestAnimationFrame` on the web side, `on_next_frame` in GPUI): it marks when the frame was being prepared, not when light left the panel.

Key presses go through the X server (XTEST via `xdotool`) as the desktop user. WSLg hands keyboard focus only to the window in the foreground on the Windows desktop, which was in use, so delivery was all-or-nothing per run: 13 of 40 runs received all 30 keys and the rest none. The key latency is measured from the moment the injection tool starts, so it includes the tool's own start-up (median 27-42 ms for the whole tool call) and is an upper bound.

Configurations: Electron on the AMD GPU, Electron with `--disable-gpu`, Tauri on the AMD GPU, and GPUI on lavapipe (the only GPUI path here). 10 rounds, 40/40 runs complete. Raw data: `results/chat-10rounds-20261201/` (`summary-chat.json`, `runs-raw.tgz`).

| Metric (median of runs) | Electron, AMD GPU | Electron, CPU | Tauri 2, AMD GPU | GPUI, CPU (lavapipe) |
|---|---|---|---|---|
| Hardware check | `gpu_compositing enabled` 10/10; AMD 3D 6.5% | software 10/10 | AMD 3D 5.5% | AMD 3D 2.5% (presentation only) |
| Launch to first frame (ms) [range] | 909 [850-1,075] | 626 [602-658] | 3,240 [2,973-3,916] | 237 [213-243] |
| Channel switch, 2,000 messages (ms) | 72 | 62 | 504 | 5 |
| New message to frame, p50 / p95 (ms) | 4 / 8 | 4 / 15 | 44 / 49 | 3 / 7 |
| Messages shown in 10 s (of 200) | 200 | 200 | 84 | 197 |
| Frame rate while streaming (fps) | 60 | 60 | 8.3 | 59.9 |
| Frame time p50 / p95 / p99 (ms) | 17 / 20 / 24 | 17 / 19 / 21 | 125 / 138 / 175 | 16.7 / 16.8 / 16.8 |
| Dropped frames (> 25 ms) | 0.5% | 0.2% | 96.4% | 0.3% |
| Key to frame, p50 / p95 (ms), upper bound | 16 / 29 (30 keys, 1 run) | 15 / 29 (60 keys, 2 runs) | 27 / 44 (120 keys, 4 runs) | 20 / 27 (120 keys, 4 runs) |
| Memory after load, RSS (MB) | 703 | 613 | 638 | 152 |
| Peak RSS (MB) | 811 | 719 | 697 | 154 |
| Process-tree CPU for the whole run (s) | 6.9 | 11.7 | 23.1 | 66.3 |

What the chat numbers show:
- **GPUI** rebuilt a 2,000-message channel in 5 ms against Electron's 62-72 ms. It started about four times faster and used about a fifth of the memory. Its frame pacing was the steadiest of the four. All of that was achieved while rendering on the CPU.
- **GPUI's CPU cost** was nearly ten times Electron's on the GPU (66 s against 6.9 s). That is expected of lavapipe, which rasterises every frame on the CPU, and the GPUI prototype also redraws every frame while streaming. With a hardware Vulkan, Metal or DirectX path this cost should mostly move to the GPU, but that is unmeasured here, and it is the main open question for GPUI.
- **Electron** kept 60 fps and single-digit message latency on both GPU and CPU. Most of its memory is Chromium's process model (7-8 processes).
- **Tauri on WebKitGTK** collapsed under the same page: 8 fps, half a second per channel switch, and fewer than half the messages shown during the stream. A virtualised list would help Tauri (and Electron), but WebKitGTK is the engine Tauri ships on Linux.
- **Input latency** was similar across all four (medians 15-27 ms, upper bounds), with small samples. It does not separate the candidates.

### Results: cold start and long session (WSL, 10 rounds)

**Cold start.** Before each launch the runner drops the Linux page cache (`BENCH_COLD=1`, `echo 3 > /proc/sys/vm/drop_caches`). This is only partly cold: Windows may still cache the WSL virtual disk underneath. List workload, 3 s scroll, 10 rounds, 60/60 complete. Raw data: `results/cold-10rounds-20261201/`. Warm figures are from the GPU run above.

| Configuration | Cold: launch to first frame (ms, median) | Warm (ms) | Note |
|---|---|---|---|
| Electron, AMD | 4,033 | 905 | **Fell back to software compositing in 10/10 cold launches** (0/10 warm). The likely cause is that Chromium's GPU process initialises too slowly from a cold cache; an earlier chat smoke run with a 2.9 s start also came up in software. Not proven, and possibly specific to WSL's D3D12 path. Production Bridge on Linux should check this on real desktops, because the fallback lasts the whole session. |
| Electron, `--disable-gpu` | 2,755 | 524 | |
| Tauri 2, AMD | 5,314 | 2,562 | |
| Slint, AMD | 3,350 | 986 | |
| Iced (tiny-skia) | 1,920 | 1,161 | |
| GPUI (lavapipe) | 2,213 | 216 | Most of it is loading the Vulkan software driver from disk. |

**Sustained session.** Each run is a continuous 120 s scripted scroll of the list workload (`BENCH_SCROLL_S=120`, `configs-long.json`, `summarize-long.mjs`): 10 rounds per configuration, 40/40 complete. Memory is PSS of the process tree, averaged over the first and last 10 s of scrolling, with a least-squares slope over the whole scroll. This is minutes, not the hours a real session lasts, so it can show early growth but cannot rule out a slow leak. Raw data: `results/long-10rounds-20261201/`.

| Configuration | PSS first / last 10 s (MB) | Growth (MB) | Slope, median [max] (MB/min) | CPU (% of a core) | Frame p99, first / last minute (ms) | Dropped, last minute |
|---|---|---|---|---|---|---|
| Electron, AMD GPU | 383 / 407 | +22.8 | 4.7 [19.5] | 52 | 16.8 / 16.8 | 0% |
| Electron, CPU | 289 / 316 | +24.2 | 5.4 [8.5] | 57 | 16.8 / 16.8 | 0% |
| Slint, AMD GPU | 186 / 186 | 0 | 0 [0] | 19 | 17.2 / 17.2 | 0% |
| GPUI, CPU (lavapipe) | 136 / 137 | +0.8 | 0.5 [0.7] | 378 | 16.8 / 16.8 | 0.06% |

No configuration's frame times degraded between the first and last minute. Electron's memory was still rising after two minutes (about 5 MB/min); whether it levels off needs an hours-long run. Slint and GPUI were flat.

### Package and installation size

| Candidate | Shipped files | Also needs on the system |
|---|---|---|
| Electron 42 (Linux) | 327 MB runtime folder (Windows: 357 MB) + app | nothing beyond base desktop libraries (101 shared libraries linked) |
| Tauri 2 | 7.1 MB binary | WebKitGTK 4.1 + JavaScriptCore + GTK 3 + libsoup: about 136 MB installed on Ubuntu (129 shared libraries linked); WebView2 on Windows |
| GPUI 0.2.2 | 13.5 MB (list) / 15.9 MB (chat) | Vulkan driver (13 shared libraries linked) |
| Iced 0.14 | 12.6 MB | 5 shared libraries linked |
| Slint 1.19 | 18.6 MB | OpenGL driver (13 shared libraries linked) |

Installer formats, signing, auto-update and delta updates were not built for any candidate.

### GPUI capability audit (GPUI 0.2.2 source)

| Bridge need | GPUI 0.2.2 | Consequence |
|---|---|---|
| Screen readers (P9-09, a11y suites) | **No accessibility integration.** There is no AccessKit, so screen readers cannot read a GPUI window. | A hard requirement is unmet. It needs AccessKit integration in GPUI, or waiting for upstream. |
| Camera and screen-share video | Native video surface only on macOS (`CVPixelBuffer`). | On Windows and Linux every frame becomes a CPU-uploaded image. Zed handles its own screen sharing this way. |
| Media engine | None built in. Zed uses LiveKit's Rust SDK (libwebrtc). | Bridge uses mediasoup. The options are libmediasoupclient (C++) behind FFI, or a Rust port of mediasoup-client's handler logic over libwebrtc. Both are large, and neither reuses today's tested client. |
| Text input | IME support exists in the platform layers, but GPUI ships no ready-made text field (Zed's editor is a separate crate). | The composer, the 10-language UI and right-to-left text would need their own widgets. The chat prototype's composer is a key-append field only. |
| Animated GIF, images | Supported (GIF and WebP decoding, frame animation). | Shown working in the chat prototype. |
| Overlay, notifications, global shortcuts, tray | Not in GPUI; separate crates. Bridge's overlay is already an out-of-process window. | Rebuild per platform. |
| Spatial/Proximity Voice, Team Radio, system audio | Audio graph, HRTF panning and capture live in the media engine, not the UI toolkit. | Same work for any native shell; Electron reuses today's Web Audio implementation and its tests. |
| Offline store and sync | Shared Rust services fit well (SQLite, crypto). | Today's encrypted IndexedDB store and its tests would be reimplemented. |

### Bridge workloads not measured, and why

| Workload | Status |
|---|---|
| Voice and video, screen share, system audio, Spatial/Proximity Voice, Team Radio | Not measured in any non-Electron candidate: none has a media engine. Electron's media evidence is the existing voice-media suite (34 tests) and the A12 packaged A/V run. |
| Gaming overlay, notifications, global shortcuts | Not implemented in any prototype. |
| Accessibility | Electron passes the a11y suites. GPUI has no screen-reader support (above). Iced and Slint were not audited in this pass. |
| Offline storage and sync | Exists only in the Electron/Svelte client. |
| Power | No hardware meter. Only NVIDIA board power (from `nvidia-smi`) is reported; battery-drain tests were not run. |
| Integrated vs dedicated GPU for GPUI | Not possible here (above). |
| Input latency | Measured only in the WSL chat workload (key events injected through the X server); see the chat results. |

### Recommendation

This uses the weights from "Matched benchmark requirements" above. The scores (0-5) are judgements from the evidence in this document, not measurements. "Unproven" means this machine could not produce the evidence; it is not marked down as a failure.

| Criterion (weight) | Electron | GPUI + shared Rust services | Tauri 2 | Slint | Iced |
|---|---|---|---|---|---|
| Feature completeness and reliability (25%) | 5: the whole of Bridge runs and passes the gates | 1: list and chat prototypes only; no text field, accessibility or media | 3: reuses the Svelte UI, but its IPC, updater and permissions need porting | 1: list only | 1: list only |
| Performance (20%) | 3: steady 60/144 fps and low CPU on the GPU; 300-800 MB; software fallbacks on WSL (NVIDIA, cold start) | 4 on CPU rendering (fastest start, a fifth of the memory, 5 ms channel switch, steadiest frames); ten times Electron's CPU on lavapipe; **hardware unproven** | 1: 8 fps and 0.5 s switches in the chat workload; 2.5-3.3 s start | 4: lowest CPU while scrolling on the GPU (20%), 186 MB | 2: no GPU path here; software only |
| Media (20%) | 5: mediasoup client, A/V, screen share and spatial audio tested | 0 today: needs a native WebRTC/mediasoup engine | 2: WebKitGTK WebRTC unqualified | 0 | 0 |
| Compatibility (15%) | 4: Windows D3D11 on both GPUs, Linux X11/Wayland | 2: the Wayland issue was fixed locally; Linux renderer rejects non-conformant Vulkan; Windows and macOS unproven here | 3 | 3 | 1: exits on Wayland; no adapter on Dozen |
| Security (10%) | 4: sandboxed renderer, existing hardening | 3: memory-safe; signing and update chain not built | 3 | 3 | 3 |
| Maintenance and migration (10%) | 5: no migration | 1: pre-1.0, local patches, full UI rewrite | 3 | 2 | 1 |
| **Weighted (0-5)** | **4.35** | **1.75** | **2.40** | **2.00** | **1.20** |

**Decision: Electron stays the production shell.** This is not a finding that Rust is slower. Even on CPU rendering, GPUI beat Electron on startup, memory, channel switching and frame pacing, and those numbers support the owner's view that it is promising. But migrating requires capabilities GPUI does not have today: screen-reader accessibility, a media engine for Bridge's mediasoup calls, a text input stack and Windows signing. Its hardware-accelerated performance also remains unmeasured on this machine. Under this document's rule, a critical accessibility or media gap precludes a migration recommendation.

**Recommended next steps (each needs the owner's go-ahead):**
1. **Hardware GPUI numbers.** Run the same scripts (`bench-gpu.sh`, `configs-chat.json`) on native Linux from a live USB on this laptop (AMD and NVIDIA). This needs no change to Windows security. A Mac or a signed Windows build would cover the other renderers. The pass mark: GPUI's chat-workload CPU at or below Electron's on the GPU, with frame p99 of 17 ms or less.
2. **GPUI capability spikes**, each time-boxed:
   - AccessKit for a GPUI window, tested with NVDA and Orca on the message list and composer;
   - a two-party call through the existing mediasoup server from a native client (libmediasoupclient over FFI, or libwebrtc directly);
   - a text field with IME and right-to-left input.
   Any spike that fails keeps GPUI out of production.
3. **Shared Rust services now, behind Electron.** The offline store, crypto and sync logic can move to a Rust library called from Electron. That is useful whichever shell wins, and it is the lower-risk half of "native GPUI + shared Rust services + media engine".
4. **Fixes for Electron found by this evaluation:**
   - investigate the cold-start fallback to software compositing on Linux;
   - consider forcing the integrated GPU on hybrid laptops (the NVIDIA GPU added startup time, memory and power for no frame-rate gain);
   - keep virtualising long lists (the 2,000-message chat page cost 600-800 MB in Electron).
5. **Drop Tauri on Linux** for Bridge's chat-heavy UI unless WebKitGTK improves. Re-test on Windows (WebView2) only if a signed build becomes possible.

No production code was migrated. The production Electron build, its gates and its manifest were not changed by this evaluation.

## 2 December 2026: owner decision and native Linux validation

**Owner decision.**
- Electron is the *temporary* production shell.
- Rust + GPUI is **not rejected** as Bridge's long-term desktop architecture. The CPU-rendered results (152 MB, 237 ms start, 5 ms channel switch) are considered very promising.
- Native Linux GPU validation from a live USB is approved, on condition that no existing partition, operating system or personal file is modified.
- Smart App Control stays on, and no irreversible production migration starts.
- Shell-independent Rust services are to be started now.

**Work started in parallel** (separate sessions, so their builds do not overlap the live-USB measurements, which run on a separate boot):

| Workstream | Location | Covers |
|---|---|---|
| Rust shared services | `rust/`, `docs/p7-p10-offline/RUST-SHARED-SERVICES.md` | Offline store, crypto, sync and model types as a crate any shell can use, with interop vectors against today's JS implementation |
| GPUI capability spikes | `prototypes/gpui-spikes/`, `docs/p7-p10-offline/GPUI-CAPABILITY-SPIKES.md` | Text input with IME, Turkish and right-to-left text; AccessKit screen-reader support; native WebRTC/mediasoup feasibility; PipeWire screen share and system audio |
| Remaining P7-P10 | `client/`, `server/`, `docs/P7_CLOSURE_REGISTER.md` | MEDIA-11 first, then the rest of the actionable register |

**Native Linux kit.** `D:\bridge-linux-live-kit` includes the benchmark and all four staged capability spikes. The Windows copy passed all 2,819 listed SHA-256 checks on December 2. Sources are in `prototypes/desktop-bench/native/`, `uinput-keys/` and the shared runner and summarisers. The [prioritized owner checklist](NATIVE-LINUX-GPU-QUICK-RUN.md) points to `START-HERE.md` for USB preparation.

- **What it runs.** Ubuntu 24.04 live session from USB, running entirely in RAM. Results go only to the kit's own USB stick, after checking that it is a removable USB device. The kit never mounts an internal disk and never touches firmware or Secure Boot keys.
- **NVIDIA paths.** Mesa NVK on the first boot. Ubuntu's Canonical-signed, prebuilt proprietary module on the second boot, with nouveau blacklisted for that boot only. If installing would need DKMS or a MOK enrolment, the kit refuses and records the result as blocked.
- **GPU selection, set per configuration:**
  - GPUI: `ZED_DEVICE_ID` (Radeon 680M `1681`, RTX 4060 `28e0`);
  - Iced: wgpu adapter name, with wgpu forced so a missing adapter fails the run instead of falling back to software silently;
  - OpenGL toolkits: `DRI_PRIME` or NVIDIA PRIME offload.
- **Phases:**
  - list, chat and uncapped workloads, on Wayland and on X11;
  - cold start;
  - a refresh-rate sweep at each rate the panel offers (X11, via `xrandr`, reverted afterwards);
  - extended 60-minute streaming-chat sessions with the history capped at 2,000 messages, so memory growth shows leaks rather than intended growth;
  - battery power;
  - the GPUI spikes.
  Each phase uses 10 rounds per configuration, except the long sessions (2 runs × 60 min, about 8 hours with both GPUs).
- **Measurements:**
  - frame time p50/p95/p99, with dropped frames defined as intervals over 1.5 × the median, so the rule holds at 60, 120 and 144 Hz;
  - process-tree PSS and RSS, and CPU;
  - amdgpu busy %, VRAM and GTT, and SoC power;
  - NVIDIA utilisation, memory and board power, polled only while that GPU is already awake, so sampling never wakes it;
  - RAPL CPU package power and battery discharge power.
- **Input latency** goes through a kernel `uinput` keyboard and pointer (`uinput-keys`), the same path as physical devices on Wayland and X11. The helper timestamps each key-down itself. This replaces the WSLg-only `xdotool` path, which delivered keys in only 13 of 40 runs.
- **Per-run proof of the renderer:**
  - Electron's WebGL renderer and `gpu_compositing`;
  - GPUI's Vulkan adapter from Blade's own log (`env_logger` added to the prototypes);
  - whether the NVIDIA GPU was awake.
  `summary-native.json` counts any run whose proof contradicts its configuration (`softwareOrWrongGpuRuns`).
- **Verified before handover:**
  - `selftest.sh` checked script syntax and generated configurations for every phase, for both NVIDIA driver paths;
  - a full dry run of the packed kit in WSL (`dry-run-wsl.sh`, software configurations only, because WSL has no PCI GPUs) completed setup, list, chat and long phases end to end;
  - checksums verify.
  Evidence: `linux-live-kit-selftest-20261202.log`, `linux-live-kit-pack-20261202.log`, `linux-live-kit-SHA256SUMS-20261202.txt`, `results/kit-dryrun-20261202/`. The dry run's numbers are not measurements: other sessions were compiling at the same time.
- **Changes to the prototypes for the kit:**
  - the chat workload accepts `BENCH_STREAM_S` and `BENCH_CAP`;
  - the web page takes keys anywhere in the window, as the GPUI view does;
  - GPUI focuses its view on click;
  - Tauri's window opens centred.
  The WSL results above were measured with the earlier builds.

## Native client development evidence, December 2

The GPUI project now includes a real Bridge messaging client in prototypes/gpui-client. Its REST and Socket.IO API is separate from renderer state. Encrypted drafts use the shared Rust repository in memory. The GPUI list retains its virtual rendering and the native AccessKit tree exposes actionable channels, status, composer and messages. On frozen B the Rust compiler reached a successful check of the production client and test targets. The first independent live server run verified reconnect and refused a nonmember channel write, and exposed two protocol mismatches now corrected on the next candidate.

Native shell evaluation still requires end-to-end WSLg accessibility evidence, real Wayland and X11 distro runs, sustained GPU and frame-time measurements on Radeon and NVIDIA, physical Orca, secure persistent drafts and native media parity. Electron remains the production reference. The fixed D: Linux acceptance kit was read-only during this pass and all 2,819 hashes verified. [GPUI capability and platform evidence](GPUI-CAPABILITY-SPIKES.md)

The December 3 evidence advances GPUI through real Bridge WSLg messaging, keyboard accessibility, isolated operating-system encrypted drafts and a native two-client SFU call. The device test uses virtual PipeWire devices, and Candidate B recorded a device regression after unmute. The physical GPU, desktop portal, Orca and real-device entries in the acceptance kit still require a run. [Candidate details](../../.evren-handoff/codex-20261122/continuation/TAKEOVER-STATUS.md#december-3-codex-integration-handoff)

## 10 December 2026: decision status and production-equivalent comparison

No final desktop architecture is approved. The 2 December owner decision (Electron temporary, GPUI not rejected) stands. The comparison against candidate 20261209b across all ten requested criteria, with evidence levels, updated scores and the measurements a final decision needs, is in [DESKTOP-ARCHITECTURE-COMPARISON-20261210.md](DESKTOP-ARCHITECTURE-COMPARISON-20261210.md). No migration was started.
