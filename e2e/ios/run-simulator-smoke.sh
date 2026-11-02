#!/usr/bin/env bash
# e2e/ios/run-simulator-smoke.sh — P4 iOS SIMULATOR SMOKE (AUTOMATED / SIMULATOR evidence)
#
# Runs on a macOS runner after `xcodebuild` produced the Debug simulator .app. It installs and
# cold-launches the real app on an iOS simulator and records PASS / FAIL / MEASURED results.
# It is NOT device evidence: no real radio, no APNs delivery, no microphone/camera hardware. The
# WKWebView content is not driven (no WebDriver for it here); what is asserted is what the OS and
# the app's own console can prove.
set -uo pipefail
. e2e/ios/console-evidence.sh || exit 1

OUT="${IOS_EVIDENCE_DIR:-e2e/ios/results}"
limit() { local secs=$1; shift; perl -e 'alarm shift; exec @ARGV' "$secs" "$@"; }
step() { echo "[ios-smoke $(date -u +%H:%M:%S)] $*"; }
pick_simulator() {
  local runtime="${IOS_SIMULATOR_RUNTIME_ID:-com.apple.CoreSimulator.SimRuntime.iOS-$(xcrun --sdk iphonesimulator --show-sdk-version | tr '.' '-')}"
  limit 120 xcrun simctl list devices available -j | node e2e/ios/select-simulator.cjs "$runtime"
}
# A fresh simulator on the CI runner needs minutes after boot before an app launches promptly
# (measured: the app process started ~7 min after `simctl launch`). The workflow boots it at the
# start of the job with --boot-only, so it warms up while dependencies install and Xcode builds.
if [ "${1:-}" = "--boot-only" ]; then
  if ! udid=$(pick_simulator); then step "requested simulator unavailable"; exit 1; fi
  step "early boot: $udid"
  xcrun simctl boot "$udid" 2>/dev/null || true
  xcrun simctl bootstatus "$udid" -b >/dev/null 2>&1 || true
  step "early boot finished"
  exit 0
fi
# (Opening Simulator.app was tried — run on a1ca547: the app still reported isActive:false, and on
# the next run `simctl install` took > 240 s on the GPU-less runner. It is not opened.)
APP="${IOS_APP_PATH:?IOS_APP_PATH is required}"
BUNDLE_ID="${IOS_BUNDLE_ID:-$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist" 2>/dev/null || echo com.bridge.app)}"
mkdir -p "$OUT"
RESULTS="$OUT/ios-evidence.txt"
: > "$RESULTS"
fails=0
# Every simulator command gets a hard time limit (macOS has no coreutils `timeout`), and progress is
# timestamped (limit/step above), so a hang shows WHERE it happened instead of eating the timeout.
record() { # status id title detail
  printf '%-8s %-5s %s\n          ↳ %s\n' "$1" "$2" "$3" "$4" | tee -a "$RESULTS"
  [ "$1" = "FAIL" ] && fails=$((fails + 1))
  return 0
}

# ── I01: the BUILT bundle carries the privacy strings, scheme and version ────────────────────
info="$APP/Info.plist"
mic=$(/usr/libexec/PlistBuddy -c 'Print :NSMicrophoneUsageDescription' "$info" 2>/dev/null || true)
cam=$(/usr/libexec/PlistBuddy -c 'Print :NSCameraUsageDescription' "$info" 2>/dev/null || true)
schemes=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleURLTypes:0:CFBundleURLSchemes' "$info" 2>/dev/null | tr -d ' ' | grep -v -E '^(Array\{|\})$' | tr '\n' ',' || true)
scheme=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleURLTypes:0:CFBundleURLSchemes:0' "$info" 2>/dev/null || true)
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$info" 2>/dev/null || true)
if [ -n "$mic" ] && [ -n "$cam" ] && [ "$scheme" = "com.bridge.app" ]; then
  record PASS I01 "built app declares microphone/camera usage and its own com.bridge.app:// scheme" "version=$version schemes=$schemes"
else
  record FAIL I01 "built app declares microphone/camera usage and its own com.bridge.app:// scheme" "mic='${mic}' cam='${cam}' schemes='${schemes}' version='${version}'"
fi

# ── Simulator ───────────────────────────────────────────────────────────────────────────────
step "selecting a simulator"
UDID=$(pick_simulator)
if [ -z "$UDID" ]; then record FAIL I00 "an iPhone simulator is available" "none found"; exit 1; fi
DEVICE=$(limit 60 xcrun simctl list devices | grep "$UDID" | head -1 | sed 's/^ *//')
step "simulator: $DEVICE"
limit 240 xcrun simctl boot "$UDID" 2>/dev/null || true
step "waiting for boot"
if ! limit 480 xcrun simctl bootstatus "$UDID" -b >/dev/null; then
  record FAIL I00 "the simulator boots" "bootstatus did not finish within 480 s ($DEVICE)"
  exit 1
fi
step "installing the app"
if ! limit 600 xcrun simctl install "$UDID" "$APP"; then
  record FAIL I00 "the app installs on the simulator" "simctl install did not finish within 600 s"
  exit 1
fi

# The OS's own record of the deep-link hand-off (FrontBoard/SpringBoard and the app process) is
# captured from BEFORE the launch. A stream started 3 s before `openurl` was not yet capturing on a
# slow runner (PR #118: launch took 192 s; only the second link's routing line was recorded, and with
# the first link's confirmation alert still on screen there was no second alert to see), so I07
# reported "no alert" instead of UNVERIFIED. The stream now runs for the whole launch, and the link
# is opened only after the stream reports that it is filtering.
OSLOG="$(pwd)/$OUT/oslog.txt"
( xcrun simctl spawn "$UDID" log stream --style compact --level debug \
    --predicate 'process == "App" OR eventMessage CONTAINS[c] "com.bridge.app" OR eventMessage CONTAINS[c] "openURL"' > "$OSLOG" 2>&1 ) &
LOGGER=$!
UI_RUNNER=""
cleanup() {
  kill "$LOGGER" 2>/dev/null || true
  [ -z "$UI_RUNNER" ] || kill "$UI_RUNNER" 2>/dev/null || true
}
trap cleanup EXIT
for _ in $(seq 1 60); do grep -q "Filtering the log data" "$OSLOG" 2>/dev/null && break; sleep 1; done
step "OS log stream: $(head -1 "$OSLOG" 2>/dev/null | cut -c1-80)"

# Xcode's just-in-time runner install was recorded successful by LaunchServices
# at22:01:50 in run41354419694, but FrontBoard still rejected its first launch
# as NotFound at22:02:03. Prepare the exact runner once before the app's cold
# launch/WKWebView work. No runner launch/retry, arbitrary sleep or reset occurs.
# The later actual XCTest, not an installed container/LS record, proves launch.
if [ "${IOS_UI_CONFIRMATION_TEST:-0}" = 1 ]; then
  UI_APP="${IOS_UI_RUNNER_APP_PATH:?IOS_UI_RUNNER_APP_PATH is required for real UI automation}"
  UI_BUNDLE=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$UI_APP/Info.plist" 2>/dev/null || true)
  if [ "$UI_BUNDLE" != com.bridge.app.uitests.xctrunner ]; then
    record FAIL I08 "the exact XCTest runner bundle is available" "expected com.bridge.app.uitests.xctrunner; no unrelated app or test substitute is allowed"
    exit 1
  fi
  cp "$UI_APP/Info.plist" "$OUT/built-ui-runner-Info.plist"
  step "installing the exact UI runner once before cold launch"
  if ! limit 600 xcrun simctl install "$UDID" "$UI_APP" > "$OUT/ui-runner-install.log" 2>&1; then
    record FAIL I08 "the XCTest runner installs" "single install failed; see ui-runner-install.log; no test executed"
    exit 1
  fi
  limit 60 xcrun simctl listapps "$UDID" > "$OUT/ui-runner-listapps-after-install.plist" 2>&1 || true
fi

# ── I02 / I03: cold launch survives and the native bridge comes up in the WebView ────────────
# An app container proves on-disk installation only; LaunchServices/FrontBoard readiness is checked separately.
container=$(limit 60 xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" 2>&1 || true)
step "app container: ${container}"
# get_app_container establishes an on-disk install, not a successful FrontBoard
# registration. Independently capture the OS LaunchServices registry before
# attempting to launch. This is diagnostic evidence, never an I02 PASS.
LISTAPPS_BEFORE="$(pwd)/$OUT/listapps-before-launch.plist"
if limit 60 xcrun simctl listapps "$UDID" > "$LISTAPPS_BEFORE" 2>&1; then
  registered=$(plutil -convert json -o - "$LISTAPPS_BEFORE" 2>/dev/null | python3 -c '
import json,sys
try:
    apps=json.load(sys.stdin)
    entry=apps.get(sys.argv[1])
    if not isinstance(entry,dict):
        print("not-listed")
    else:
        print("listed path=" + str(entry.get("Path", "unknown")))
except Exception as exc:
    print("unreadable:" + type(exc).__name__)
' "$BUNDLE_ID")
else
  registered="listapps-command-failed"
fi
step "pre-launch LaunchServices registration: ${registered:-unreadable}"
start=$(date +%s)
# The app's stdout/stderr go straight to files, unbuffered. (Relayed through `--console-pty`,
# Capacitor's console lines arrived minutes late or not at all before the relay was stopped —
# Swift `print` is block-buffered when stdout is not a terminal; Xcode sets NSUnbufferedIO=YES for
# the same reason. SIMCTL_CHILD_* is passed into the app's environment.)
CONSOLE="$(pwd)/$OUT/console.log"
CONSOLE_ERR="$(pwd)/$OUT/console.err.log"
: > "$CONSOLE"; : > "$CONSOLE_ERR"
step "launching $BUNDLE_ID (stdout/stderr → files, NSUnbufferedIO)"
# `simctl launch` returns once the launch has COMPLETED; killing it early (a 300 s limit, run on
# e152d8f) left the app half-launched (`isActive:false`) and a later URL undelivered. It runs in
# the background, bounded only by the step timeout, and the link is opened after it returns.
LAUNCH_OUT="$(pwd)/$OUT/launch.out"
( SIMCTL_CHILD_NSUnbufferedIO=YES xcrun simctl launch --terminate-running-process \
    --stdout="$CONSOLE" --stderr="$CONSOLE_ERR" "$UDID" "$BUNDLE_ID" > "$LAUNCH_OUT" 2>&1 ) &
LAUNCHER=$!
console() { cat "$CONSOLE" "$CONSOLE_ERR" 2>/dev/null; }
console_has() { ios_console_has "$1" "$CONSOLE" "$CONSOLE_ERR"; }
ready=0; launched=0; ready_after=""; launch_after=""
for _ in $(seq 1 450); do
  if [ "$ready" = 0 ] && console_has "Capacitor entegrasyonu hazır — ios"; then ready=1; ready_after=$(( $(date +%s) - start )); fi
  if [ "$launched" = 0 ] && ! kill -0 "$LAUNCHER" 2>/dev/null; then launched=1; launch_after=$(( $(date +%s) - start )); fi
  # A terminal FrontBoard rejection cannot subsequently produce a WKWebView
  # readiness log. Preserve the failure rather than spending the remaining
  # 900-second loop waiting for a process the OS refused to start.
  if [ "$launched" = 1 ] && grep -Eq 'FBSOpenApplicationServiceErrorDomain|Simulator device failed to launch|An error was encountered processing the command' "$LAUNCH_OUT" 2>/dev/null; then
    step "terminal simctl launch error; collecting registration evidence without waiting for impossible ready event"
    break
  fi
  [ "$ready" = 1 ] && [ "$launched" = 1 ] && break
  sleep 2
done
launch_out=$(cat "$LAUNCH_OUT" 2>/dev/null)
if printf '%s' "$launch_out" | grep -Eq 'FBSOpenApplicationServiceErrorDomain|Simulator device failed to launch'; then
  LISTAPPS_AFTER="$(pwd)/$OUT/listapps-after-launch-failure.plist"
  limit 60 xcrun simctl listapps "$UDID" > "$LISTAPPS_AFTER" 2>&1 || true
  container_after=$(limit 60 xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" 2>&1 || true)
  step "FrontBoard rejection: registered_before=${registered:-unknown}; container_after=${container_after}; listapps_after=$LISTAPPS_AFTER"
  # Collect focused CoreSimulator registration lines, not a fabricated retry.
  # The original OS log and failed launch command remain in the artifact.
  grep -i -E 'LaunchServices|FrontBoard|MobileInstallation|SBMainWorkspace|NotFound' "$OSLOG" | tail -40 | cut -c1-300 || true
fi
launched_pid=$(printf '%s\n' "$launch_out" | sed -n "s/^${BUNDLE_ID}: \([0-9][0-9]*\).*/\1/p" | head -1)
step "launch completed=${launched} after ${launch_after:-?} s (${launch_out}); bridge ready=${ready} after ${ready_after:-?} s"
sleep 3
# The client asks App.getState() at boot; the answer is in the console ("TO JS {"isActive":…}").
app_state=$(console | grep -o '"isActive":[a-z]*' | tail -1)
limit 60 xcrun simctl io "$UDID" screenshot "$OUT/cold-launch.png" >/dev/null 2>&1 || true
# The OS's own view: launchctl lists `<pid> <status> UIKitApplication:<bundle>[…]` for a running app.
os_pid=$(limit 60 xcrun simctl spawn "$UDID" launchctl list 2>/dev/null | awk -v b="UIKitApplication:$BUNDLE_ID" 'index($3, b) == 1 && $1 ~ /^[0-9]+$/ { print $1; exit }')
alive=$([ -n "$os_pid" ] && echo 1 || echo 0)
[ -z "$launched_pid" ] && launched_pid="$os_pid"
if [ "$alive" -ge 1 ]; then
  record PASS I02 "cold launch: the app process is alive after launch" "device=$DEVICE pid=$os_pid (launchctl)"
else
  record FAIL I02 "cold launch: the app process is alive after launch" "launchctl has no running $BUNDLE_ID; launch: ${launch_out}; console: $(console | tail -5 | tr '\n' ' ' | cut -c1-400)"
fi
if [ "$ready" = 1 ]; then
  record PASS I03 "the web app and native bridge load inside WKWebView" "ready log ${ready_after} s after the launch command (launch completed after ${launch_after:-?} s; app state ${app_state:-unknown})"
else
  record FAIL I03 "the web app and native bridge load inside WKWebView" "$(console | grep -E '\[(log|error|warn)\]|⚡️' | tail -8 | tr '\n' ' ' | cut -c1-600)"
fi

# ── I04: a com.bridge.app:// link reaches the running app ────────────────────────────────────
if [ -n "$launched_pid" ] && [ "$launched" = 1 ]; then
  # The OS log (started before the launch, above) places a missing dispatch: URL never routed,
  # routed but not delivered, or delivered but not to JS.
  ui_ready=0
  if [ "${IOS_UI_CONFIRMATION_TEST:-0}" = 1 ]; then
    limit 60 xcrun simctl listapps "$UDID" > "$OUT/ui-runner-listapps-before-test.plist" 2>&1 || true
    UI_LOG="$(pwd)/$OUT/ui-confirmation-xctest.log"
    step "starting real XCTest confirmation driver (one test, no test retry)"
    ( limit 600 xcodebuild test-without-building \
        -project ios/App/App.xcodeproj -scheme BridgeDeepLinkUITests -configuration Debug \
        -destination "platform=iOS Simulator,id=$UDID" -derivedDataPath build \
        -resultBundlePath "$(pwd)/$OUT/ui-confirmation.xcresult" \
        -parallel-testing-enabled NO \
        -only-testing:BridgeDeepLinkUITests/BridgeDeepLinkUITests/testAcceptBridgeOpenConfirmation \
        CODE_SIGNING_ALLOWED=NO > "$UI_LOG" 2>&1 ) &
    UI_RUNNER=$!
    for _ in $(seq 1 300); do
      if grep -q 'BRIDGE_UI_CONFIRMATION_WAITING' "$UI_LOG"; then ui_ready=1; break; fi
      kill -0 "$UI_RUNNER" 2>/dev/null || break
      sleep 1
    done
    if [ "$ui_ready" != 1 ]; then
      ui_status=0
      wait "$UI_RUNNER" || ui_status=$?
      UI_RUNNER=""
      limit 60 xcrun simctl listapps "$UDID" > "$OUT/ui-runner-listapps-after-failure.plist" 2>&1 || true
      record FAIL I08 "real XCTest confirmation driver becomes ready" "exit=$ui_status; no waiting marker; test was not ready; see runner/OS/registry evidence"
      record NOTEXECUTED I04 "iOS routes com.bridge.app:// links to Bridge" "UI prerequisite failed; no URL was opened"
      record NOTEXECUTED I07 "the URL is dispatched inside the running app" "UI prerequisite failed; no URL was opened; not a delivery result"
      echo "TOTAL fail=$fails not_executed=2 (UI prerequisite failure; no test retry or URL resend)" | tee -a "$RESULTS"
      exit 1
    fi
  fi
  step "opening com.bridge.app://channel/p4-ios-smoke-channel"
  # Preserve the primary command's actual status before tail/pipeline handling.
  # Nonzero is diagnostic, not proof of the failure's cause; zero is not URL
  # delivery. I07 still requires actual application dispatch independently.
  openurl_started=$SECONDS
  openurl_status=0
  limit 120 xcrun simctl openurl "$UDID" "com.bridge.app://channel/p4-ios-smoke-channel" > "$OUT/primary-openurl.log" 2>&1 || openurl_status=$?
  printf '{"exitStatus":%s,"elapsedSeconds":%s,"timeoutSeconds":120}\n' "$openurl_status" "$((SECONDS - openurl_started))" > "$OUT/primary-openurl.json"
  tail -3 "$OUT/primary-openurl.log" || true
  # The UI-automated path issues exactly one URL. Legacy diagnostic mode
  # retains its existing second URL, without counting routing as I07 success.
  # Complete the real confirmation prerequisite before spending the existing
  # dispatch poll budget. The driver may take longer than that budget; UIKit's
  # native callback and JS dispatch can follow the driver's final assertion.
  if [ -n "$UI_RUNNER" ]; then
    ui_status=0
    wait "$UI_RUNNER" || ui_status=$?
    UI_RUNNER=""
    if [ "$ui_ready" = 1 ] && [ "$ui_status" = 0 ] \
        && grep -q 'BRIDGE_UI_CONFIRMATION_ACCEPTED' "$UI_LOG" \
        && grep -Eq 'Test Case .*testAcceptBridgeOpenConfirmation.* passed' "$UI_LOG" \
        && grep -Eq 'Executed 1 test, with 0 failures' "$UI_LOG"; then
      record PASS I08 "real XCTest system confirmation driver executes" "one test passed; exact Bridge alert accepted and app foreground asserted; xcresult retained"
    else
      limit 60 xcrun simctl listapps "$UDID" > "$OUT/ui-runner-listapps-after-failure.plist" 2>&1 || true
      record FAIL I08 "real XCTest system confirmation driver executes" "exit=$ui_status; requires one executed, passing test and actual confirmation; see ui-confirmation-xctest.log"
    fi
  fi
  attempts="1 2"
  [ "${IOS_UI_CONFIRMATION_TEST:-0}" = 1 ] && attempts="1"
  for attempt in $attempts; do
    for _ in $(seq 1 15); do
      console_has "Deep link dispatched: navigate:channel" && break 2
      sleep 2
    done
    [ "$attempt" = 1 ] && [ "${IOS_UI_CONFIRMATION_TEST:-0}" != 1 ] && { step "second openurl"; limit 120 xcrun simctl openurl "$UDID" "com.bridge.app://channel/p4-ios-smoke-channel-2" 2>&1 | tail -3 || true; }
  done
  kill "$LOGGER" 2>/dev/null || true
  step "OS log lines about the URL hand-off"
  grep -i -E "Opening URL|open URL with scheme|systemModalAlert|Deactivation reason|application:open" "$OSLOG" | tail -30 | cut -c1-260 || true
fi
# I04 — what iOS itself decides: LaunchServices routes the scheme to Bridge (not to another app).
routed=$(grep -E "Opening URL \(com\.bridge\.app://[^)]*\) with com\.bridge\.app|requests to open URL with scheme com\.bridge\.app" "${OSLOG:-/dev/null}" 2>/dev/null | head -1 | cut -c1-200)
if [ -n "$routed" ]; then
  record PASS I04 "iOS routes com.bridge.app:// links to Bridge (LaunchServices)" "$routed"
else
  record FAIL I04 "iOS routes com.bridge.app:// links to Bridge (LaunchServices)" "no LaunchServices routing line for com.bridge.app in the OS log"
fi
# I07 — the link inside the running app. iOS asks the user to confirm ("Open in “Bridge”?") before
# handing a custom-scheme URL from another process to an app; measured on f829c17/52a59db as the
# app's `deactivationReasons = systemModalAlert` right after openurl. The optional real XCTest
# driver accepts only this app's confirmation. Without the dispatch line, an
# enabled real UI driver must FAIL I07. Only legacy mode without the driver may
# record an unaccepted alert as UNVERIFIED. The bridge's handling of the URL is covered by mobile/tests/deep-link-scheme
# and the same JS path on the Android emulator (DL04).
dispatch_observed=0; alert_observed=0
console_has "Deep link dispatched: navigate:channel" && dispatch_observed=1
grep -q "systemModalAlert" "${OSLOG:-/dev/null}" 2>/dev/null && alert_observed=1
dispatch_status=$(node e2e/ios/classify-dispatch.cjs "$dispatch_observed" "$alert_observed" "${IOS_UI_CONFIRMATION_TEST:-0}") || dispatch_status=FAIL
if [ "$dispatch_status" = PASS ]; then
  record PASS I07 "com.bridge.app://channel/<id> is dispatched inside the running app" "bridge dispatch line in the app console"
elif [ "$dispatch_status" = UNVERIFIED ]; then
  record UNVERIFIED I07 "com.bridge.app://channel/<id> is dispatched inside the running app" "iOS showed its open-confirmation alert (systemModalAlert); a headless run cannot accept it — needs a device or UI automation"
elif [ "${IOS_UI_CONFIRMATION_TEST:-0}" = 1 ]; then
  record FAIL I07 "com.bridge.app://channel/<id> is dispatched inside the running app" "real UI driver enabled but actual internal dispatch absent; accepted alert/foreground is not delivery; see console, OS and XCTest logs"
else
  record FAIL I07 "com.bridge.app://channel/<id> is dispatched inside the running app" "no dispatch and no confirmation alert; $(console | grep -i -E 'deep|appUrlOpen' | tail -3 | tr '\n' ' ' | cut -c1-300)"
fi
step "native URL callback stages (no URL content)"
console | grep -F '[BridgeURL]' | tail -8 || true
limit 60 xcrun simctl io "$UDID" screenshot "$OUT/after-deeplink.png" >/dev/null 2>&1 || true
record MEASURED I05 "launch command → WKWebView bridge ready (simulator on a CI runner)" "${ready_after:-not ready} s; launch completed after ${launch_after:-—} s"

# Diagnostics in the job log itself (artifacts are not always reachable from where evidence is read).
step "console tail"
console | tail -n 60 | cut -c1-300 || true
crash=$(ls -t "$HOME/Library/Logs/DiagnosticReports" 2>/dev/null | grep -E '^App[-_.]' | head -1)
if [ -n "$crash" ]; then
  step "crash report: $crash"
  head -c 4000 "$HOME/Library/Logs/DiagnosticReports/$crash" || true
  echo
fi

limit 60 xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true

# ── I06 (diagnostic, MEASURED): who may own `bridge://` on iOS? ──────────────────────────────
# Run AFTER the evidence above, on a separate install, so I01-I05 describe the real build.
# Every installed app — system apps included — whose Info.plist claims the scheme, and what the OS
# does with a bridge:// link. (Run 36821042911: com.apple.Bridge claims it; openurl → -10814 while a
# unique control scheme on the same build opened — the reason for com.bridge.app://.)
step "apps claiming the bridge scheme"
claimants=$(limit 60 xcrun simctl listapps "$UDID" 2>/dev/null | plutil -convert json -o - - 2>/dev/null | python3 -c '
import json, os, plistlib, sys
try:
    apps = json.load(sys.stdin)
except Exception as e:
    print("listapps unreadable: %s" % e); sys.exit(0)
hits = []
for bid, app in apps.items():
    path = app.get("Path") or ""
    try:
        info = plistlib.load(open(os.path.join(path, "Info.plist"), "rb"))
    except Exception:
        continue
    schemes = [s for t in info.get("CFBundleURLTypes", []) for s in t.get("CFBundleURLSchemes", [])]
    if any(str(s).lower() == "bridge" for s in schemes):
        hits.append("%s %s" % (bid, schemes))
print("; ".join(hits) if hits else "none")' 2>&1 | tail -1)
step "claimants: ${claimants}"
bridge_open=$(limit 120 xcrun simctl openurl "$UDID" "bridge://channel/p4-ios-bridge-scheme" 2>&1 | tail -1)
record MEASURED I06 "who owns bridge:// on iOS (why the app uses com.bridge.app://)" \
  "claimants=[${claimants}] bridge_openurl='${bridge_open:-ok}'"

limit 120 xcrun simctl shutdown "$UDID" >/dev/null 2>&1 || true
step "done"
echo "TOTAL fail=$fails unverified=$(grep -c '^UNVERIFIED' "$RESULTS") (UNVERIFIED and MEASURED are never counted as pass; evidence category: AUTOMATED / SIMULATOR — not device evidence)" | tee -a "$RESULTS"
exit $([ "$fails" -eq 0 ] && echo 0 || echo 1)
