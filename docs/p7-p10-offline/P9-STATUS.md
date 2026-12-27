# P9 status — offline pass of 2026-11-11

**P9 is not started as an accepted phase.** No infrastructure was provisioned, no database or Redis was contacted, and no migration was written or run. The modules below are single-process building blocks that a multi-region deployment would need. After round 2 (§5) four of them are connected to live paths, each behind a flag that is off by default; a deployment without the new environment variables behaves exactly as before.

Scope note: the P7 contract's frozen P9 lists sustained multi-node scale, edge routing, PostgreSQL/Redis at scale, zero-downtime migrations, DR/PITR, soak ceilings and device/cellular/accessibility labs. This pass covers only the code-level foundations for regional reliability (`ARCHITECTURE-DECISIONS-PENDING.md` N1).

## 1. Implemented in this pass
| Task | Files | Notes | Status |
|---|---|---|---|
| Backoff, retry budget, circuit breaker | `server/lib/resilience.ts`, `server/tests/resilience.test.ts` | Injected clock and random source; a refused call throws a typed `CircuitOpenError` and never fabricates a result; retries bounded per call and per dependency. | `IMPLEMENTED_UNVERIFIED` |
| Trace correlation | `server/lib/traceContext.ts`, `server/tests/trace-context.test.ts` | W3C `traceparent` v00. Malformed headers are ignored, not rejected; `tracestate` is never read or forwarded; inbound sampling is untrusted by default. | `IMPLEMENTED_UNVERIFIED` |
| Region identity and residency | `server/lib/regionConfig.ts`, `server/tests/region-config.test.ts` | `BRIDGE_REGION`, `BRIDGE_REGIONS`, `BRIDGE_RESIDENCY_ZONES`; fail-closed validation of region claims; `mayReplicateUserData`; `regionKey` cache/queue namespaces; a pure `decideRoute` policy that refuses instead of guessing. | `IMPLEMENTED_UNVERIFIED` |
| Worker ownership | `server/lib/fencedLease.ts`, `server/tests/fenced-lease.test.ts` | Lease interface, in-memory store, Redis store as three Lua scripts behind an injected evaluator, and the `FencingGuard` rule. The header states the limits: not a consensus lock; the fencing check must be durable in the protected resource. | `IMPLEMENTED_UNVERIFIED`; Redis scripts never executed |
| Queue delivery contract | `server/lib/queueDelivery.ts`, `server/tests/queue-delivery.test.ts` | At-least-once model; bounded dedup window; retry / dead-letter decision; corrupt attempt state is terminal; dead-letter records carry no payload. | `IMPLEMENTED_UNVERIFIED` |

Design outputs: `P9-FAILURE-MODES.md` (region, database primary, Redis, queue duplication, partition, divergence, recovery/rollback, DR validation).

## 2. Already present (not duplicated)
| Request item | Where |
|---|---|
| Request correlation inside one process | `server/lib/requestContext.ts`, `server/middleware/requestId.ts` |
| Structured logging, metrics, health/readiness | `server/lib/logger.ts`, `server/middleware/metrics.ts`, `server/routes/health.ts`, `docs/OBSERVABILITY.md`, `docs/ADR-0009-observability-strategy.md` |
| Multi-node (one region) coordination | `server/lib/redisAdapter.ts`, `sfuRegistry.ts`, `nodeLiveness.ts`, `docs/MULTI-INSTANCE.md`, `docs/DISTRIBUTED_AUTHORITY.md`, `scripts/multinode` |
| Durable queues with bounded retries | `server/routes/outgoingWebhooks.ts`, `server/jobs/scheduledMessages.ts`, `server/routes/federation/delivery.ts` |
| Graceful shutdown and request draining | `server/lib/gracefulShutdown.ts`, `httpRequestDrain.ts` |
| Backup/restore and runbooks | `backup/`, `docs/BACKUP-RESTORE.md`, `docs/RUNBOOK-*.md`, `docs/DEPENDENCY-DEGRADATION.md` |
| Migration safety and partition decision | `docs/P7_D3_*`, `docs/P7_D1_PARTITION_DECISION.md` (owner decision D9) |

## 3. Not implemented, with the reason
| Request item | State | Reason |
|---|---|---|
| Region keys in the cache, fenced leases in jobs, breakers around further dependencies, outbound trace propagation | `NOT_IMPLEMENTED` — `BLOCKED_BY_TESTS` | Each changes a tested hot path (key names, job ownership, outbound headers). Changing Redis key names in particular is a compatibility break across a rolling deploy and needs a migration plan and a multi-node run. Round 2 wired only what could be made inert by default (§5). |
| Region-aware PostgreSQL schema, replication, migrations | `NOT_IMPLEMENTED` — `BLOCKED_BY_OWNER_DECISION` / `BLOCKED_BY_INFRASTRUCTURE` | Needs the region model decision (N7) and D9 (partitioning). No migration file was added: numbering collisions already cost one reconciliation (085), and an unrun migration is not a safe artifact. |
| ↳ update 2026-12-27 | `DONE_LOCALLY` | Owner decision: replication, regional failover and recovery are built on PostgreSQL streaming replication (`server/db/postgres/primaryFinder.ts`, `server/db/region-failover.ts`, `GET /api/health/regions`) and proven with two regions on one host (`scripts/regionlab`, CI `region-evidence.yml`). A physical second region remains an external blocker. See `docs/MULTI-REGION.md`. |
| Service discovery, failover coordination, edge routing | `NOT_IMPLEMENTED` — `BLOCKED_BY_INFRASTRUCTURE` | Needs real regions and a failure-injection lab. `decideRoute` deliberately refuses when the home region is unavailable; it does not fail over. |
| Deployment configuration and provisioning | `NOT_IMPLEMENTED` | Forbidden in this task; nothing under `k8s/`, `infra/`, `haproxy/` or the compose files was changed. |
| DR/PITR drill, soak ceilings, device/cellular/accessibility labs | `BLOCKED_BY_INFRASTRUCTURE` | External. |

## 4. Acceptance still required
Every infrastructure-dependent criterion is **unverified**: see `P9-FAILURE-MODES.md` (each scenario lists its required evidence) and `DEFERRED-VALIDATION.md` §3–§5.

**P9 is not declared complete. No claim is made that failover, replication or distributed locking works.**

## 5. Round 2 (2026-11-11, integration pass)
| Integration point | Changed existing file | New file | Flag (default) | Behaviour when off | Status |
|---|---|---|---|---|---|
| Inbound trace context | `server/middleware/requestId.ts`, `server/lib/requestContext.ts` | — | `BRIDGE_TRACE_CONTEXT=1` (off) | No `traceparent` read or written; log lines unchanged | `IMPLEMENTED_UNVERIFIED`; test `server/tests/request-trace-context.test.ts` |
| Regional configuration checked at startup | `server/lib/env.ts` | — | active only if `BRIDGE_REGION`, `BRIDGE_REGIONS` or `BRIDGE_RESIDENCY_ZONES` is set | Nothing printed; single region | `IMPLEMENTED_UNVERIFIED`; test `server/tests/env-region-config.test.ts`. **Round 3: an invalid set only prints a warning; it can never stop a start.** |
| Circuit breaker on an outbound dependency | `server/lib/gifProvider.ts` (one call) | `server/lib/outboundBreaker.ts` | `BRIDGE_OUTBOUND_BREAKER=1` (off) | `guardedFetch` is exactly `fetchT` | `IMPLEMENTED_UNVERIFIED`; test `server/tests/outbound-breaker.test.ts` |
| Backoff shared by the queue contract | — | `server/lib/queueDelivery.ts` imports `resilience.ts` | — | — | unchanged from round 1 |

Why the GIF provider: it is a non-critical, read-only upstream. A thrown fetch error there already ends as a generic HTTP 500 (the route does not catch); an open circuit produces the same response sooner. (Round 2 said callers return "no results"; that was wrong and is corrected in `INTEGRATION-AUDIT.md` §4.) Security-sensitive callers of `fetchT` (CAPTCHA, SSO, federation signatures, content scanning) were left alone: failing fast there is a policy decision.

**Still standalone in P9:** `fencedLease.ts` (never run against Redis; replacing job leases would change ownership semantics the D2 evidence depends on), `queueDelivery.ts` (the three durable queues keep their own tested logic), and from `regionConfig.ts` everything except validation (`regionKey`, `mayReplicateUserData`, `decideRoute`): nothing consumes a region yet.

**Not done and not claimed:** outbound propagation of `traceparent`, any regional routing, any failover. The flags have never been switched on in a running server.

## 6. Round 3 (2026-11-11, hardening)
| Change | Files | Status |
|---|---|---|
| Regional check is advisory only (cannot block a start); typing fixed | `server/lib/env.ts` | `IMPLEMENTED_UNVERIFIED` |
| Outbound trace privacy boundary: no trace header to external destinations, a fresh child span for internal ones | `outboundTraceHeaders` in `server/lib/traceContext.ts` | `IMPLEMENTED_UNVERIFIED`, unused (nothing propagates outbound) |
| Budgeted, abortable retry; never retries into an open circuit; rethrows the operation's last error unchanged | `retryWithBudget` in `server/lib/resilience.ts` | `IMPLEMENTED_UNVERIFIED`, unused |

### Migration compatibility plans (design only; nothing applied)
| Adoption | Why it is not a drop-in | Plan a CI run could later verify |
|---|---|---|
| `regionKey` namespaces for existing Redis keys | During a rolling deploy old nodes write `key`, new nodes `r:{region}:key`; presence, rate limits and the SFU registry would split. | (1) dual-read: new code reads both names, writes the old; (2) after all nodes run it, dual-write; (3) switch reads to the new name; (4) stop writing the old; (5) let old keys expire. Verify each step in `multinode-evidence.yml` with mixed versions. |
| Fenced leases for existing job leases | Jobs hold leases in PostgreSQL rows today; a Redis lease plus token changes who may write. | Keep the PostgreSQL claim as the authority; add a monotonically increasing token column compared inside the same transaction as the job's write; introduce `LeaseStore` only as an early-exit optimisation. Verify with the `jobs` and `nodedeath` multinode scenarios and the D2 live suite. |
| Breaker around further dependencies | Failing fast is a policy choice for CAPTCHA, SSO, federation signatures and content scanning (fail open or closed?). | Decide per dependency; add one `guardedFetch` name at a time behind the same flag; inject faults in a dedicated job. |
| Outbound `traceparent` | A trace id is a correlatable identifier (B3). | Classify every `fetchT` caller as internal or external; only internal callers use `outboundTraceHeaders`; a source-text test asserts no external caller sets the header. |

**Not activated and not claimed:** multi-region routing, replication, failover, distributed locking.
