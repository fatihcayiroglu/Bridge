# P7 thread management availability boundary — 2026-11-02

## Defect and scope

At the #743 source head, `GET /api/threads/:threadId`, history and channel forum listing had canonical read-availability guards. However the four authenticated user-facing management routes (`PATCH /:threadId/pin`, `PATCH /:threadId/lock`, `PATCH /:threadId`, and `DELETE /:threadId`) checked permissions without checking whether their parent channel was expired, tombstoned or unavailable for verification. A moderator could therefore update or delete expired forum metadata and publish success.

## Change

All four routes now use the existing canonical `requireLiveWriteChannel(channelId, serverId, ...)` after authorization and before mutation. Missing, expired, tombstoned or cross-tenant channels fail with bounded `404 Thread not found`; unavailable PostgreSQL authority fails closed as `503 Channel availability could not be verified`. The result never contains database exception details.

After asynchronous storage, each route checks the same authority again and suppresses `forum:thread:updated` / `forum:thread:deleted` and success responses if the channel is no longer verifiably live. Existing permission and payload validation rules are not loosened.

Focused mocked-storage tests cover each of the four routes in three states: pre-mutation expiry, unverified canonical availability, and post-storage denial (12 test cases). Tests explicitly preserve the distinction between committed metadata and suppressed HTTP/event publication.

## Remaining unsatisfied guarantees

- This route-level preflight and postcheck **do not** make metadata updates or deletions transactionally atomic with expiry. An UPDATE or DELETE can commit just before the second availability check fails. In particular a DELETE may already have removed the thread even when the response is a bounded denial. Cleanup and rollback/roll-forward design require a separate transactional review.
- Migration 088 fences new `threads` and `thread_messages` INSERTs, not metadata UPDATE/DELETE. Do not claim this change closes the clock-only INSERT-to-durable-COMMIT expiry window or provides a SQL UPDATE/DELETE fence.
- Existing retention/moderation jobs are unaffected; user-facing management refusals do not replace authorized internal cleanup semantics.
- Existing draft #743's read-path acceptance, native I07, Android #209, Wayland #416, physical-device evidence and broader P7 release gates remain independent.

## Verification

Exact-head CI is required. This branch enables the unchanged full Quality Gate for its stacked base (#743) and uses the existing P7 real PostgreSQL/Redis workflow that executes `thread-write-async-expiry.test.ts` as a required regression file. **No test, build, migration, native or CI PASS is claimed before the exact-head workflows finish.** No skipped application cases or reruns are permitted to mask failures.

No production-main merge, deployment, production data access, #375 import or Abuse Lab B1 modifications.
