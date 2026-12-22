# Leaving rotation before shutdown (X-P9-E)

Status: implemented and focused-verified. It is off by default (no delay), but the readiness flip itself is always on.
Owner: workstream B. Last updated 3 December 2026.

## Problem

On SIGTERM, `lib/gracefulShutdown.ts` closed Socket.IO and the HTTP server at once. `/api/health/ready` kept answering 200 until the port closed. A load balancer or Kubernetes endpoint list that had not yet dropped the pod kept sending new HTTP requests and WebSocket handshakes to a closed port. During a rolling deploy those requests failed instead of going to another node.

## Behaviour now

1. **At the signal**, the node is marked draining (`lib/nodeDraining.ts`, one-way for the life of the process). Background jobs stop as before.
2. **Readiness:** `/api/health/ready` answers 503 from that moment, with the usual generic body. The log line `health.readiness_failed` names `dependency: "shutdown"`, written once per state change like the other readiness causes. Liveness (`/api/health/live`) stays 200, so the orchestrator does not restart a node that is shutting down on purpose.
3. **Readiness drain:** with `BRIDGE_SHUTDOWN_READINESS_DRAIN_MS` above 0, the node keeps serving that long before closing. The log line is `shutdown.readiness_drain`.
4. **Then the existing sequence runs:** Socket.IO and HTTP close, peers whose connection vanished are force-closed after the grace period, leave-cleanup drains, Redis closes, and the process exits 0.
5. **Forced exit:** the timeout (10 s in `runtime.ts`) starts after the drain, so the drain never eats into the close budget.

| Setting | Default | Range | Invalid value |
|---|---|---|---|
| `BRIDGE_SHUTDOWN_READINESS_DRAIN_MS` | `0` (close at once, the previous behaviour) | 0–60000 | startup fails (`envSafeInt`), the same as other numeric settings |

## Operator guidance

- **Kubernetes:** set the drain to at least the time your endpoints take to drop a terminating pod. 5000–10000 ms is typical. Keep `terminationGracePeriodSeconds` above drain + 10 s close budget + margin; the default 30 s fits a drain of up to about 15 s.
- **Other load balancers** that rely on readiness polling: use at least probe period × failure threshold. The repository's `k8s/bridge.yaml` probes every 10 s with a failure threshold of 3, so that is 30 s, which needs a longer `terminationGracePeriodSeconds`.
- **Shipped manifests** (assigned to workstream B on 3 December 2026; edited only, nothing applied to any cluster):
  - `k8s/bridge.yaml` sets `BRIDGE_SHUTDOWN_READINESS_DRAIN_MS: "10000"` and `terminationGracePeriodSeconds: 30`.
  - The Helm chart defaults `shutdown.readinessDrainMs: 10000` and `terminationGracePeriodSeconds: 30` in `values.yaml`. The deployment template renders both and calls `fail` at render time when grace × 1000 ≤ drain + 10000.
  - `server/tests/k8s-shutdown-drain-contract.test.ts` checks this statically. No helm binary exists on this host, so the template was not rendered.

## Not covered

New WebSocket handshakes during the drain are still accepted (the socket layer belongs to workstream A). They close in the following step like every other socket, and the client reconnects to another node. Closing them earlier would be an A change.

## Evidence

All logs are in `.evren-handoff/codex-20261122/continuation/evren-takeover/`.

- **RED:** `claude-b-shutdown-readiness-drain-RED-20261203.log`. Structural only: the module was missing, so the behavioural assertions first ran against the implementation.
- **GREEN:** `claude-b-shutdown-readiness-drain-GREEN-20261203.log`. Coverage is scoped to nodeDraining.ts, gracefulShutdown.ts and health.ts with a global 90% threshold: 106/106, 90.9% branches, exit 0. The earlier unscoped run exited 1 on the repository-wide threshold. It is kept as `…-threshold-exit1-20261203.log`, with a `.note.md` beside it.
- **Manifests:** `claude-b-k8s-shutdown-drain-RED-20261203.log` (4 failed) and `claude-b-k8s-shutdown-drain-GREEN-20261203.log` (4/4, plus the product-surface contract 127/127, both exit 0).
- **Static:** `claude-b-shutdown-readiness-drain-static-20261203.log`. Server `typecheck:strict` and `typecheck:test-strict` exit 0. Including the manifest test: `claude-b-surface-k8s-static-20261203.log`.
- **Test file:** `server/tests/shutdown-readiness-drain.test.ts`.
