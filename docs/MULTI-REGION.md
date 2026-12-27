# Several regions

Owner decision of 2026-12-27: complete the multi-region architecture, database replication, regional failover and
recovery, and validate them on local multi-node environments and free CI. No paid server is provisioned without a
separate approval. Acceptance in a physical second region is an **external blocker**, not done.

## What Bridge does

| Part | Where | What it does |
|---|---|---|
| One PostgreSQL cluster over regions | PostgreSQL streaming replication (`pg_basebackup`, `primary_conninfo`) | One primary takes writes; every other region has a hot standby. Bridge needs nothing of the database beyond what PostgreSQL ships. |
| Where writes go | `server/db/postgres/primaryFinder.ts`, `server/db/postgres/pool.ts` | `DATABASE_URLS="eu=postgresql://…,us=postgresql://…"`. Every node asks every server every `BRIDGE_DB_PRIMARY_CHECK_MS` (2 s) what it is, and writes to the primary with the highest timeline. Connections to any other server are closed at once. |
| Fencing | the same | A promotion raises the timeline. An old primary that comes back on its old timeline is never written to again. Two primaries on one timeline, or servers of different clusters (system identifier), stop all writes until an operator acts. |
| Regional status | `GET /api/health/regions` | Each region: `primary`, `standby` (with its replay lag in seconds), `fenced` or `unreachable`, and where this node writes. Region names only: no host, address or error. |
| Readiness | `GET /api/health/ready` | A node with no server that takes writes is not ready and leaves load-balancer rotation. |
| Promotion | `node dist/db/region-failover.js status \| promote <region>` | Refuses while a primary on the highest timeline still answers (two primaries). `--even-if-reachable` is for a planned switchover after writes were stopped. |
| Recovery | `pg_rewind`, then `standby.signal` and `primary_conninfo` | The old primary becomes a standby of the new one and receives what was written while it was away. |

Promotion is an operator's decision. A node must never promote: one that only lost its own link to the primary
would make a second primary. Automatic promotion needs a consensus service (Patroni, a managed database's own
failover), and the nodes follow it the same way.

## Losing acknowledged writes

With asynchronous replication a failover loses what the standby had not replayed yet: at most the lag that
`/api/health/regions` shows. With `synchronous_standby_names` set on the primary, a write is acknowledged only once
the standby has it, and a lost region loses no acknowledged write. The price: when that standby is down, writes
wait. The lab measures both.

## Steps for an operator

1. Region A is lost. `/api/health/regions` on a node of region B shows A `unreachable`, writes `null`; the nodes are
   not ready.
2. `DATABASE_URLS=… node dist/db/region-failover.js promote b`. The tool checks that no primary on the highest
   timeline answers, then calls `pg_promote()`.
3. The nodes of every region follow within one check. Nothing restarts.
4. When A comes back, its old primary is `fenced`. Stop it cleanly, run
   `pg_rewind --target-pgdata=<A data> --source-server='host=<B> …'`, add `standby.signal` and `primary_conninfo`
   to B, start it. It is `standby` again.

## Evidence

`scripts/regionlab/run.mjs` builds both regions on one host and checks every step above (29 checks), including a
write acknowledged just before the loss. CI: `.github/workflows/region-evidence.yml` (on changes to these files,
weekly, on demand). Measured on 2026-12-27: about 0.8 s from losing the region to writes working again, when the
promotion follows at once.

This is not a second physical region: there is no WAN latency, no partition between two hosts, and one disk.
That acceptance needs a host in a second region (register D10-39-02, -17, -18).
