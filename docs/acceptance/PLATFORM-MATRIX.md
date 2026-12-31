# Cross-platform acceptance matrix

Generated from `docs/acceptance/platform-matrix.json` by `scripts/acceptance/platform-matrix.mjs --write`; do not edit by hand.

✅ automated in CI · ◐ partly · 🔨 built only (does not count as working) · 📱 needs a real device or a person · ⬜ could be automated, not yet · — not applicable

| Capability | windows | linux-x11 | linux-wayland | macos | android | ios | chromium | firefox | webkit | arm64 | x86-64 |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| startup | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ◐ | ✅ |
| rendering | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| gpu acceleration | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 |
| refresh rates | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 |
| multi monitor | 📱 | 📱 | 📱 | 📱 | — | — | — | — | — | 📱 | 📱 |
| keyboard mouse | ✅ | ⬜ | ✅ | ✅ | 📱 | 📱 | ✅ | ✅ | ✅ | ✅ | ✅ |
| touch | 📱 | 📱 | 📱 | — | ✅ | ✅ | ✅ | ⬜ | ⬜ | ✅ | ✅ |
| accessibility | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | ✅ | ✅ | ✅ | — | ✅ |
| os key stores | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | ✅ | — | — | — | ✅ | ⬜ |
| notifications | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | ✅ | ⬜ | ⬜ | 📱 | ✅ |
| messaging | ⬜ | ⬜ | ◐ | ⬜ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| e2ee | ⬜ | ✅ | ✅ | ⬜ | ✅ | ◐ | ⬜ | ⬜ | ⬜ | ⬜ | ✅ |
| voice | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | ✅ | ⬜ | ⬜ | 📱 | ✅ |
| video | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | ✅ | ⬜ | ⬜ | 📱 | ✅ |
| screen sharing | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | ⬜ | ⬜ | ⬜ | 📱 | ⬜ |
| games | ✅ | ⬜ | ✅ | ✅ | ⬜ | ⬜ | ◐ | ◐ | ◐ | ✅ | ✅ |
| file transfers | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | ⬜ | ✅ | ⬜ | ⬜ | ⬜ | ✅ |
| recovery | ⬜ | ⬜ | ⬜ | ⬜ | ✅ | ◐ | ✅ | ✅ | ✅ | ◐ | ✅ |
| installers | 🔨 | ✅ | ✅ | 🔨 | ✅ | ✅ | — | — | — | 🔨 | ✅ |
| updates | ◐ | ◐ | ◐ | ◐ | — | — | — | — | — | 📱 | ◐ |
| battery | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | — | — | — | 📱 | 📱 |
| thermal | 📱 | 📱 | 📱 | 📱 | 📱 | 📱 | — | — | — | 📱 | 📱 |

Cells: automated 74, partial 13, builds 3, physical 84, gap 44, n/a 24.

## Hardware-dependent gaps

- **gpu acceleration:** windows, linux-x11, linux-wayland, macos, android, ios, chromium, firefox, webkit, arm64, x86-64. CI renders with software (SwiftShader, a software Vulkan driver); a real GPU is needed.
- **refresh rates:** windows, linux-x11, linux-wayland, macos, android, ios, chromium, firefox, webkit, arm64, x86-64. High and variable refresh rates need a real display.
- **multi monitor:** windows, linux-x11, linux-wayland, macos, arm64, x86-64. Needs the real device.
- **keyboard mouse:** android, ios. Hardware keyboards and mice on phones need a device.
- **touch:** windows, linux-x11, linux-wayland. Needs the real device.
- **accessibility:** windows, linux-x11, linux-wayland, macos, android, ios. Screen readers (Narrator, NVDA) need a person.
- **notifications:** windows, linux-x11, linux-wayland, macos, android, ios, arm64. System notifications need a desktop session.
- **voice:** windows, linux-x11, linux-wayland, macos, android, ios, arm64. Real microphones and speakers.
- **video:** windows, linux-x11, linux-wayland, macos, android, ios, arm64. Real cameras.
- **screen sharing:** windows, linux-x11, linux-wayland, macos, android, ios, arm64. Screen capture permission and real displays.
- **updates:** arm64. Needs the real device.
- **battery:** windows, linux-x11, linux-wayland, macos, android, ios, arm64, x86-64. Laptop on battery.
- **thermal:** windows, linux-x11, linux-wayland, macos, android, ios, arm64, x86-64. Needs the real device.

## Could be automated next

- keyboard mouse / linux-x11: No input is injected under X11 in CI.
- touch / firefox: Touch is emulated in Chromium only.
- touch / webkit: Touch is emulated in Chromium only.
- os key stores / windows: rust/win-cred-local has no test in CI.
- os key stores / linux-x11: No Secret Service test in CI.
- os key stores / linux-wayland: No Secret Service test in CI.
- os key stores / macos: No macOS Keychain test in CI.
- os key stores / android: No Android Keystore test located.
- os key stores / x86-64: No desktop key store test.
- notifications / firefox: Push tested in Chromium only.
- notifications / webkit: Push tested in Chromium only.
- messaging / windows: The desktop shell loads the web UI, which is tested in browsers; messaging is not driven inside the shell.
- messaging / linux-x11: Not driven inside the desktop shell.
- messaging / macos: Not driven inside the desktop shell.
- e2ee / windows: MLS core not tested on Windows.
- e2ee / macos: MLS core not tested on macOS.
- e2ee / chromium: The web reads encrypted conversations in a WebAssembly worker (unit tests in the client suite); no browser run yet, and its WebAssembly build step awaits the owner.
- e2ee / firefox: The web reads encrypted conversations in a WebAssembly worker (unit tests in the client suite); no browser run yet, and its WebAssembly build step awaits the owner.
- e2ee / webkit: The web reads encrypted conversations in a WebAssembly worker (unit tests in the client suite); no browser run yet, and its WebAssembly build step awaits the owner.
- e2ee / arm64: MLS core not tested on arm64.
- voice / firefox: Media tested in Chromium only.
- voice / webkit: Media tested in Chromium only.
- video / firefox: Media tested in Chromium only.
- video / webkit: Media tested in Chromium only.
- screen sharing / chromium: No screen sharing test.
- screen sharing / firefox: No screen sharing test.
- screen sharing / webkit: No screen sharing test.
- screen sharing / x86-64: No screen sharing test.
- games / linux-x11: Games are not driven under X11.
- games / android: No game test on Android.
- games / ios: No game test on iOS.
- file transfers / windows: Not driven inside the desktop shell.
- file transfers / linux-x11: Not driven inside the desktop shell.
- file transfers / linux-wayland: Not driven inside the desktop shell.
- file transfers / macos: Not driven inside the desktop shell.
- file transfers / android: No upload test on Android.
- file transfers / ios: No upload test on iOS.
- file transfers / firefox: Uploads tested in Chromium only.
- file transfers / webkit: Uploads tested in Chromium only.
- file transfers / arm64: No upload test on arm64.
- recovery / windows: Crash and reconnect not driven in the shell.
- recovery / linux-x11: Crash and reconnect not driven in the shell.
- recovery / linux-wayland: Crash and reconnect not driven in the shell.
- recovery / macos: Crash and reconnect not driven in the shell.

## Evidence

| Id | Workflow / job | Shows |
|---|---|---|
| win_native | desktop-native-gates.yml / windows | Packaged Bridge.exe starts and renders its first page on a Windows runner |
| win_package | desktop-native-gates.yml / windows | (built only) Unsigned NSIS installer built and its contents asserted; not installed |
| mac_native | desktop-native-gates.yml / macos | Packaged x64 app starts and renders on macos-15 |
| mac_package | desktop-native-gates.yml / macos | (built only) Unsigned DMG and ZIP for x64 and arm64 built and asserted; not installed from the DMG |
| linux_x11 | desktop-native-gates.yml / linux | Installed DEB opens a real X11 window with the OS sandbox |
| linux_wayland | desktop-native-gates.yml / linux | Installed app maps a native Wayland surface in nested Weston |
| linux_install | desktop-native-gates.yml / linux | The built DEB is installed with the system package manager and started |
| electron_contracts | desktop-native-gates.yml / windows, macos, linux | Updater and update policy contracts on each desktop runner, with the network mocked |
| gpui_linux | rust-gpui.yml / rust | Native client and 3D renderers tested with a software Vulkan driver; input injected in a Wayland session |
| rust_core | rust-gpui.yml / rust | Shared core tests, including MLS end-to-end encryption, on Linux x86-64 |
| game_input_win | rust-gpui.yml / windows-game-input | Game input injected into real windows on Windows |
| game_input_mac | rust-gpui.yml / macos-game-input | Game input on a macOS (Apple silicon) runner |
| game_wasm | rust-gpui.yml / game-core-wasm | Game core built to WebAssembly and compared bit for bit with the TypeScript rules |
| android_core | native-mobile.yml / android | Shared phone core and Kotlin session against a real server: sign-in, second step, offline sending, end-to-end encrypted conversations between two phones |
| android_apk | native-mobile.yml / android | (built only) Debug APK with the core for all four ABIs, unit tests and lint |
| android_emulator | mobile-android.yml / emulator | APK installed on an API 34 emulator: lifecycle, sign-in, network changes, deep links, permission sheets |
| ios_core | native-mobile.yml / ios | Swift session tests on an Apple silicon simulator against a real server, Keychain included |
| ios_sim | mobile-ios.yml / simulator | App installed on the simulator: real WKWebView, XCUITest journeys, CryptoKit and Keychain regressions |
| web_chromium | quality-gate.yml / e2e-full | Full Chromium suite (nightly and on demand; not on every pull request) |
| web_security | quality-gate.yml / e2e-security | Chromium security and upload suites on every pull request |
| web_push | quality-gate.yml / e2e-full | Web push subscription and delivery in Chromium |
| web_media | quality-gate.yml / e2e-full | Voice and video with fake capture devices, Chromium only |
| web_a11y | quality-gate.yml / e2e-full | axe-core on real flows and keyboard-only journeys |
| web_mobile | quality-gate.yml / e2e-full | Mobile viewport with touch emulation |
| web_firefox | quality-gate.yml / e2e-full | Scoped cross-browser suites in Firefox |
| web_webkit | quality-gate.yml / e2e-full | Scoped cross-browser suites in Playwright WebKit (not Safari) |
| web_packages | quality-gate.yml / e2e-full | Game packages agreed to and taken back in all three engines |
| web_surfaces | quality-gate.yml / e2e-full | Every panel opened, read with axe-core (WCAG 2.2 AA) and fitted to six window sizes: ten languages in Chromium, three in Firefox and WebKit |
| web_pages | quality-gate.yml / e2e-full | Pages and tasks written by two people; what is written outlives a reload and a lost connection, in all three engines |
