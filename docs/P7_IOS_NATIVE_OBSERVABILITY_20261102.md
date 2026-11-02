# Calibrating native iOS URL evidence

The earlier console-reader correction in #732 fixes an independently reproduced
pipefail/SIGPIPE false negative. It does not explain the subsequent missing
dispatch. Run `41412274728` on #733 `a2d33e6e` fails I07 on both iOS18.5 and
iOS26.2. Both actual XCTest cases pass once and accept the exact Bridge alert;
I01–I04 and I08 pass. Neither retained console contains the native URL callback,
proxy-return or JS dispatch markers. Their actual compiled Swift inputs match
the retained SHA256 manifests.

Retained artifacts, verified against GitHub's digest and size:

| Runtime | Artifact | SHA256 |
| --- | --- | --- |
| 18.5 | `13127346371` | `7a4a55f210f4be438b8fdf71e67488d95fcd96d04a3c7749922384d2abd0fb6c` |
| 26.2 | `13126408477` | `06494f54eccced1c7db552e858c921a01a27bed70068710c78c50c68a26b05b7` |

Absence of a callback log does not distinguish non-delivery from an unobservable
logging path. This follow-up adds the same `NSLog` API to five **existing**
callbacks in the CI-generated AppDelegate: launch, resign-active, background,
enter-foreground and become-active. Each emits a constant stage name only. The
launch marker calibrates the generated delegate and native logging path; later
markers can establish lifecycle/log continuity around the one URL handoff.
The existing URL callback and proxy result remain independently observed.

Every expected template hook must occur exactly once before any file is written.
Unknown, missing, duplicate or previously instrumented source is rejected. Unit
tests check refusal without input mutation, LF/CRLF preservation, fixed log
contents and byte-for-byte reversal to the original callbacks/return values.
The instrumenter also accepts the actual retained generated source. Local tests
do not establish Swift compilation or actual callback execution; the pinned
macOS/Xcode/runtime CI matrix must provide that evidence.

This is a controlled observability change, not a native delivery repair. It adds
no URL resend, app relaunch, callback, observer, payload logging, sleep, larger
deadline or acceptance fallback. The generated file alone is instrumented; the
reference delegate, production routing, authentication and privacy controls are
unchanged. I07 still requires real JS dispatch; I08 still requires one real
passing XCTest. Even a later green cannot by itself explain prior failures.
#321/#209/P7 and physical-device acceptance remain open. No #375 import,
production merge or deployment is authorized by this development candidate.
