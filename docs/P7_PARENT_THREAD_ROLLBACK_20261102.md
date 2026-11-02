# Parent-thread transaction failure ownership

createForParentAtomic swallowed a ROLLBACK failure and then released the client
without the error. This did not require the pool to discard an unconfirmed
transaction connection. It also explicitly rolled back before throwing a
missing-parent refusal; a failed rollback there replaced the actual refusal,
and the catch block attempted a second rollback.

Use one catch-owned rollback and pass its error to release(error), preserving
the original operation exception. The installed pg-pool implementation removes
a client when its release error is truthy. Other driver flags can also remove
broken connections; the previous code is not described as always reusing a
disconnected client. No row-lock order, query ownership, write fence, commit
boundary or successful response changes.

The first strengthened regression run on current #734 source had94 passed,
2 failed, zero skipped: missing discard signal and masked missing-parent error.
Original JSON/log is retained. After correction, the relevant repository,
transaction-owner and thread route suites pass181/181 with zero skips.
These tests use an explicit pool-client stub and prove transaction/error/release
ownership, not actual PostgreSQL network failure or failover. Exact-head real
PostgreSQL and full Quality Gate results remain separately required and are
recorded in the PR/evidence report when they complete.

Base #734 bd9183f73b763418bbf3b2f204d3b281c0a8ea67 preserves the security
and current native integration work. Separate #737 forum atomicity is not part
of this branch; both changes must be reviewed together before integration.
No production merge, deployment, migration, #375 import or Abuse Lab B1 change.
P7 remains open, including durable-COMMIT deadline and native acceptance gaps.
