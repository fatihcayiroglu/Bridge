# Atomic HTTP thread replies — P7 OPEN

Previously the reply INSERT, thread counter and optional parent-message counter
committed independently. A counter error could leave a stored reply with missing
counts; its nonce retry then returned that row without repairing the missing
operation. Negative controls on the current source also exposed a mismatched
persisted nonce scope being returned and a thread locked during asynchronous
content enforcement still accepting a new reply. The initial route suite had
six passed/four failed/zero skipped; original logs/JSON are retained.

The HTTP handler now calls appendReplyAtomic. One PostgreSQL connection owns
BEGIN/COMMIT for the new reply and both counter updates. Lock order is canonical
channel FOR SHARE, optional parent message FOR UPDATE, then thread FOR UPDATE.
The initially discovered parent reference is rechecked under the thread lock;
scope changes or missing referenced rows fail closed. The thread's locked flag
is rechecked there and yields the bounded423 response. The original088/089
INSERT fences remain active. No migration is changed.

The existing unique(threadId,userId,clientNonce) partial index remains the
idempotency authority. Canonical replay is scoped by user, thread, channel and
tenant and never increments counters or publishes a second creation event.
The old insert-only primitive remains for compatibility/tests; the source audit
found one production HTTP reply writer, now using this transaction boundary.
Forum initial posts already have their separate atomic metadata/post boundary.
Arbitrary direct SQL/legacy insertion is not promised automatic counter updates.

HTTP success/realtime publication follows successful COMMIT and the existing
availability gate. lastMessageAt uses GREATEST against the stored timestamp.
Any pre-COMMIT SQL fault rolls back message and both counters. A failed rollback
discards the client while preserving the original operation error. Ambiguous
COMMIT transport failure is not proof of rollback, and no transactional outbox
for post-commit event publication is added here.

The test-only memory adapter serializes its own reply operations and compensates
only the new message/counter fields. The first corrected run caught its mutable
counter snapshot (104 passed/one failed); primitive values are now copied before
mutation. This adapter is not production durability or SQL concurrency evidence.

## Verification scope

Local focused SQL-owner/route/forum tests passed262/262 before the explicit
PG-lane parser merge; final counts and strict types/lint/build/ownership/source
checks are recorded in the draft PR/external report. No tests are disabled.
The final combined local selection passed270/270. The existing source contract
initially failed129 passed/one failed because it required the old insert-only
route call plus a later counter write. It now requires the atomic owner, bans
that separate route counter write and still requires duplicate return before
publication. Runtime counter faults/nonce regressions remain independent proof;
the static wiring assertion is not database atomicity evidence.

The new real-PG suite requires explicit disposable PG_TEST_URL/REDIS_TEST_URL,
actual Redis startup/PONG and exact configured PostgreSQL major. Dedicated P7
CI still independently requires16; the existing full Quality lane declares18.
Neither version substitutes for the other. The environment correction preserves
the actual13-failure PG18 first-run evidence from #737.

Real cases include actual thread/parent counter SQL faults plus same-nonce
recovery, eight overlapping transactions with advisory barriers and observed
pg_blocking_pids, cross-user/thread nonce isolation, nonce-free posts, monotonic
lastMessageAt, expiry/locking while waiting and corrupted replay scope refusal.
A genuine bearer HTTP fixture destroys the TCP response only when the actual
production handler returns the committed message; retry must return its same
id with exactly one stored row, one counter increment and one recorded event.
The authenticated history endpoint must also contain exactly that one row.
An actual HTTP parent-counter SQL fault must expose no success ACK/event and
recover once under the same nonce. An explicit UNSATISFIED characterization
waits in an AFTER INSERT fixture hook until the SQL deadline passes, proves
that admission occurred, and observes the complete persisted unit plus404/no
publication. Passing that counterexample does not close expiry acceptance or
claim rollback of the already committed message.
That is backend HTTP acknowledgement-loss evidence, not native PKCE, simulator,
WebSocket-client, TLS, encrypted offline recovery or physical-device evidence.

First native/platform failures, Android209/Wayland416 causes, minimum versions
and startup targets remain open. Pure clock-driven INSERT-to-durable-COMMIT
expiry is still UNSATISFIED; these row locks/counter updates do not close it.
No main merge/deployment, production data/migration, #375 import or Abuse Lab B1
change. Preserve all prior histories and keep P7/drafts open.
