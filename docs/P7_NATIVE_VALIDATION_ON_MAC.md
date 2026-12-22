# P7 native validation on the owner's Mac: command sheet (2026-11-07)

**Why this sheet exists.** The Claude Code session that produced the P7 integration line runs in a remote Linux VM:
- Ubuntu 24.04.5, x86_64, a Firecracker kernel, `CLAUDE_CODE_REMOTE=true`;
- no Xcode, `swiftc`, Android SDK, emulator or KVM;
- no Electron binary, and only Chromium installed;
- no computer folder shared through Remote Control.

So every native gate below is **NOT EXECUTED** in that environment, not failed. The owner's MacBook Air can run most of them. The commands come from the repository's own workflows (`mobile-ios.yml`, `mobile-android.yml`, `desktop-native-gates.yml`, `quality-gate.yml` E2E full). Deviations from CI are named.

**Target:** branch `claude/p7-integration-wayland` at `e495769b6e410fba0875b6369601cdae5d58a7d9`. Code is identical to `d43820ad`; `e495769b` changes only the register. Run everything in a **separate worktree** so the Mac's existing checkout is untouched.

## 0. Prerequisites and cost (install only what you choose to run)
| Section | Needs | Approx. disk | Network |
|---|---|---|---|
| all | Node **24.20.0**, Git | 0.5 GB of npm installs per worktree | npm registry |
| §2 iOS | Xcode 16+ with an iOS Simulator runtime; CocoaPods (`pod`); Homebrew `postgresql@18` | Xcode ≈ 40 GB if not installed; simulator runtime ≈ 8 GB; Pods ≈ 0.3 GB | Apple, CocoaPods CDN, Homebrew |
| §3 Android compile | JDK 21; Android SDK (`platforms;android-36`, build tools) via Android Studio or `sdkmanager` | ≈ 1.5 GB SDK + ≈ 1 GB Gradle cache | Google Maven, Gradle |
| §3 Android emulator | `emulator` + a system image | ≈ 6–8 GB | Google |
| §4 Electron | (downloaded by `npm ci` in `electron/`) | ≈ 0.3 GB + build output ≈ 0.5 GB | GitHub releases (Electron binary) |
| §5 Firefox/WebKit | `npx playwright install firefox webkit`; PostgreSQL | ≈ 0.4 GB | Playwright CDN |

## 1. Bring the exact commits to the Mac and pin the head
The branch is **not pushed**. Transfer it with the Git bundle produced alongside this sheet (`p7-integration-wayland-e495769b.bundle`; its SHA-256 is given with it). Its prerequisite is the owner-selected base `67ae24e002a3baa638cd99e1bcb509584a64acf1` (`origin/codex/p7-wayland-surface-ack-20261028`), which the Mac's clone needs.

```bash
cd ~/path/to/Bridge                      # the Mac's existing clone
shasum -a 256 ~/Downloads/p7-integration-wayland-e495769b.bundle   # compare with the published hash
git fetch origin codex/p7-wayland-surface-ack-20261028             # the bundle's prerequisite
git bundle verify ~/Downloads/p7-integration-wayland-e495769b.bundle
git fetch ~/Downloads/p7-integration-wayland-e495769b.bundle claude/p7-integration-wayland:p7-native-validation
git worktree add ../bridge-p7-native p7-native-validation
cd ../bridge-p7-native
test "$(git rev-parse HEAD)" = e495769b6e410fba0875b6369601cdae5d58a7d9 && echo "HEAD OK"
EV="$HOME/bridge-p7-native-evidence/$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$EV"
{ git rev-parse HEAD; sw_vers; uname -m; node --version; xcodebuild -version; java -version 2>&1 | head -1; } > "$EV/header.txt" 2>&1
```
Run every later command from `../bridge-p7-native`, and tee each log into `$EV`: `cmd 2>&1 | tee "$EV/<step>.log"; echo "rc=${PIPESTATUS[0]}" >> "$EV/<step>.log"`.

## 2. iOS (from `mobile-ios.yml`; CI uses `macos-15`)
```bash
# 2.1 Real CryptoKit + Keychain regressions (swiftc)
swiftc mobile/plugins/local-first-crypto/ios/Sources/BridgeLocalFirstCryptoPlugin/LocalFirstCryptoVault.swift e2e/ios/key-vault.test.swift -o /tmp/bridge-key-vault-tests
LOCAL_CRYPTO_VECTOR_PATH=/tmp/bridge-local-crypto-vector.json /tmp/bridge-key-vault-tests
LOCAL_CRYPTO_VECTOR_PATH=/tmp/bridge-local-crypto-vector.json node e2e/ios/verify-key-vault-vector.mjs
# 2.2 Dependencies and node-level guards
npm ci --no-audit --no-fund && npm ci --prefix server --no-audit --no-fund && npm ci --prefix e2e/ios --no-audit --no-fund
node --test e2e/ios/webdriver-http.test.js e2e/ios/live-channel-evidence.test.mjs e2e/ios/native-open-confirmation.test.mjs e2e/ios/appium-startup-evidence.test.mjs e2e/ios/startup-page-evidence.test.mjs e2e/ios/bridge-result-log-privacy.test.mjs
# 2.3 Disposable PostgreSQL 18 + server (CI env values; local-only test secrets)
export DATABASE_URL=postgresql://bridge@127.0.0.1:55432/bridge_ios_d2 JWT_SECRET=ci_jwt_secret_minimum_32_chars_value REFRESH_SECRET=ci_refresh_secret_minimum_32_chars BASE_URL=http://127.0.0.1:3000 E2E_ALLOWED_ORIGINS=http://127.0.0.1:3000,http://localhost:3000,capacitor://localhost
PGB="$(brew --prefix postgresql@18)/bin"; PGD=$(mktemp -d)/pg
"$PGB/initdb" -D "$PGD" --username=bridge --auth-local=trust --auth-host=trust
"$PGB/pg_ctl" -D "$PGD" -l "$EV/pg.log" -o '-h 127.0.0.1 -p 55432' -w start && "$PGB/createdb" -h 127.0.0.1 -p 55432 -U bridge bridge_ios_d2
npm run build --prefix server
(cd server && npx ts-node --project tsconfig.json db/postgres/index.ts && npx ts-node --project tsconfig.json db/migrate-postgres.ts up && npx ts-node --project tsconfig.json db/migrate-postgres.ts status)
nohup node scripts/e2e-server.js > "$EV/server.log" 2>&1 &
for i in $(seq 1 60); do curl -sf http://127.0.0.1:3000/api/health >/dev/null && break; sleep 1; done
# 2.4 Client, packaged www/, iOS project with the curated layer (applies the R1 + R2 log redactions)
npm run build && BRIDGE_API_URL=http://localhost:3000 node mobile/scripts/setup.js
pod --version && npx cap add ios --packagemanager CocoaPods && node mobile/scripts/apply-ios-overlay.js && npx cap sync ios
grep -c 'TO JS \[payload redacted\]' node_modules/@capacitor/ios/Capacitor/Capacitor/CapacitorBridge.swift   # expect 1
grep -c 'ERROR MESSAGE: \[payload redacted\]' node_modules/@capacitor/ios/Capacitor/Capacitor/JS.swift       # expect 1
/usr/libexec/PlistBuddy -c 'Add :NSAppTransportSecurity dict' ios/App/App/Info.plist
/usr/libexec/PlistBuddy -c 'Add :NSAppTransportSecurity:NSExceptionDomains dict' ios/App/App/Info.plist
/usr/libexec/PlistBuddy -c 'Add :NSAppTransportSecurity:NSExceptionDomains:localhost dict' ios/App/App/Info.plist
/usr/libexec/PlistBuddy -c 'Add :NSAppTransportSecurity:NSExceptionDomains:localhost:NSExceptionAllowsInsecureHTTPLoads bool true' ios/App/App/Info.plist
/usr/libexec/PlistBuddy -c 'Add :CAPACITOR_DEBUG string $(CAPACITOR_DEBUG)' ios/App/App/Info.plist
# 2.5 xcodebuild: THIS is the Swift compile of the patched SDK (R1, R2) and the crypto plugin
cp mobile/ios-simulator-debug.entitlements ios/App/App/BridgeSimulatorDebug.entitlements
node e2e/ios/scope-simulator-entitlements.mjs ios/App/App.xcodeproj/project.pbxproj App/BridgeSimulatorDebug.entitlements
set -o pipefail; xcodebuild -workspace ios/App/App.xcworkspace -scheme App -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=YES CODE_SIGNING_REQUIRED=YES \
  CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= CAPACITOR_DEBUG=true build | tail -n 60
APP=$(find build/Build/Products/Debug-iphonesimulator -maxdepth 1 -name '*.app' -print -quit); bash e2e/ios/verify-simulator-signature.sh "$APP" com.bridge.app
# 2.6 Simulator: native journeys, smoke, and the log-privacy positive control
bash e2e/ios/run-expiry-journey.sh
IOS_APP_PATH="$APP" bash e2e/ios/run-simulator-smoke.sh
node e2e/ios/bridge-result-log-privacy.mjs e2e/ios/results/console.log
"$PGB/pg_ctl" -D "$PGD" -m fast -w stop
```
**Closes:**
- iOS Swift compile (2.5);
- the iOS simulator gate (2.6);
- the iOS log-privacy defect, when 2.6's privacy check prints `PASS native result log privacy: … decrypt controls` (it also rejects any `ERROR MESSAGE:` line carrying JSON).

## 3. Android (from `mobile-android.yml`)
```bash
export ANDROID_HOME=$HOME/Library/Android/sdk JAVA_HOME=$(/usr/libexec/java_home -v 21)
npx jest --config jest.mobile.config.js --runInBand
node --test e2e/android/*.test.mjs
BRIDGE_API_URL=http://localhost:3000 node mobile/scripts/setup.js
BRIDGE_NAV_PROBE_TEST_APK=1 node e2e/android/install-navigation-storage-probe.mjs
npx cap add android && node mobile/scripts/apply-android-overlay.js && npx cap sync android
grep -c 'methodData: \[redacted\]' node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/Bridge.java          # expect 1
grep -c 'Sending plugin error: " + call.getPluginId()' node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/MessageHandler.java  # expect 1
(cd android && ./gradlew assembleDebug --no-daemon --stacktrace)            # REAL Android SDK compile of the patched Capacitor sources
(cd android && ./gradlew :app:testDebugUnitTest --no-daemon --stacktrace)
(cd android && ./gradlew :app:compileReleaseJavaWithJavac --no-daemon --stacktrace)
```
**Closes:** the Android SDK compile (`assembleDebug`, which also compiles the redacted `Bridge.java` and `MessageHandler.java`) and the JVM unit tests.

**Emulator journeys:**
- CI uses an **API 34 `google_apis` x86_64** image (`e2e/android/verify-emulator-image.sh` hard-requires x86_64).
- On an Apple-silicon MacBook Air, x86_64 images are not practical. The arm64-v8a image is a **deviation**: record it, and do not count it as the CI-identical emulator gate.
- If you run it anyway: start the server as in §2.3 (`DATABASE_URL` and the migrations), boot an API 34 arm64 AVD with `-no-window -no-boot-anim -no-snapshot`, then run `bash e2e/android/run-emulator-journeys.sh` and `node e2e/android/suite-summary.mjs e2e/android/results/android-evidence.json`.

## 4. Electron on macOS (from `desktop-native-gates.yml`, job "macOS x64 + arm64")
```bash
(cd electron && npm ci --no-audit --no-fund && npm test -- --runInBand --ci && npm run compile)
(cd electron && npx electron-builder --mac dmg zip --$(uname -m | sed 's/x86_64/x64/') --publish never -c.mac.identity=null -c.mac.notarize=false)
node electron/scripts/ci-macos-first-run.mjs        # launches the packaged Bridge.app; proves the first-run renderer
```
**Closes:** the Electron runtime launch on macOS (packaged, unsigned). CI builds both architectures; building only the Mac's own architecture is a deviation to record. Linux X11/Wayland and Windows stay CI-only.

## 5. Firefox / WebKit E2E (from `quality-gate.yml` "E2E full")
Use an isolated state, as the 2026-11-07 isolated run did (register A4):
- a **new** database, not a reused one;
- the CI schema and migration step;
- `e2e/fixtures` moved aside, never deleted;
- no Redis.

```bash
(cd e2e && npm ci --no-audit --no-fund && npx playwright install firefox webkit)
"$PGB/pg_ctl" -D "$PGD" -l "$EV/pg2.log" -o '-h 127.0.0.1 -p 55432' -w start
DB=bridge_e2e_mac_$(date +%s); "$PGB/createdb" -h 127.0.0.1 -p 55432 -U bridge "$DB"
export DATABASE_URL=postgresql://bridge@127.0.0.1:55432/$DB
(cd server && npx ts-node --project tsconfig.json db/postgres/index.ts && npx ts-node --project tsconfig.json db/migrate-postgres.ts up)
[ -d e2e/fixtures ] && mv e2e/fixtures "$EV/e2e-fixtures-before"
npm run build && (cd server && npm run build)
(cd e2e && CI=1 npx playwright test --project=firefox --retries=0 --output="$EV/tr-firefox" --reporter=list) 2>&1 | tee "$EV/firefox.log"
(cd e2e && CI=1 npx playwright test --project=webkit  --retries=0 --output="$EV/tr-webkit"  --reporter=list) 2>&1 | tee "$EV/webkit.log"
```
The two `webhook-security` public-address cases need public DNS; on a Mac with normal DNS they should run, so record their actual result.

## 6. Report back
```bash
cd "$EV" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS
```
Send the `$EV` directory (logs, `header.txt`, `SHA256SUMS`, and the summaries/JSON under `e2e/ios/results`, `e2e/android/results`). Do **not** include `e2e/fixtures`, tokens or any `.env`. Each section is then recorded in the closure register against `e495769b`, with the deviations above, and nothing is upgraded beyond what the logs show.

**Not covered by this sheet:**
- physical devices (D12);
- MEDIA-11, which needs the official 3.31.0 worker plus approval for the exclusive run;
- the external P2P measurement, which needs STUN/TURN, 25 clients and two nodes.
