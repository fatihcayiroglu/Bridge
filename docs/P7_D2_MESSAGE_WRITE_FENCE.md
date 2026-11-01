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
publication-cache work close known stale-admission windows. Shared single-message
delete now repeats the availability proof after its cascade and cache invalidation,
before returning success or broadcasting. If expiry or a database outage occurs
after the cascade commits, the row can remain scrubbed while success/publication
is refused; this is not a rollback or a transaction-level expiry barrier. Scheduled dispatch
also rechecks authority before finalizing its claim and broadcasting.

Socket store outages return `AVAILABILITY_UNVERIFIABLE` where the protocol has
a refusal response. The web client's encrypted mutation journal retains the
original operation/nonce as queued for later explicit or reconnection replay;
it does not immediately loop or turn the outage into a terminal rejection.
This change makes no new React Native durability or compatibility claim.

## Remaining acceptance requirements

New `messages` rows are fenced at INSERT time (migration 086): a BEFORE
INSERT trigger on `messages` refuses the INSERT itself — SQLSTATE BR001,
message `BRIDGE_CHANNEL_WRITE_FENCE` — when the channel row is missing,
belongs to another tenant, carries a tombstone, or its `expiresAt` has
passed the SQL clock. This closes the preflight-to-INSERT race for writers
of this table (socket send, file send, scheduled dispatch, webhook, bridge
crosspost, plugin, system log): the handler maps
the refusal to the same bounded `CHANNEL_NOT_FOUND` denial, and the
scheduled dispatcher marks its schedule terminally
(`channel_write_fence`) instead of spending its retry budget on a
permanent refusal. The fence holds FOR SHARE on the channels row for the
insert's transaction, so an in-flight expiry UPDATE waits until the insert
commits, and an expiry committed first is re-read and still refused.

Migration 087 enforces the tombstone side of this protocol with a BEFORE
INSERT trigger on `channel_expiry_tombstones`. It performs a no-op UPDATE
of the existing channel's `expiryVersion`: the value is unchanged, but the
row lock conflicts with the message fence's FOR SHARE until transaction end.
The new row version also forces a stale REPEATABLE READ / SERIALIZABLE
message writer to abort instead of overlooking a committed tombstone in its
older snapshot. A plain FOR UPDATE lock alone would not provide that version
change. Message-first and tombstone-first transactions have an explicit
ordering; rollback releases the lock without creating a durable refusal.
Existing-parent tenant mismatches and attempts to move a tombstone's channel
or server identity raise BR002. Cleanup-state updates remain available, and
parentless tombstones are allowed so deletion cannot erase durable refusal.
No expiry deadline or expiryVersion value is modified. Bulk writers can
deadlock on inconsistent channel order; PostgreSQL aborts a participant,
never admits a bypass. Lifecycle workers must use consistent ordering and
handle transaction failure without treating it as successful cleanup.

**Full commit-time expiry acceptance remains unsatisfied.** The trigger is
not deferred and COMMIT does not repeat its clock check. A row admitted while
live can still commit after `expiresAt` if only time advances, without a
concurrent channel update. The characterization tests record this admitted
row and a denied later availability query; their success is evidence of the
limitation, not a security closure. The earlier 086-only unlocked-tombstone
characterization is preserved in #720's history; with 087 the equivalent
writer must wait for the admitted message to end before its tombstone can
commit. Real-PG regression assertions now require the blocking backend
relationship and both COMMIT/ROLLBACK outcomes. This interlock does not add a
clock-at-COMMIT check. It also does not delete messages admitted before the
tombstone, implement cleanup workers, validate historic tombstones, prevent
privileged trigger disablement/deletion. Thread protection is added separately
by migration 088 below.

087 rollback refuses while any durable tombstone exists, leaving its trigger
and all data intact; an empty isolated down/up cycle is tested. Do not delete
security records to force a downgrade. Deployments must use a forward repair
when retained tombstones prevent rollback. 084/086 migration bytes remain
unchanged. Exact-head real-PostgreSQL/Redis CI is required before claiming
this new interlock verified; source checks and unit mocks are not proof.

Thread replies/first posts use `thread_messages`, not `messages`; migration
086 alone does not fence that table or thread metadata. Migration 088 adds
BEFORE INSERT guards to both `threads` and `thread_messages`, using BR001 and
the existing bounded channel-unavailable refusal. It locks the canonical
channel FOR SHARE, verifies its server, and then locks/verifies the referenced
thread (reply) or optional parent message (message-rooted thread). A reply's
claimed channel/server MUST match the actual thread; a claimed parent message
MUST exist in the same channel/server. Forum NULL parents remain valid.
The SQL clock/tombstone check occurs AFTER reference-lock waits, preventing
an early liveness check from being carried across a long thread/parent wait.
087's no-op channel UPDATE interlocks tombstoners with both new INSERT paths;
stale REPEATABLE READ/SERIALIZABLE snapshots fail closed. These structural
guards do not grant membership, permissions, or permission to post to a locked
thread; route authorization/content policy remains required.

Production writer audit: the forum-create route uses Threads.insert and
Threads.insertMessage; message-rooted creation uses createForParentAtomic;
reply submission uses insertMessageIdempotent, whose insertMessage delegates
to db.threadMessages.insert. All new SQL INSERTs hit the guards, including
future direct writers. createForParentAtomic now takes the channel lock before
its parent-message lock, matching lifecycle/fence ordering. Thread routes map
BR001 to a fixed404 without SQL details, counters, success events or ACKs.

088 does not rewrite historical rows, add destructive FKs, fence UPDATE/DELETE,
or supply a full durable-COMMIT clock guarantee. The clock-only limitation is
explicitly characterized for replies at all three isolation levels. Existing
forum metadata and first-reply writes are separate transactions: a later
refusal does not roll back already committed metadata. Scope-moving internal
UPDATEs and later deletion/cleanup still need lifecycle review; no claim of
permanent referential consistency is made. Populated rollback refuses under
table locks without deleting data; empty down/up and interrupted-up recovery
are tested. Installing it on old data preserves that data while refusing new
invalid writes. The pre-existing nonce-only real-PG fixture now seeds actual
forum channels/threads/users; nonce collision/assertion semantics are unchanged.

`messages` has no
channel foreign key here: an admitted insert holding FOR SHARE blocks a
concurrent parent DELETE, but this does not prove that later deletion cannot
leave orphan rows. Lifecycle deletion/cleanup ordering needs separate review.

Focused real-PG tests also retain strict mixed-batch atomic rollback,
BEFORE-trigger execution for ON CONFLICT DO NOTHING, deletion-lock refusal,
and moderation/retention UPDATE behavior. Lock assertions observe actual
`pg_blocking_pids`, rather than treating elapsed time alone as proof.

UPDATE-time SQL fencing is deliberately NOT included, so internal moderation
and retention can still update expired-channel rows. User-facing mutation
routes keep their existing authorization and availability checks; this does
not grant ordinary edits/deletes into expired channels. Expiry can still occur between a successful
preflight and a non-message write (thread metadata, reports, bulk
operations), or during those commits; post-write checks suppress a
success response/broadcast but do not undo a row already committed.
Cleanup/retention semantics and lifecycle integration still require
separate review and real database evidence.
Prior delivery acknowledgements are bound to the requested account, channel
and server using the canonical per-user SQL row. Cached hints cannot cause a
terminal scope refusal. Durable and concurrent INSERT-winner scope mismatches
return bounded `NONCE_CONFLICT` without revealing the original message id,
overwriting its cache or creating another message. Current channel/server
authorization and availability are checked before returning an old delivery.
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
even when Redis returns structurally valid metadata: forged message identifiers,
timestamps, channel ids and user ids are replaced from SQL, and an orphan
cached ACK cannot authorize a delivery. A cache-only scope conflict is
never terminal: the canonical per-user SQL row decides whether a different
channel is actually bound to that ackId. A failed SQL lookup emits retryable AVAILABILITY_UNVERIFIABLE rather
than acknowledging a cache-only claim. This deliberately adds one indexed SQL
read on ACK replay; it does not guarantee the
underlying ACK record cannot be modified by a privileged database operator.

Original-payload binding is durable (migration 085). Every new ackId delivery
persists a SHA-256 fingerprint of the canonical send payload
(`lib/ackPayloadBinding.ts`) beside the per-user unique key. A replay — cached,
durable or concurrent-INSERT-race — must reproduce that fingerprint to be
acknowledged; different content under an already-delivered id in the same
channel is refused with terminal `ACK_PAYLOAD_MISMATCH` (no second row, no
publication, no cache rewrite, no policy side effects). The fingerprint is
computed from the payload at send and replay time, never from the row's
current content, so a faithful retry after a later edit is still
acknowledged; the echo-only `_tmpId` is not content and is excluded. Rows
written before migration 085 carry no fingerprint and keep the pre-binding
replay behaviour; that legacy window closes only as old rows age out. The
binding defends against replay confusion, not against a privileged database
operator who can rewrite both the row and its fingerprint.

Multi-message bulk deletion still has a separate commit window and is outside
this single-message delete-publication follow-up. No postcheck rolls back
a cascade that has already committed.

PR #375 and integrations containing it must not enter production main without
explicit owner approval. No deployment or production data access is needed.

## Verification and evidence

Migration 089 fixes a separate relation-resolution bypass. Real PostgreSQL16
tests reproduced an expired-channel insert, a hidden-tombstone insert and a
wrong-tenant tombstone using same-name temporary tables from a NOLOGIN,
non-superuser role without TRIGGER privilege. The original failing run is
retained. Two additional ownership fixtures initially lacked required fields;
those are corrected without changing their BR001 assertions.

The public-schema application guards from086/087/088 now have function-local
`search_path = pg_catalog, public, pg_temp`. Explicitly placing pg_temp last
matters: omitting it would still search temporary relations first. The setting
does not elevate privileges, alter trigger bodies/lock modes, rewrite data,
or leak into the caller's search path. New tests exercise expiry, tombstones,
parent/thread ownership,087 tenant checks, valid public writes under explicit
temporary-first caller paths, invoker privileges and populated downgrade
refusal. Existing lock/isolation tests must remain green with the fixed lookup.
089 is for the existing public-schema installation; custom-schema relocation
is not newly supported. Populated downgrade refuses under table locks and
requires forward repair. Clock-only durable-COMMIT acceptance remains
UNSATISFIED. Exact fixed-head real SQL and full Quality remain required.

PostgreSQL's [search_path documentation](https://www.postgresql.org/docs/16/runtime-config-client.html#GUC-SEARCH-PATH)
describes implicit pg_temp relation lookup and function-local settings are
defined by [ALTER FUNCTION](https://www.postgresql.org/docs/16/sql-alterfunction.html).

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

2026-11-01 payload binding (migration 085): fingerprint computed at send and
verified on both durable replay paths, terminal `ACK_PAYLOAD_MISMATCH`
refusal, fail-closed rollback, schema/allowlist/entity registration and
client product copy in all ten locales. Local Windows verification on the
stacked child head: 276/276 targeted server regressions across eleven
suites (including the extended messages-send suite, 115/115), 128/128
product-surface contracts (one new binding contract), the remaining
release-integrity checks, server and client TypeScript, and server lint;
zero skipped tests in those completed runs. Pre-existing local-Windows-only
failures (shell/openssl-dependent backup and portable-key suites, one
path-separator self-check, one localStorage-dependent client suite) were
re-measured on the parent head and are unchanged by this work; Linux CI is
the authority for those. Real PostgreSQL 16/Redis regressions — fingerprint
persisted through the real adapter, faithful replay, mismatch refusal with
and without Redis, legacy-row compatibility — run in the dedicated
`p7-write-expiry.yml` workflow on the exact head and are unverified until
that run completes.

2026-11-01 commit-time write fence (migration 086): local Windows
verification — 119/119 messages-send Jest, 142/142 across the two
send/scheduler suites, 42/42 expiry regression suites, 129/129
product-surface contracts, server and strict TypeScript, zero skipped
tests in those completed runs. The real PostgreSQL 16 fence regressions —
preflight forced live with expiry and tombstone committed before the
INSERT; a held expiry UPDATE blocking the INSERT then refusing it; a held
INSERT delaying the expiry UPDATE until commit; missing-channel and
cross-tenant INSERT refusals; scheduled dispatch marked terminally on a
fence refusal — plus the migration-rollback chain and the full unweakened
Quality Gate run on the exact head in `p7-write-expiry.yml` and are
unverified until those runs complete.
