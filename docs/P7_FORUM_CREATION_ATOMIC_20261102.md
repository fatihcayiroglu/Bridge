# Forum creation transaction boundary — P7 remains OPEN

Forum metadata and its optional first post previously used separate committed
repository writes. A post storage error, or expiry before that second write,
left a topic with messageCount=1 but no first post. The original route
regressions reproduce both failures: four passed, two failed, zero skipped.
Their original JSON/log is retained outside the repository.

ThreadRepository.createForumAtomic now owns one PostgreSQL connection and
BEGIN/COMMIT for both INSERTs. It locks the canonical tenant-scoped forum
channel FOR SHARE before thread insertion, following the existing
channel-before-thread lifecycle lock order. The existing 088/089 INSERT
fences remain active on both tables; no migration is altered. An SQL refusal
before commit rolls back metadata, post and initial count together. The
creator, thread id and tenant scope are derived once inside the repository;
post input cannot override them. Failure to roll back discards the connection
without masking the original operation error.

Compatibility review also found native JSONB arrays were being reparsed as
JSON text in forum listing/filtering; an actual array became an empty tag
list. The negative control reproduced this with46 passed/1 failed/zero skipped.
The reader now accepts native arrays and legacy JSON text, refusing malformed
values. The transaction uses INSERT RETURNING * so the response reflects the
actual persisted PostgreSQL row, as the previous PgCollection insert did.
The test-only adapter retains its existing representation. A suppressed
metadata INSERT fails closed instead of fabricating a persisted response.

The HTTP route keeps content/permission checks before the transaction and its
availability/publication check after successful COMMIT. It emits no creation
event until the complete unit has committed. Empty forum topics remain valid.
The test-only in-memory adapter compensates only its own new rows; it is not
production persistence or evidence of PostgreSQL concurrency.

## Verification

- Local focused repository/route regression set: initially203; final compatibility
  correction205 passed, zero failed/skipped. The real bearer HTTP test now
  asserts POST tag representation and GET tag-filter roundtrip on PostgreSQL.
- Local source contracts: 130 passed, zero failed/skipped.
- Production types pass. The first strict test-type check caught a widened
  ChannelType fixture literal; the fixture was corrected without changing the
  strict configuration. Final strict test types pass.
- Server lint/build, test ownership and exact-head CI status are recorded in
  the draft PR and external evidence report as they complete.
- A new real-PG suite requires explicit disposable PG_TEST_URL and
  REDIS_TEST_URL; missing prerequisites throw rather than skip. It runs in the
  existing PostgreSQL16/Redis workflow and the full PG/Redis/S3 suite. It tests
  complete and empty topics, invalid scope/type/expiry/tombstones, actual SQL
  first-post errors, deterministic clock expiry after admitted metadata,
  concurrent lifecycle locking, parallel independent topics and real bearer
  HTTP publication/refusal. Fixture-only triggers/sequence are removed after
  the suite. No existing database directories or production data are used.
- The clock test's nontransactional sequence proves the AFTER INSERT metadata
  hook was reached before its first-post refusal. The concurrency test observes
  pg_blocking_pids for both the writer's advisory barrier and the lifecycle
  writer's channel lock. Another connection sees neither uncommitted row.
- First exact-head PG16 run41421512045: 99 passed/2 failed/zero skipped.
  The two real bearer HTTP cases returned503 because the fixture did not boot
  the configured Redis adapter, so the production rate limiter failed closed.
  The correction starts the actual adapter and requires PONG, matching server
  prerequisites. Original status assertions/security controls are unchanged;
  the original complete CI log and artifact remain first-failure evidence.
- Intermediate f4770e21 passed101 SQL (88 existing+13 forum),16 planner,
  406 server and55 client cases on real PG16.15/Redis. That evidence does not
  qualify the later RETURNING/tag compatibility head, which needs fresh CI.
- Full Quality41424089972 on bd085797 failed13 forum setup cases while329
  other PG/Redis/S3 cases passed: its actual service is PostgreSQL18, whereas
  the new suite hardcoded16. The dedicated P7 lane remains actual PostgreSQL16
  and independently refuses any other major before Jest. Each workflow now
  declares its exact expected test major (16 or18); the suite still checks
  exact equality, and parser tests reject ambiguous declarations. No liveness,
  SQL, rollback, HTTP, coverage or concurrency assertion is removed. Old full
  failure logs/artifact remain evidence; neither lane substitutes for the other.

## Remaining acceptance

This fixes a multi-write atomicity defect, not the purely clock-driven
INSERT-to-durable-COMMIT guarantee. Time can still pass after the last fence
check before durable completion; that acceptance remains UNSATISFIED. An
ambiguous transport failure during COMMIT may have committed the complete
unit, so it is not described as proven rollback. Topic creation has no new
idempotency token. Reply insertion and later counter updates remain a separate
open atomicity boundary.

The branch starts at #734 bd9183f73b763418bbf3b2f204d3b281c0a8ea67,
preserving #733 security dependencies and #732 native evidence integration.
Concurrent #735/#736 iOS diagnostics are not replaced or imported blindly.
#734's separate iOS18.5 I07 failure remains a native acceptance blocker; old
#730 green results are not promoted to this head. No main merge, deployment,
production migration, #375 import or Abuse Lab B1 change. Keep P7 open.
