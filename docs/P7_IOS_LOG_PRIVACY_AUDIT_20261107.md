# P7: iOS native log privacy, source-level audit (2026-11-07)

- **Scope:** the open defect "offline-reload iOS native log privacy failed" (`7f574386`, CI run 40488786954), cited by the closure register (A1–A7 row) and owner decision D13.
- **Head:** `claude/p7-integration-wayland`. First pass at `4992d125`; completed at `3e342488` (§3–§6).
- **Method:** read-only source review, plus the platform-independent guards. No macOS, Xcode or simulator is available here, so **no iOS build or simulator run was executed.**

## 1. Defect and fix line (all on this branch)
| Commit | Change |
|---|---|
| `7f574386` | `mobile/scripts/redact-ios-bridge-results.js` rewrites Capacitor 8.4.3's `CAPLog.print("⚡️  TO JS", resultJson.prefix(256))` into a payload-free line (plugin and method names only). The rewrite refuses any SDK file other than the reviewed one (SHA-256 of the original shape `3e7565c0…b767`) and any version other than 8.4.3. `e2e/ios/bridge-result-log-privacy.mjs` fails CI when a `TO JS` line carries anything else, and also when no `BridgeLocalFirstCrypto decrypt` line exists (positive control). |
| `8531e5d9` | Builds the reviewed Capacitor source (the overlay) instead of a prebuilt binary that the redaction could not reach. |
| `64b1c215` | Keeps Debug inspection for the source build in iOS CI. |

All three are ancestors of HEAD. The defect is **fixed in source but not verified**: closing it needs an exact-head `mobile-ios.yml` run (simulator) that passes the "Native decrypt result log privacy" step.

## 2. Verified here (exact HEAD)
| Check | Result |
|---|---|
| `node --test e2e/ios/bridge-result-log-privacy.test.mjs` | PASS 3/3, rc 0 |
| `cd mobile && npx jest tests/ios-bridge-result-logs.test.js tests/ios-overlay.test.js` | PASS 13/13, rc 0 |
| Installed `node_modules/@capacitor/ios` | version 8.4.3. `CapacitorBridge.swift` matches the reviewed SHA-256 and holds exactly 1 raw `TO JS` line and 0 safe ones, so the overlay will apply. |

## 3. Every Capacitor logging route (Capacitor 8.4.3, as installed; completed 2026-11-07)
### 3.1 When logging is on
- **Native log (`CAPLog.print`)** prints only when `CAPLog.enableLogging` is true. That is set from `loggingBehavior` (`CAPBridgeViewController.swift:34`, `CAPInstanceConfiguration.m`). The app sets none, so the default `debug` applies: logging equals `isDevEnvironment`.
- **`isDevEnvironment`** (`CapacitorBridge.swift`) is true for a `#if DEBUG` build, or when Info.plist `CAPACITOR_DEBUG` resolves to `"true"`.
- **Web Inspector** (`isInspectable`) follows the same gate unless `ios.webContentsDebuggingEnabled` is set (`CAPInstanceDescriptor.swift`). The app sets none.
- **App template:** the CLI's SPM template sets `CAPACITOR_DEBUG = true` only through `debug.xcconfig` on the **Debug** configuration. Release has no value, so `$(CAPACITOR_DEBUG)` resolves empty. The curated `mobile/ios/App/App/Info.plist` and `apply-ios-overlay.js` never set it. CI adds the placeholder and builds Debug with `CAPACITOR_DEBUG=true` (`mobile-ios.yml`).
- **Result:** in a Release build no route below prints to the native log and the Web Inspector is closed, unless someone changes one of these settings. `mobile/tests/ios-native-log-routes.test.js` now fails if that happens.

### 3.2 Routes and what they can carry (Debug builds, or `CAPACITOR_DEBUG=true`)
| # | Route | Sink | What it can carry | Bridge exposure |
|---|---|---|---|---|
| R1 | `CapacitorBridge.swift` `TO JS` result line | native log | first 256 chars of every successful result (decrypted history, drafts, grants) | **redacted** by the overlay (`7f574386`): plugin and method only. CI check: `bridge-result-log-privacy.mjs` |
| R2 | `JS.swift:101` `ERROR MESSAGE:` (every rejection, via `toJsError → jsonPayload`) | native log | up to 512 chars of the rejection JSON (message, code, data) | `BridgeLocalFirstCrypto` rejects with literal messages and codes; the only `data` is the numeric Keychain OSStatus. Third-party plugins (camera, biometric, push, …) may include system error text, but not Bridge payloads |
| R3 | `WebViewDelegationHandler.swift:213` `To Native ->` | native log | plugin, method, callback id | no payload |
| R4 | `WebViewDelegationHandler.swift:225` Cordova `options` | native log | full call options | **not reachable**: no Cordova plugin is installed |
| R5 | `native-bridge.js` console patch → `Console` plugin → `Console.swift:14` | native log | every JS `console.debug/error/info/log/trace/warn` argument, serialized | see §3.3 |
| R6 | `native-bridge.js` `logToNative` (call options) and `logFromNative` (success data) | **Web Inspector only** | full call options and successful results, including plaintext sent to `encrypt` and plaintext returned by `decrypt` | via `console.dir`/`groupCollapsed`, which are **not** forwarded (R5 bridges only the six methods). A failed result uses `console.error` and goes to R5, carrying the R2 payload again |
| R7 | `CapacitorBridge.swift:597/610/646/662`: `evaluateJavaScript` failures | native log | the NSError description | no payload by construction (WebKit error text) |
| R8 | `CAPBridgeProtocol.modulePrint` (deprecated) and plugin-side `CAPLog` | native log | free text | no Swift source under `mobile/plugins/` logs (guarded) |

### 3.2a Review of 2026-11-07 (second pass): what the first pass missed
- **Ungated native prints exist.** Five `NSLog` calls in the CapacitorCordova layer (`CDVCommandDelegateImpl.m`, `CDVPluginManager.m`, `CDVPluginResult.m`) bypass `CAPLog` and therefore print in **Release** too.
  - Each is fixed text, a Cordova plugin class and name, or an error description. No user payload.
  - No Cordova plugin is installed.
  - They are allow-listed line by line. Any other `NSLog`, `os_log`, `print` or `debugPrint` in the SDK fails the test.
- **R1 is enforced in the build path, not only implemented.**
  - `apply-ios-overlay.js` calls the redaction before writing the project, and refuses SwiftPM, whose prebuilt framework cannot be patched. CI and every `mobile:*` iOS entry point run the overlay.
  - New overlay tests prove that the SDK source the app compiles is rewritten, and that an unreviewed logger shape fails closed with the project unchanged.
  - Negative control: removing the call from the overlay fails both tests.
- **Configuration:** the Capacitor CLI reads the root `capacitor.config.js`. The first pass checked only `mobile/capacitor.config.ts`. Both are now checked; neither sets `loggingBehavior` or `webContentsDebuggingEnabled`.
- **R2 and R3** are pinned to their reviewed bounds (rejection ≤ 512 chars; the call log has no options). **R4** is unreachable: no Cordova dependency in either `package.json` (tested).
- **Harness side effect, known:** `e2e/ios/run-simulator-smoke.sh` reads `"isActive"` from a `TO JS` payload for an informational field. After R1 it reports `unknown`; no check depends on it.

### 3.3 Finding: the packaged app runs the client logger in debug mode
- `client/js/core/logger.ts` drops `debug`/`log`/`info` only when `window.BRIDGE_ENV === 'production'`.
- `BRIDGE_ENV` is set only by the server's injected config (`server/app/createApp.ts:320`). The packaged mobile app (`mobile/scripts/setup.js`, `bridge-config.js`) never sets it, so **every logger level is emitted in the native apps**.
- On iOS these reach the native log via R5, in Debug builds only. Android behaves the same way for its Debug builds.
- **What they carry:** about 100 `info`/`debug` call sites. Examples: channel and server names (`Kanal seçildi: #name`, `Sunucu seçildi: name`), file names (40 chars), toast fallback text, message counts, short message-id prefixes, socket ids. Message bodies, tokens and decrypted local-first data were not seen in these calls (source review of the call sites; not exhaustive at runtime).
- **Not changed, and why:**
  - The packaged `www/` bundle is shared by Debug and Release builds, so `setup.js` cannot set production logging for Release only.
  - Release builds already print nothing natively (§3.1). The change would therefore only remove developers' `info` lines from Debug builds, which is an engineering choice.
  - The CI harnesses do not read client-logger lines: the iOS readiness line is a direct `console.log` in `mobile/capacitor-bridge.ts`, and the Android harness reads only native tags. So a future change would not break them.
- **Residual (Debug builds only):** metadata in the device log.

### 3.4 Android (source-level; tested)
- Capacitor Android's `BridgeWebChromeClient.onConsoleMessage` logs **every** WebView console message through `Logger`, including `console.dir` output, and returns `true`, so Chromium does not log it itself. It filters only the `%cresult`/`%cnative` group headers.
- `Logger` is gated by `loggingBehavior`, default `debug`, so it is on only when `isDebug`. WebView debugging also defaults to `isDebug` (`CapConfig.java`, `Bridge.java`).
- **Residual (Debug builds only):** `logFromNative`'s `console.dir(JSON.stringify(result.data))` puts successful plugin results into logcat. For Bridge's own plugins that means:
  - `BridgeNavigationStorePlugin.readAll` returns the stored navigation preferences (keys and values: navigation state per owner).
  - `BridgePushSupportPlugin.status` returns `available`/`reason`.
- Bridge's local-first crypto plugin is **iOS-only**. Android encrypts in the WebView, so decrypted local-first data never crosses a native call there.
- **The app's own Java logs:**
  - `BridgeNavigationStorePlugin` and `WebViewFontProviderRelease` log only behind `if (debuggable)`, and only metadata (event, sequence, key **category**, op, duration, error code, counts).
  - `MainActivity`'s emoji startup probe logs a stage and a boolean unconditionally.
  - All three are pinned by `mobile/tests/android-native-log-routes.test.js`.
- Release builds: Capacitor logging and WebView debugging off by default. Not verified on an emulator.

## 3.5 Debug-build hardening applied (third pass, 2026-11-07)
CI dependencies were verified first:
- The iOS checks read only the native `TO JS` line (R1), and the smoke readiness line is a direct `console.log`.
- `run-simulator-smoke.sh`'s `isActive` field is informational.
- The Android harness reads only named native tags and never exports raw logcat.
- No harness or test reads the JS echo, `methodData`, the plugin-error line, `ERROR MESSAGE:` or the client-logger lines changed below.

| Route | Before (Debug) | Now (Debug) | Kept for diagnostics | Where |
|---|---|---|---|---|
| JS echo of every call/result (R6; Android logcat via `console.dir`) | call **options** and successful **results** (e.g. plaintext to encrypt, decrypted history, stored navigation preferences); failed results' message and data | `[cap] native P.m (#id)`; `[cap] result P.m (#id) ok`; `… failed code=X` | plugin, method, callback id, ok/failed, error code | `mobile/capacitor-log-redaction.ts`, installed in `capacitor-bridge.ts` before any plugin is touched. `native-bridge.js` looks these functions up at call time |
| Android A1, `Bridge.callPluginMethod` verbose | `methodData` = call options | `methodData: [redacted]` | callback id, plugin, method | `mobile/scripts/redact-android-plugin-logs.js` (SDK source the app compiles; reviewed SHA-256; fails closed), applied by `apply-android-overlay.js` before any copy |
| Android A2, `MessageHandler` plugin error | rejection message and data | `P.m code=X` | plugin, method, code | same script |
| iOS R2, `JS.swift` `ERROR MESSAGE:` | rejection JSON (≤ 512 chars) | `ERROR MESSAGE: [payload redacted] P m CODE` | plugin, method, code | `mobile/scripts/redact-ios-rejection-log.js`; the overlay reviews it before R1 and the plist are written. The simulator checker (`bridge-result-log-privacy.mjs`) now fails if an `ERROR MESSAGE:` line carries JSON |
| Client logger, `info` | channel, server and stage names; queued file names | id prefix (8 chars) or the event only | the event and a correlatable id | 4 call sites; `scripts/client-log-privacy.test.mjs` scans every client `debug`/`log`/`info` call for user content. Two reviewed exceptions: the user-requested echo report on clipboard failure, and the toast fallback |

**Verification limits:**
- The Android Java edits were parsed by `javac` 21's own parser (0 errors), with a broken control rejected. They were not compiled against the Android SDK.
- The Swift edit could not be compiled (no `swiftc`). Every symbol it uses already appears in the same `JSResultError` type. The `mobile-ios.yml` xcodebuild is its compile gate.
- No emulator or simulator ran.

**Still residual (Debug builds only), unchanged on purpose:**
- `BRIDGE_ENV` defaults.
- Remaining client-logger metadata: counts, ids, states.
- `JavaScript Error:` lines (window errors).
- The orphan-result `console.warn(result.error)` path in `native-bridge.js` (no stored callback).
- Third-party plugins' own native logs.
- The five reviewed Cordova `NSLog` lines (payload-free, also in Release).

## 4. Recommendations (engineering; not applied)
1. Decide whether Debug builds should keep client `info` logging (§3.3). If not, inject `BRIDGE_ENV` per build variant (native side) rather than in the shared `www/` bundle.
2. Set `loggingBehavior: 'none'` explicitly for production builds rather than relying on the default. The guards would then need their expected values updated deliberately.
3. Run the Android emulator and iOS simulator workflows on the closure head; they compile the patched Java and Swift sources.

## 5. Tests (committed in `f5b14718`; validated on that exact head, register A7)
- **`mobile/tests/ios-native-log-routes.test.js`:** 27 tests (19 added at `3e342488`, extended in the second pass). It pins:
  - the SDK version (8.4.3);
  - the console bridging set and the `console.dir` routing of R6;
  - the Debug-only gate;
  - the absence of Release overrides in both Capacitor configs, the curated plist and the overlay;
  - every native print going through `CAPLog`, except the five reviewed Cordova `NSLog` lines;
  - the R2/R3 bounds and the unreachable R4;
  - payload-free, non-logging plugin Swift sources.
- **`mobile/tests/ios-overlay.test.js`:** +2 tests: R1 enforced in the build path; fail closed on an unreviewed logger shape.
- **`mobile/tests/android-native-log-routes.test.js`:** 11 tests. They pin the SDK version, the logging and WebView-debugging gates, the console route and its residual, and the app's own Java log calls (allow-listed expressions only, non-vacuous parse).
- Each guard has a negative control that mutates the protected fact and must fail.

## 6. Status
- **OPEN:** the exact-head iOS simulator run and an Android emulator run are NOT EXECUTED (no macOS runner or emulator here). No simulator or emulator pass is claimed.
- **Release builds:** by source, Capacitor prints nothing natively on either platform, and the Web Inspector and WebView debugging are closed (§3.1, §3.4). The exception is the five payload-free Cordova `NSLog` lines on iOS. All of this is guarded by tests.
- **Debug builds (explicit residuals):**
  - iOS: R2 rejection metadata; R5 client-logger metadata; R6 full options and results in the Web Inspector only.
  - Android: client-logger metadata and successful plugin results (navigation preferences) in logcat.
  - §4 lists the hardening items; none was applied silently.
