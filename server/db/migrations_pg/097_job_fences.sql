-- 097: durable write-side fence for leased jobs (P9-D, lib/pgFencing.ts).
--
-- A Redis lease cannot, by itself, stop a stale owner: after an asynchronous Redis
-- failover two owners can briefly hold a lease, and a fencing token can repeat. The
-- resource being written therefore keeps its own durable record of the highest
-- (token, owner) it accepted, and a write is accepted only inside the same
-- transaction that updates this row. One row per fenced resource; rows hold no
-- user content.
--
-- Accept rule (enforced in the UPDATE, not in application code):
--   a token strictly greater than the stored one, or the SAME token from the SAME owner.
-- A repeated token from a different owner is refused, which is what a failover
-- that lost the Redis counter produces.
CREATE TABLE IF NOT EXISTS job_fences (
  resource    TEXT PRIMARY KEY,
  token       BIGINT NOT NULL CHECK (token >= 1),
  owner       TEXT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
