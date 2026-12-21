# P7–P10 offline implementation register (2026-11-11)

**Worktree:** `/var/tmp/wtP7P10` · **Branch:** `wip/p7-p10-offline-20261111` (local only) · **Base HEAD:** `1c24c53af2add4d0942ad235f9ac8b045b9f9cba`
**Nothing is committed, pushed, merged, deployed or released.** No test was executed for any row below.

## Status vocabulary
| Status | Meaning |
|---|---|
| `IMPLEMENTED_UNVERIFIED` | Source exists and passed the static checks listed in `DEFERRED-VALIDATION.md` §1. No test has run. |
| `TEST_PREPARED_NOT_RUN` | A test file exists and typechecks. It has never been executed; it may fail. |
| `NOT_IMPLEMENTED` | No source was written, with the reason. |
| `BLOCKED` | Cannot proceed without an owner decision, a test run, infrastructure or GitHub. |
| `ACCEPTED_VERIFIED` | Only for evidence already recorded in `docs/P7_CLOSURE_REGISTER.md`, tied to its original HEAD and host. Never transferred to new code. |

**Wiring rule.** Round 1 added standalone modules. Round 2 connected some behind flags. Round 3 audited those connections (`INTEGRATION-AUDIT.md`) and tightened them: **no change is live on the default production path any more.** The webhook sender is back to its original code, the regional check can only warn, and the three remaining integrations are off unless an operator sets the named variable. No flag has ever been switched on in a running server.

## Carried over (not new work)
| Item | File | State |
|---|---|---|
| Node 25 `localStorage` fix for the client test setup | `client/vitest.setup.ts` (blob `2921300204f542cd4a8345eab155aa14b6ae033c`) | Preserved unchanged as the only modification of a tracked file. Previously reported from the owner's Mac on Node 25.8.1: full client suite 346/346 files, 5,856/5,856 tests. That result belongs to that tree (HEAD `1c24c53a` + this one file) and is **not** evidence for the files added below. |

## Round 1 — new source and tests
| # | Phase · feature | Source | Test (`TEST_PREPARED_NOT_RUN`) | Original state | Status |
|---|---|---|---|---|---|
| 1 | P7 · MEDIA-11 receive-stall decision contract (root-cause doc, fix option 3) | `server/socket/handlers/mediasoup/receiveStall.ts` | `server/tests/sfu-receive-stall.test.ts` | Option 3 existed as prose only; no detector | `IMPLEMENTED_UNVERIFIED`, not wired. **MEDIA-11 stays OPEN.** |
| 2 | P8 · platform capability contract | `client/staging/bridge-core/platform/capabilities.ts` | `client/tests/platform-capabilities.test.ts` | Platform checks scattered (`window.Capacitor` in 6 files, per the P8 plan) | `IMPLEMENTED_UNVERIFIED`, not wired |
| 3 | P8 · cancellation-safe native bridge call | `client/staging/bridge-core/platform/native-operation.ts` | `client/tests/platform-native-operation.test.ts` | No shared contract for native call lifetime, late results or error codes | `IMPLEMENTED_UNVERIFIED`, not wired |
| 4 | P8 · native migration feature flags and rollback paths | `client/staging/bridge-core/platform/feature-flags.ts` | `client/tests/platform-feature-flags.test.ts` | No feature-flag system in the repository | `IMPLEMENTED_UNVERIFIED`; all flags off; nothing reads them |
| 5 | P9 · backoff, retry budget, circuit breaker | `server/lib/resilience.ts` | `server/tests/resilience.test.ts` | No circuit breaker; retry delays hard-coded per queue | `IMPLEMENTED_UNVERIFIED`; used behind a flag since round 2 (I4) |
| 6 | P9 · W3C trace context | `server/lib/traceContext.ts` | `server/tests/trace-context.test.ts` | `X-Request-Id` correlation only (one process) | `IMPLEMENTED_UNVERIFIED`; used behind a flag since round 2 (I2) |
| 7 | P9 · region identity, residency zones, region-scoped keys, route policy | `server/lib/regionConfig.ts` | `server/tests/region-config.test.ts` | No region concept | `IMPLEMENTED_UNVERIFIED`; validated at startup since round 2 (I3), otherwise unused; absent variables = single region |
| 8 | P9 · leases with fencing tokens (memory and Redis-script stores) | `server/lib/fencedLease.ts` | `server/tests/fenced-lease.test.ts` | Per-job leases without fencing tokens | `IMPLEMENTED_UNVERIFIED`, not wired; Redis scripts never run against Redis |
| 9 | P9 · queue delivery contract (dedup window, retry/dead-letter decision) | `server/lib/queueDelivery.ts` | `server/tests/queue-delivery.test.ts` | Each durable queue has its own logic | `IMPLEMENTED_UNVERIFIED`, not wired |
| 10 | P10 · moderation provider abstraction and policy boundary | `server/lib/moderationProvider.ts` | `server/tests/moderation-provider.test.ts` | `aiProvider.ts` fallback chain; no moderation-specific boundary | `IMPLEMENTED_UNVERIFIED`, not wired; only provider is the rules adapter (#15) |
| 11 | P10 · moderation appeal state machine and audit events | `server/lib/moderationAppeal.ts` | `server/tests/moderation-appeal.test.ts` | No appeal concept (0 matches for "appeal") | `IMPLEMENTED_UNVERIFIED`; no storage, route or UI |
| 12 | P10 · explainable discovery ranking | `server/lib/discoveryRanking.ts` | `server/tests/discovery-ranking.test.ts` | Discovery sorts by members/newest/name/online | `IMPLEMENTED_UNVERIFIED`; used behind a flag since round 2 (I5) |
| 13 | P10 · outgoing-webhook verification (receiver side) and replay cache | `server/lib/webhookSignature.ts` | `server/tests/webhook-signature.test.ts` | Sender signs; no reference verifier | `IMPLEMENTED_UNVERIFIED`; standalone (the sender keeps its own signer) |

Per-task detail (dependencies, security and compatibility notes, blockers) is in the phase status files. Deferred tests and exact commands are in `DEFERRED-VALIDATION.md`.

## Round 2 — integration points added to existing files
| # | Existing file changed | What changed | Flag (default) | When off | Test (`TEST_PREPARED_NOT_RUN`) |
|---|---|---|---|---|---|
| I1 | `server/routes/outgoingWebhooks.ts` | **Reverted in round 3: the file is identical to the base.** (Round 2 had routed signing through `signWebhookBody`.) | — | — | `server/tests/outgoing-webhook-signature-contract.test.ts` now pins parity between the sender's own HMAC and the shared signer |
| I2 | `server/middleware/requestId.ts`, `server/lib/requestContext.ts` | Adopts/creates a W3C trace, sets `traceparent` on the response, adds `traceId`/`spanId` to log lines | `BRIDGE_TRACE_CONTEXT=1` (off) | no header read or written; log fields unchanged | `server/tests/request-trace-context.test.ts` |
| I3 | `server/lib/env.ts` | Startup rule checking the regional variables. **Round 3: advisory only — it can add a boot warning and can never stop a start.** | active only when a regional variable is set | nothing printed | `server/tests/env-region-config.test.ts` |
| I4 | `server/lib/gifProvider.ts` | The one upstream call goes through `guardedFetch('gif-tenor', …)` | `BRIDGE_OUTBOUND_BREAKER=1` (off) | exactly `fetchT` | `server/tests/outbound-breaker.test.ts` |
| I5 | `server/routes/discover.ts` | `sort=relevance` ordered by `rankDiscoveryCandidates` | `BRIDGE_DISCOVERY_RELEVANCE=1` (off) | unknown sort value, as before | `server/tests/discover-relevance-sort.test.ts` |

## Round 2 — new source
| # | Phase · feature | Source | Test (`TEST_PREPARED_NOT_RUN`) | Used by | Status |
|---|---|---|---|---|---|
| 14 | P9 · outbound circuit-breaker guard | `server/lib/outboundBreaker.ts` | `server/tests/outbound-breaker.test.ts` | `gifProvider.ts` (I4) | `IMPLEMENTED_UNVERIFIED`, flag off |
| 15 | P10 · rules engine as a moderation provider | `server/lib/moderationRulesProvider.ts` | `server/tests/moderation-rules-provider.test.ts` | nothing | `IMPLEMENTED_UNVERIFIED`, standalone |
| 16 | P8 · SQLite record backend for the local-first store | `client/staging/bridge-core/offline/sqlite-record-backend.ts` | `client/tests/local-first-sqlite-record-backend.test.ts` | nothing | `IMPLEMENTED_UNVERIFIED`, standalone; SQL never run on SQLite |
| 17 | P8 · capability adapter for browser/Electron/Capacitor | `client/staging/bridge-core/platform/browser-adapter.ts` | `client/tests/platform-browser-adapter.test.ts` | nothing | `IMPLEMENTED_UNVERIFIED`, standalone |
| 18 | P8 · desktop shell port (Electron implementation) | `client/staging/bridge-core/platform/desktop-shell.ts` | `client/tests/platform-desktop-shell.test.ts` | nothing | `IMPLEMENTED_UNVERIFIED`, standalone |

## Where each round-1 module stands after round 2
| Module | Connected? | Through |
|---|---|---|
| `server/lib/webhookSignature.ts` | No (round 3 reverted I1); signer and verifier are used only by tests | — |
| `server/lib/traceContext.ts` | Yes, flag off | I2 |
| `server/lib/regionConfig.ts` | Advisory check only, when variables are set; `regionKey`, `mayReplicateUserData`, `decideRoute` standalone | I3 |
| `server/lib/resilience.ts` | Yes, flag off (breaker); also imported by `queueDelivery.ts` | I4 |
| `server/lib/discoveryRanking.ts` | Yes, flag off | I5 |
| `server/lib/moderationProvider.ts` | No — has a real provider (#15) but no caller | — |
| `server/lib/moderationAppeal.ts` | No — needs storage and policy (N5) | — |
| `server/lib/fencedLease.ts` | No — unverified against Redis; would change job ownership | — |
| `server/lib/queueDelivery.ts` | No — existing queues keep their tested logic | — |
| `server/socket/handlers/mediasoup/receiveStall.ts` | **No, deliberately** — MEDIA-11 has no regression evidence | — |
| `client/staging/bridge-core/platform/capabilities.ts` | Only by #17 and `feature-flags.ts`; no client caller | — |
| `client/staging/bridge-core/platform/native-operation.ts` | No | — |
| `client/staging/bridge-core/platform/feature-flags.ts` | No — no configuration source exists | — |

## Round 3 — hardening and additions
| # | Change | Files | Status |
|---|---|---|---|
| H1 | Webhook sender restored to the base implementation | `server/routes/outgoingWebhooks.ts` (no diff against HEAD) | done; parity test prepared |
| H2 | Regional check made advisory; return type fixed | `server/lib/env.ts`, `server/tests/env-region-config.test.ts` | `IMPLEMENTED_UNVERIFIED` |
| H3 | Unwired client modules moved out of the production source tree (they would have failed `production-reachability-guard.test.ts`) | `client/js/core/platform/*` and the SQLite backend → `client/staging/bridge-core/`; `client/staging/bridge-core/README.md`; `client/tsconfig.staging.json` | done; scanner reports 0 unwired (static run) |
| 19 | P9 · outbound trace privacy boundary | `outboundTraceHeaders` in `server/lib/traceContext.ts`; tests appended to `server/tests/trace-context.test.ts` | `IMPLEMENTED_UNVERIFIED`, unused |
| 20 | P9 · budgeted, abortable retry | `retryWithBudget` in `server/lib/resilience.ts`; tests appended to `server/tests/resilience.test.ts` | `IMPLEMENTED_UNVERIFIED`, unused |
| 21 | P8 · flag lifecycle (off immediately, on only at next start) | `reconcileFlagUpdate` in `client/staging/bridge-core/platform/feature-flags.ts`; tests appended to `client/tests/platform-feature-flags.test.ts` | `IMPLEMENTED_UNVERIFIED`, unused |
| 22 | P10 · human-review queue state machine | `server/lib/moderationReview.ts`, `server/tests/moderation-review.test.ts` | `IMPLEMENTED_UNVERIFIED`, standalone |

## Round 3 completion (after import into `/var/tmp/wtCodexImport`)
The round-1–3 snapshot was exported, verified and imported into a new isolated worktree (tree `b4def46a4afc854cf73690e6ac14e1a139418b4d`, 63 paths). Completed there, documentation only:
| Item | Files |
|---|---|
| Three stale register entries corrected (prepared-test count; pre-move lint paths; P8 path history) | `GITHUB-RECOVERY-HANDOFF.md`, `DEFERRED-VALIDATION.md`, `P8-STATUS.md` |
| Public API authorisation review | `PUBLIC-API-AUTHORIZATION-REVIEW.md`; decision N17 |
| Final integration review of the executable diff in the 5 changed server files | result recorded in `INTEGRATION-AUDIT.md` §8 |
No source file changed after the import. No further module was added: the remaining work in every phase needs test execution, infrastructure or an owner decision.

## Round 4 (2026-11-11, cloud worktree `/var/tmp/wtCodexImport`)
Scope was deliberately small. Each phase was re-examined for work that is safe, independent of the open decisions and not another unused module; **none was found beyond the items below.** Adding more standalone code would not move any phase and would add review and coverage burden.
| Item | Files | Why |
|---|---|---|
| Regional env test made independent of ambient environment | `server/tests/env-region-config.test.ts` | The server suite runs in one process and `tests/setup.js` may load `.env.test`; the production cases reset only 9 variables and could have exited for unrelated reasons. They now reset the same 43 variables as `env-validation.test.ts` (list compared programmatically). |
| Breaker test restores `TENOR_API_KEY` | `server/tests/outbound-breaker.test.ts` | It deleted the variable unconditionally, which could affect later test files in the same process. |
| Decision brief | `OWNER-DECISION-BRIEF.md` | Orders all open decisions by what they unlock; settles none. |
Checked and left unchanged: `scripts/check-svelte-boundary.sh` (the "skips missing files" defect noted in the P8 plan is already fixed on this base).
No production source file changed in round 4. Prepared tests: still 23 files, all `TEST_PREPARED_NOT_RUN`.

### What would unlock further source work
| Phase | Next real step | Needs |
|---|---|---|
| P7 | none in source | owner decisions (brief §A), exact-head CI, MEDIA-11 worker |
| P8 | wire one staged module into its consumer; React Native spike | client suite execution; N14; a native project and its dependencies |
| P9 | adopt `regionKey` or fenced leases; breaker on a second dependency | multinode run; N7; fault-injection job |
| P10 | storage and routes for review/appeal; moderation routes on the decision contract; webhook v2; bot limiter | N4, N5, N6, N12, N17; route suites |

## Documentation added
`docs/p7-p10-offline/`: this register, `P7-STATUS.md`, `P8-STATUS.md`, `P9-STATUS.md`, `P9-FAILURE-MODES.md`, `P10-STATUS.md`, `ARCHITECTURE-DECISIONS-PENDING.md`, `DEFERRED-VALIDATION.md`, `INTEGRATION-RISKS.md`, `GITHUB-RECOVERY-HANDOFF.md`, (round 2) `DESKTOP-SHELL-DECISION.md`, and (round 3) `INTEGRATION-AUDIT.md`, `CI-VALIDATION-MATRIX.md`, `PUBLIC-API-AUTHORIZATION-REVIEW.md`, (round 4) `OWNER-DECISION-BRIEF.md`, and (decision review) `OWNER-DECISION-REPORT.md`.

## Coverage of the request, stated separately
- **Implementation coverage:** 19 source modules and 4 active integration points in 5 existing server files (I2–I5; I1 was reverted). None changes default behaviour: three are flag-gated and off, one is an advisory boot check. 5 server modules are reachable from production code (`traceContext`, `regionConfig`, `resilience`, `outboundBreaker`, `discoveryRanking`); the rest are standalone, and all 6 client modules are staged outside the product.
- **Verification coverage:** zero tests executed in any round. Static checks only. No flag has been enabled in a running server.
