# Current socket rejoin and Redis log privacy corrections

This development candidate is stacked on #733 (`a2d33e6e`), which is based on
#732 and the current #726 integration. It reuses the reviewed implementations
from #460 (`1db34e20`), both #461 corrections (`ca468359`, `964ed907`), and #455
(`63e4c01a`) with cherry-pick provenance. It does not import #375, old database
migrations, Android product changes, or an alternative socket implementation.

## Reproduced behavior and corrections

Room membership belongs to a socket instance and a channel together. The
message loader previously remembered only the channel, so a replacement socket
could have listeners without joining the still-selected room. A channel selected
before the first socket was available had the same problem. The existing join
operation now records the socket as well. Existing reconnect and foreground
paths use that operation, and logout/destruction clear its state. This current
baseline also lacked the original reviewed explicit-null channel-clear path;
that path now leaves the room, invalidates pending loads and clears selection.
No server authorization, socket protocol, retry or timeout is relaxed.

Applying the socket regressions alone to unchanged current production source
produced **23 passed / 3 failed / 0 skipped**: replacement socket, late first
socket, and explicit selection clearing. With the correction and bounded
reaction-observation tests, **31/31** focused tests pass. The complete client
suite with coverage passes **5,583/5,583**, zero skipped. Both unchanged 90%
all-source and production-reachable coverage gates pass.

The #455 routine Redis success-log defect independently remains on this current
baseline. Regex masking through the first `@` can expose a password tail; other
valid URLs expose internal endpoint/query configuration. The fixed INFO event
omits the URL altogether while the actual Redis client still receives the exact
configuration. Three tests observing actual Pino serialization fail on unchanged
`a2d33e6e` (**0 passed / 3 failed / 0 skipped**) and pass with the correction.
Combined privacy and connection/recovery regressions pass **34/34**, zero skipped.
The existing shared Pino capture helper is reused from the original source.
These tests stub transport; they are not represented as real Redis integration.

## Historical browser failure evidence

#455's original Quality Gate `40207741604` failed the WebKit quick-reaction
journey after the click, before its visible badge assertion. Its retained
artifacts cannot establish which transition failed. The separately reproduced
socket defect is not proven to be that historical failure's cause.

The reused #461 observation preserves bounded stage counters, allowlisted
Socket.IO event names and an authorized read of the target's persisted reaction
after the original UI assertion. It never sends a replacement reaction, changes
callbacks, retries the operation or relaxes the assertion. Tokens, IDs, URLs,
message text, packet bodies, arbitrary event names and error contents are not
exported. The report is materialized in uploaded test output; the corrected
file-based attachment is included, rather than the earlier inline-only version.
Missing or unobservable evidence remains unknown, not success. Unit tests cover
privacy, bounds, negative controls and actual file persistence. Only a new real
browser run can qualify the combined journey.

## Validation and remaining acceptance

Additional local checks pass: **235/235** release contracts, ownership (zero
orphans), client/strict/bridge/Svelte and E2E TypeScript, server production and
strict test types, changed-source lint, and client/server production builds.
Generated tracked web outputs are retained separately and excluded from the
source change. Initial setup/lint failures were retained: the missing reused
Pino helper, an unused import, and a command that unintentionally honored the
server's existing test-file ignore list. The corrected explicit lint checks the
test files too; no lint rule or exclusion was changed.

Fresh exact-head CI is required. Parent #733 passes its security audit, real
PostgreSQL16/Redis, Android, desktop, federation, self-host and security labs, but
its iOS run `41412274728` fails I07 on both simulator pairs. An accepted real
XCTest confirmation is not proof of native URL delivery. This socket/log unit
does not fix that native failure or the clock-only INSERT-to-durable-COMMIT
expiry gap documented in `P7_D2_MESSAGE_WRITE_FENCE.md`. #321/#209 and P7 remain
open; this is a draft development candidate, with no production merge or release
claim. #375 must not be merged or imported without explicit owner approval.
