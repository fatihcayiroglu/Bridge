# P7 thread HTTP read expiry — 2026-11-02

## Defect and behavior

The thread detail, thread history and channel thread-list GET handlers checked
membership and permissions but did not check canonical channel availability.
An owner could therefore read retained thread content after channel expiry.
The first regression run preserved 10 failing and 10 passing tests, zero skipped.

These three handlers now use the existing shared PostgreSQL channel/tenant,
tombstone and database-clock policy before authorization and again immediately
before returning content. Missing, expired, tombstoned or mismatched channels
receive bounded 404 responses. An unavailable authority receives 503. Normal
membership and permission checks remain required. No authentication, migration,
TLS, assertion or coverage threshold is weakened.

## Verification

- Focused local regression suite: 194 passed, zero failed/skipped.
- Source contracts: 130 passed, zero failed/skipped.
- Test ownership: zero orphaned or unavailable test files.
- Production and strict test types, lint and build: record final command results
  and exact-head CI evidence in the PR before claiming success.
- 23 new PostgreSQL/Redis cases exercise actual bearer-authenticated HTTP reads:
  permanent/active positives, expiry, retained tombstones, removed channels,
  expiry during actual membership/history/list SQL lookups, and initial/final
  authority failures. The latter failures are controlled fault injection at the
  authority boundary, not a real database-service outage. Integration is
  **NOT EXECUTED** until an exact-head run succeeds.

The regression's mock store is test-only. Integration uses fresh disposable CI
databases and users; no production data or existing local database directory is
accessed. Preserve all first-failure JSON/logs under the local evidence directory
`outputs/bridge-p7-thread-read-20261102`.

## Boundaries

The second check observes availability at its query snapshot; it does not hold a
lock across the network response or guarantee secrecy after a later wall-clock
deadline. The pure clock INSERT-to-durable-COMMIT guarantee remains
**UNSATISFIED**, including the retained real SQL counterexamples in the parent
branch. This change does not establish socket join, notifications, native PKCE,
encrypted restart recovery, physical-device compatibility or startup targets.

This draft stacks on #742 at `191c1e782826947b4ab08c2d889e4d32a7c285c6`.
Original #737/#741/#742 histories remain intact. Keep P7 open, preserve Capacitor,
web and Electron, and do not merge production main, import #375, deploy or modify
Abuse Lab B1.
