# P7 channel write availability boundaries

This development branch extends `f8ce8e8f`; it does not activate expiring
channels or import the lifecycle implementation from PR #375. P7 remains open.

## Contract

`channelWriteExpiryGuard` delegates to the canonical channel read-availability
query. PostgreSQL supplies the clock, channel tenant and tombstone checks.
Permanent channels remain writable. Missing, expired, tombstoned or wrong-tenant
channels are denied. A database failure is `unverifiable`, never evidence that
a channel is live. Test-mode fallback uses the existing isolated test store.

Message send/replay, file send, edit, delete, reactions, pins, bulk deletion,
reports, thread creation/replies and scheduled dispatch check availability.
Rechecks after asynchronous moderation, permission, acknowledgement-cache and
publication-cache work close known stale-admission windows. Scheduled dispatch
also rechecks authority before finalizing its claim and broadcasting.

Socket store outages return `AVAILABILITY_UNVERIFIABLE` where the protocol has
a refusal response. The web client's encrypted mutation journal retains the
original operation/nonce as queued for later explicit or reconnection replay;
it does not immediately loop or turn the outage into a terminal rejection.
This change makes no new React Native durability or compatibility claim.

## Remaining acceptance requirements

These checks are **not a transaction-level write fence**. Expiry can still
occur between a successful query and a subsequent write, or during a commit.
Post-write checks suppress a success response/broadcast but do not undo a row
already committed. Thread creation can leave partial persisted work when a
later check refuses. Commit-time fencing, cleanup/retention semantics and
lifecycle integration require separate review and real database evidence.
Prior delivery acknowledgements are also bound to the requested account and
channel. Cached, durable and concurrent INSERT-winner paths refuse a different
scope with bounded `NONCE_CONFLICT`, without revealing the original message id,
overwriting its cache or creating another message. Durable rows must also match
the requested server. Legacy cache records omit serverId; their globally unique
channel id is checked after the current channel/server pair is authorized.
The existing per-user ACK uniqueness scope is preserved: another account can
still use the same id, while a retry in the original channel remains valid.

ACK cache entries must have bounded string identifiers, the expected owner and
a safe integer timestamp. Corrupt entries are cache misses: the existing
per-user durable lookup reconstructs the acknowledgement without another insert
or broadcast. Only known ACK fields leave the cache reader. A new delivery's
ACK uses the persisted creation timestamp, matching the durable recovery path;
cache loss/restart must not change that acknowledgement's timestamp. These
checks validate cache metadata, not cryptographic authenticity or payload identity.
The follow-up ACK authority check now re-reads the per-user durable PostgreSQL row
even when Redis returns structurally valid metadata: forged message identifiers
or timestamps are replaced from SQL, and an orphan cached ACK cannot authorize
a delivery. A failed SQL lookup emits retryable AVAILABILITY_UNVERIFIABLE rather
than acknowledging a cache-only claim. This deliberately adds one indexed SQL
read on ACK replay; it does not add a payload fingerprint or guarantee the
underlying ACK record cannot be modified by a privileged database operator.

Immutable original-payload binding remains open. Comparing an old send against
the message's current content would incorrectly reject a valid retry after an
edit; a separately reviewed persisted payload fingerprint is required. These
scope checks do not claim to detect different content under the same id in the
same channel.

PR #375 and integrations containing it must not enter production main without
explicit owner approval. No deployment or production data access is needed.

## Verification and evidence

Local Windows verification on 2026-11-01: 330/330 targeted server regressions,
55/55 client regressions and 51/51 Electron tests; zero skipped tests in those
completed runs. Production/client TypeScript, strict test type ratchet, server
lint and server build passed. Initial failing regression reports are preserved
outside the checkout, including asynchronous expiry, file-send bypass and
retryable mutation refusal cases. The initial full server run did not finish.
Two upload suites initially recorded 64 passes and four Windows `ECONNRESET`
failures. An isolated Express/Supertest probe reproduced an early 413 response
being hidden by `Connection: close` while the client was still writing its
large body. Using keep-alive in those test helpers makes the real response
readable: all 68 tests now pass, including their unchanged status, response
body and no-disk-write assertions. No transport error is accepted as success;
the production upload route was not changed. The original failure reports
remain preserved.

The dedicated `p7-write-expiry.yml` workflow uses disposable PostgreSQL 16 and
Redis services without host data volumes. Its new integration suite exercises
the real adapter, SQL clock/tombstones, bearer middleware, revoked sessions,
cross-account denial, stable-ID replay, post-commit refusal and worker claims.
Socket transport is a recorder; this is not a genuine native/browser PKCE or
network interruption test. Integration is unverified until the exact-head CI
run completes successfully with zero skipped tests. No assertion or audit
threshold is relaxed. High-severity audit findings were patched; remaining
low/moderate advisories are still reported by npm audit.
