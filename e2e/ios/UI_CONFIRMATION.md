# Real simulator confirmation acceptance

The iOS workflow adds a separate XCTest UI bundle to the generated Capacitor
project with xcodeproj 1.27.0. It builds against each explicitly selected
Xcode/runtime pair. App entitlements, privacy controls, authentication and URL
routing behavior are unchanged. The dispatch-diagnostic follow-up adds only
constant native callback/proxy stage markers; no URL or authentication payload
is logged.

After the existing cold launch and console capture, the harness starts one
`test-without-building` execution on that exact simulator. It waits for the test
to enter its alert wait, then opens one `com.bridge.app://channel/...` URL.
The Swift test matches only the SpringBoard `Open in “Bridge”?` alert, requires
both Cancel and Open, taps Open, and asserts dismissal and Bridge foreground.
It never launches/relaunches the application or accepts unrelated prompts.

I08 requires the real runner to exit successfully, the named test to pass,
exactly one executed test with zero failures, and the acceptance marker.
The `.xcresult`, before/after XCTest screenshots, runner/build logs and the
original app/OS console logs are retained even on failure. No test retries are
enabled. A driver failure is FAIL, not a manual fallback PASS.

The existing dispatch observation budget starts after the real UI driver
completes. Run41416223104 classified I07 before a later console tail contained
actual JS dispatch: spending that budget before confirmation consumed it on
the prerequisite. Poll count/interval, single URL and final dispatch assertion
are unchanged. See `docs/P7_IOS_NATIVE_OBSERVABILITY_20261102.md` for first-run
timestamps, artifact digest and executable ordering/negative controls.

I07 independently requires `Deep link dispatched: navigate:channel` in the
original application console. A routing line, UI test pass or successful build
cannot substitute for this dispatch evidence. Legacy runs without the driver
continue to record an unaccepted system alert as UNVERIFIED.

Run41350498296 on integrated head49031454 exposed another boundary: iOS18.5
accepted the actual dialog and foregrounded the same app, yet I07 remained
UNVERIFIED because no real internal dispatch appeared. With the real UI driver
enabled, missing dispatch now FAILs I07 regardless of whether an alert appeared.
The pure classifier tests all evidence combinations and rejects ambiguous flags.
No URL is resent, no test is retried and the dispatch assertion is unchanged.
The old result and its logs/xcresult remain evidence, not a root-cause fix.

`[BridgeURL]` markers distinguish native callback entry and proxy return, without
printing URL, scheme, auth code, query, fragment or payload. They are diagnostics,
never a replacement for the existing JS dispatch line. The original FrontBoard
failure and intermittent delivery remain open until controlled evidence explains
them; a later green does not establish a causal repair.

The first marker change accidentally touched only the reference delegate under
mobile/ios; the overlay applies plist/project settings, not that Swift file.
Those absent markers cannot prove a native callback was absent. The reference
change is reverted. The CI-only hook now instruments the actual generated
ios/App/App/AppDelegate.swift after cap sync, refusing an unknown/duplicate
proxy return. The compiled source and its SHA256 are retained alongside runtime
logs. Tests verify the generated/reference distinction and unchanged surrounding
template/line endings. Routing behavior and proxy return values remain intact.

Windows local checks cover existing source contracts and runtime selection;
Ruby, Swift compilation and real UI execution require the macOS workflow.
Until those jobs complete, this change's native acceptance is UNVERIFIED.
Simulator evidence does not establish physical-device or iOS 16.4 compatibility,
browser authentication, APNs, microphone/camera behavior or startup targets.

The first strict run41354419694 at2738936d failed on iOS26.2 before any
XCTest case executed: LaunchServices recorded successful runner installation
at22:01:50, then FrontBoard rejected com.bridge.app.uitests.xctrunner as
unknown at22:02:03. The full first xcresult/OS/runner evidence is retained.
The harness had opened its URL after the runner died; that is now refused.
I08 FAILs and I04/I07 are explicitly NOTEXECUTED if the driver never becomes
ready. No unexecuted native case is counted as PASS.

The follow-up prepares the exact built runner with one explicit install before
the main app's cold launch/WKWebView work, recording its Info.plist, install and
before/after LaunchServices snapshots. It neither launches/retries the runner
nor adds arbitrary waits, longer deadlines or simulator resets. This tests a
deployment-order hypothesis; installation/LS presence still does not prove
FrontBoard readiness. Only one actual XCTest and real JS dispatch can pass
I08/I07. A later successful run alone cannot close the historical FrontBoard
root cause or prove the iOS18.5 delivery gap fixed.
