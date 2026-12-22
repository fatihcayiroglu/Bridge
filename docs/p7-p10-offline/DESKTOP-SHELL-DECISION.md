# Desktop shell: Electron or Tauri 2 — material for an owner decision (2026-11-11)

See the [2026-11-28 desktop architecture evaluation](DESKTOP-ARCHITECTURE-EVALUATION.md) for the expanded candidate list, benchmark criteria and current Linux evidence.

**No decision is made here and Electron is not replaced.** `docs/ADR-0014-cross-platform-client-architecture.md` D2 is the decision in force: Electron stays, "no Tauri migration". The 2026-11-11 request names Tauri 2 as planned direction. This document lays out both options from what the repository shows. Figures marked *read from source* were counted in this worktree; nothing was built, run or measured.

## 1. What the conflict is
| Source | Says |
|---|---|
| ADR-0014 D2 (accepted as direction) | Desktop stays on Electron. Not done: "no Tauri migration (system WebViews differ per OS — WebKitGTK and WKWebView have different WebRTC and capture support — which would multiply media test matrices)". The ADR states its own reversal criteria. |
| Request of 2026-11-11 | "Tauri 2 desktop application" as part of the P8 direction. |

Either can be right; they cannot both govern. Until the owner rules, ADR-0014 governs and no Tauri code exists.

## 2. The current desktop shell (read from source)
| Fact | Value |
|---|---|
| Size | `electron/*.ts`: 1,399 lines in 10 files (`main.ts` 514, `updater.ts` 348, `nativeLocale.ts` 128) |
| Renderer hardening | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true` on both windows; permission-request handler; navigation policy (`navigationPolicy.ts`); IPC sender checks (`ipcSecurity.ts`) |
| Preload API used by the client | `electronBridge`: `onDeepLink`, `notify`, `onNotificationsToggle`, `onOpenSurface`. `bridgeUpdater`: `getStatus`, `check`, `install`, `onStatus`. A separate `bridgeConnect` (`getContext`, `connect`) serves the connect window only. |
| IPC channels | 6 handled in the main process (`bridge:notify`, `desktop:connect`, `desktop:connect-context`, `updater:check`, `updater:getStatus`, `updater:install`) plus 4 main→renderer events |
| Other shell features | tray, `bridge://` protocol registration, auto-update via `electron-updater` with a signed-update policy (`updatePolicy.ts`, `docs/DESKTOP_AUTO_UPDATE.md`), native locale |
| Client coupling | 3 client files reference the bridges (`desktop-deeplink.ts`, `desktop-updater.ts`, `types/globals.d.ts`) |
| Tests and CI | 5 files under `electron/tests`; workflows `desktop-native-gates.yml`, `electron-release.yml`, `electron-windows-unsigned.yml` |
| Media | The client's WebRTC and mediasoup-client code runs in Chromium on every desktop OS, the same engine as the primary browser target |

The shell is thin. The cost of a switch is not in these 1,399 lines; it is in the web engine underneath.

## 3. Option A — keep Electron (status quo, ADR-0014 D2)
- **Work:** none to stay. Optional: route the three client files through `DesktopShellPort` (prepared, §5).
- **Keeps:** one web engine (Chromium) on Windows, macOS and Linux, so voice, video, screen share and mediasoup behave as in the tested browser; the existing update, signing and CI pipeline; all recorded desktop evidence.
- **Costs:** larger installers and memory footprint than a system-WebView shell (not measured here); Electron's release cadence must be followed for security fixes.
- **Evidence it needs:** nothing new for P7/P8.

## 4. Option B — move to Tauri 2
- **Work:** a Rust host re-implementing tray, protocol handler, notifications, updater, the connect window, locale, navigation and permission policy; a new updater signing scheme (Tauri's updater uses its own key format, so existing update signatures do not carry over); new packaging and three CI pipelines; re-validation of every desktop gate.
- **Gains (claimed generally for this class of shell; not measured for Bridge):** smaller installers and lower idle memory; a Rust host with an explicit command allow-list.
- **The decisive risk, as ADR-0014 states it:** the renderer becomes the OS WebView — WebView2 (Chromium) on Windows, WKWebView on macOS, WebKitGTK on Linux. WebRTC, screen capture, codec support and mediasoup-client handler selection differ between these, so the media matrix triples, and Linux/macOS behaviour would have to be proven, not assumed. MEDIA-11 is still open on the single-engine baseline.
- **Evidence it needs before acceptance:** on each OS, the media-evidence matrix (join, publish, consume, screen share with audio, device switching, reconnect) passing in the system WebView; update install and rollback; deep links; the Wayland surface behaviour already investigated for Electron; an installer-size and memory measurement to confirm the gain is real.
- **Blocked here:** no Tauri packages are installed (`node_modules/@tauri-apps` absent) and installing is forbidden in this task. A Rust toolchain is present on this host but was not used. Nothing was scaffolded.

## 5. What was prepared so either choice is cheap
| Prepared | File | Effect on the choice |
|---|---|---|
| The desktop surface as one interface, with the Electron implementation | `client/staging/bridge-core/platform/desktop-shell.ts` (`DesktopShellPort`, `electronDesktopShell`) | A: optional tidy-up. B: the Tauri host would implement the same 8-call interface; the client would not change again. |
| Capability detection that names the shell only once | `client/staging/bridge-core/platform/browser-adapter.ts`, `capabilities.ts` | B would add one platform kind and its probes. |
| This comparison | — | — |

Not prepared, deliberately: a Tauri project, a Rust host, a `desktop-tauri` platform kind or any Tauri detection. Adding them would pre-empt the decision and could not be checked here.

## 6. A way to decide with evidence instead of preference
ADR-0014 already sets the bar for reversing D2. A bounded spike satisfies it: package the existing web client in a minimal Tauri 2 host on the three OSes and run only the media-evidence scenarios in the system WebView. If WKWebView or WebKitGTK fails a required media scenario, Option B is closed without further cost. If all pass, measure installer size and memory against Electron and decide on numbers. The spike needs the Tauri toolchain, three OS runners and owner authorisation; it is **not started**.

## 7. Decision requested
1. Keep ADR-0014 D2 (Electron), or authorise the spike in §6?
2. If the spike is authorised: which media scenarios are mandatory, and what size/memory gain would justify the migration cost?
