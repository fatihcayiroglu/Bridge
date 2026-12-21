# Bridge Linux desktop compatibility

Evidence through 2026-11-28 for P7 desktop acceptance, P8-05, X-P8-I and X-P9-H. Each result applies to the listed package, host and workload.

On December 2, the physical Ubuntu/GNOME live USB kit passed all 2,819 checksums on Windows. The [owner checklist](p7-p10-offline/NATIVE-LINUX-GPU-QUICK-RUN.md) covers the Radeon 680M and RTX 4060, Wayland and X11, and collection of the actual renderer, device counters and input/accessibility/capture evidence. Physical results are pending.

## Distribution and package matrix

| Distribution family | Candidate delivery | x86-64 evidence | ARM64 evidence |
|---|---|---|---|
| Ubuntu | DEB and AppImage | Ubuntu 24.04.5 in WSL2. A13 unpacked package passed sign-in under Xvfb. Historical DEB built. Current shell reached its first-run toplevel under WSLg. Installed current package and physical desktop pending. | Pending |
| Debian, Linux Mint, Pop!_OS | DEB and AppImage | Pending. Include Cinnamon on Mint and COSMIC on Pop!_OS. | Pending |
| Fedora, RHEL, Rocky Linux, AlmaLinux | RPM and AppImage | Pending. Bridge has no configured RPM release target. Test the older glibc baseline separately on Enterprise Linux. | Pending |
| Arch Linux, Manjaro, EndeavourOS, CachyOS | Arch package and AppImage | Pending. Bridge has no Arch package recipe. | Pending |
| openSUSE Leap and Tumbleweed | RPM and AppImage | Pending on each release model. | Pending |
| SteamOS and Bazzite | Flatpak on an immutable host, plus AppImage where supported | Pending. Include Steam Deck Desktop Mode and gamescope Gaming Mode. Bridge has no Flatpak manifest. | Pending where the distribution supports ARM64 |
| NixOS | Nix derivation | Pending. Bridge has no Nix package recipe or FHS runtime proof. | Pending |
| Other glibc distributions | Matching package or AppImage | Pending per supported distribution, version and dependency baseline. | Pending |
| Alpine and other musl distributions | Separate build or approved isolated glibc runtime | Pending. Record the libc and sandbox used before assessing compatibility. | Pending |

The Electron manifest configures AppImage, DEB and Snap. The desktop native CI job targets Ubuntu x86-64 AppImage and installed DEB. The job exercises Xvfb and nested Weston with `DISPLAY` removed from Electron. The historical [remote desktop run](https://github.com/fatihcayiroglu/Bridge/actions/runs/41438353887) exercised those surfaces at `a0b7e0dcc120ae9b7b310eb1fdf9b72a6b020f52`. The P7 closure register records differences between that revision and the local candidate. See [desktop package configuration](../electron/package.json) and the [native workflow](../.github/workflows/desktop-native-gates.yml).

## Recorded Linux runs

| Candidate | Environment and scope | Result |
|---|---|---|
| A13 package `app.asar` SHA-256 `db67172dace49f971dbd7bff1878d9f73c33bf60d7e6a9c9d31dd402b0c4ffa2` | WSL2, Ubuntu 24.04, x86-64, Xvfb, sandbox enabled | Native X11 pointer activated sign-in, server returned HTTP 200, app remained visible. Full contract suite at A13 was 55/55. |
| A13 DEB and attempted Weston test | WSL2, Ubuntu 24.04, x86-64 | DEB packaging exited 0. Weston setup exited 127 because the extracted runtime could not load `libexec_weston.so.0`. That launch provided no compositor result. |
| 2026-11-28 shell `main.ts` SHA-256 `2304e705a05e75a59e8c143eec0bc0445e54658cfaa2a45529e3dfd2d2f0867f` | WSLg, Ubuntu 24.04.5, x86-64, recompiled shell under retained Electron 42.11.18 with fresh profile, non-root and sandbox enabled | Passed the native Wayland startup contract with X11 `DISPLAY` unset. One `xdg_toplevel`, two configure acknowledgements, two seat keyboards and zero DRM-device errors. Unpackaged first-run surface only. |
| Same 2026-11-28 WSLg candidate, 20 independent launches | Fresh app profiles. Launch to first Wayland protocol readiness, sampled every 50 ms with monotonic system uptime. | 20/20, zero retries. p50 580 ms, p95 710 ms. Observed range 520–1,330 ms. The host disk cache was uncontrolled. |
| Same 2026-11-28 shell and focused source tests | Windows Node and Electron mocks, including two Linux tray-failure regressions | Strict Electron TypeScript exited 0. Five suites and 67/67 tests passed, zero skips. The initial final-suite preload expectation failure is preserved separately. |

The 2026-11-28 fallback opens the main or first-run window if Linux tray initialization throws. A background launch shows the main window when no tray initialized, and closing uses the ordinary app lifecycle. Linux avoids Electron's Windows-only tray balloon method. Visibility of a successfully registered icon remains a per-compositor acceptance case. [Electron Tray API](https://www.electronjs.org/docs/latest/api/tray)

The Wayland protocol classifier also passed 5 valid, 11 invalid and 1 privacy control in WSL. Recorded source, commands and output are in [A13 X11](../.evren-handoff/codex-20261122/continuation/evren-takeover/electron-linux-integrated-x11-isolated-2040.log), [DEB](../.evren-handoff/codex-20261122/continuation/evren-takeover/electron-linux-deb-integrated-2040.log), [Weston setup failure](../.evren-handoff/codex-20261122/continuation/evren-takeover/electron-linux-wayland-integrated-2040.log), [WSLg probe](../.evren-handoff/codex-20261122/continuation/evren-takeover/desktop-wayland-wslg-20261128.log), [WSLg startup samples](../.evren-handoff/codex-20261122/continuation/evren-takeover/desktop-wayland-wslg-20261128-benchmark.log), and [Electron contracts](../.evren-handoff/codex-20261122/continuation/evren-takeover/codex-linux-electron-contracts-v2-20261128.log).

## Native acceptance still open

| Surface | Acceptance to record |
|---|---|
| Compositors and display | GNOME, KDE Plasma, Cinnamon, XFCE, COSMIC, Hyprland, Sway, MATE, LXQt, Budgie and gamescope, on each supported Wayland or X11 session. Include two monitors, different scale factors, changing the primary monitor, minimizing and restoring. Record whether Xwayland was used. |
| Calls and screen sharing | Two-way voice and camera with physical devices, hotplug, screen and window selection, user denial, restarts and track termination. Test PipeWire, PulseAudio and ALSA through the supported device stack. Test whole-session and application-specific audio with another app making a sound to check isolation. |
| Graphics and accessibility | AMD, Intel and NVIDIA with the actual driver and negotiated codec recorded. Observe GPU encode/decode and fallback. Verify keyboard navigation, Orca, focus order, notifications and scaling. |
| Gaming and shortcuts | Focused push-to-talk, portal-managed global registration and consent, key release or focus loss, game detection and overlay permission. The current out-of-process overlay is an experimental Windows/macOS candidate with no Linux enablement. |
| Packaging and security | Fresh install, update, rollback and uninstall without weakening the Chromium sandbox. Validate MIME and deep links, tray integration and login after OS upgrades. Record actual credential storage behavior with and without a keyring. |
| Daily use | Real file transfers, persisted offline and encrypted outbox state, reconnect with no duplicate send, system sleep, network change and relaunch. |

Wayland capture and global shortcuts depend on the portal backend and compositor. Electron documents a single source returned by its capture API when PipeWire is used. On supported versions, Wayland global shortcuts require a resolvable desktop identity and portal support. Linux credential storage needs evidence for the actual provider. Electron identifies the weak `basic_text` storage backend separately. [Wayland in Electron](https://www.electronjs.org/blog/tech-talk-wayland) · [Capture API](https://www.electronjs.org/docs/latest/api/desktop-capturer/) · [Global shortcuts](https://www.electronjs.org/docs/latest/api/global-shortcut) · [Credential storage](https://www.electronjs.org/docs/latest/api/safe-storage)
