# GitHub Actions verification matrix (prepared 2026-11-11; nothing triggered)

Built by reading `.github/workflows/*.yml` in this worktree. No workflow was run, edited or added, and no gate was changed. Every test below is `TEST_PREPARED_NOT_RUN`.

## 1. What the existing workflows already execute
| Workflow · job | Runs | Services |
|---|---|---|
| `quality-gate.yml` · `audit` | dependency audit | — |
| `quality-gate.yml` · `typecheck-build` | typecheck (server, client, electron, bot-sdk, plugins), lint, build, `check:coverage-debt` | — |
| `quality-gate.yml` · `tests` | `cd server && npx jest --coverage --runInBand` (global 90 %), `npm run test:svelte:coverage` (vitest thresholds 94/90/93/95 **and** all-source + production-reachable ≥ 90 %), release-integrity node tests, migrations up/status, SQL verification, PostgreSQL integration suites | PostgreSQL 18, Redis 7, RustFS (S3) |
| `quality-gate.yml` · `node-minimum-compat`, `electron-windows` | Node 22.19 compatibility; Electron startup on Windows | — |
| `quality-gate.yml` · `e2e-security`, `e2e-smoke`, `e2e-full` | Playwright suites (full + media nightly) | app stack |
| `quality-gate.yml` · `docker` | image build smoke | — |
| `multinode-evidence.yml` | 3-node cluster scenarios (auth, realtime, stale, nodedeath, redis, postgres, jobs, sfu, uploads) | PostgreSQL, Redis |
| `federation-evidence.yml` | two installations, hostile remote, self-hosted AI provider | PostgreSQL + pgvector, Redis |
| `media-evidence.yml` | media matrix | SFU stack |
| `mobile-ios.yml`, `mobile-android.yml` | generated native projects, simulator/emulator journeys | PostgreSQL |
| `desktop-native-gates.yml`, `electron-windows-unsigned.yml`, `electron-release.yml` | desktop gates and packaging | — |
| `selfhost-evidence.yml`, `stepup-lab.yml`, `abuse-lab.yml`, `deepmerge-security.yml` | their labs | varies |

The new test files need **no workflow change** to run: server tests are picked up by jest's test match, client tests by vitest's `tests/**/*.test.ts` (confirmed with `scripts/verify-test-ownership.js`).

## 2. Per-feature matrix
"Default-off" = the suite must pass with no new variable set. "Enabled" = the scenario that exercises the flag (inside the test file by setting the variable; a live-server run is listed separately in §4).

| Feature | Unit test file | Default-off scenario | Enabled scenario | Negative / security controls | Job |
|---|---|---|---|---|---|
| Webhook signer parity (sender unchanged) | `server/tests/outgoing-webhook-signature-contract.test.ts`, `webhook-signature.test.ts` | route still has its own HMAC | n/a | wrong secret, altered body, re-serialised body, stale/future timestamp, replay with a changed delivery id | `tests` |
| Trace context | `trace-context.test.ts`, `request-trace-context.test.ts` | no `traceparent`, log fields unchanged | adopt / create / expose | CRLF, uppercase hex, all-zero ids, forced sampling, external destination gets no header | `tests` |
| Regional configuration | `region-config.test.ts`, `env-region-config.test.ts` | production starts with no variable | valid set starts; invalid set **still starts** and warns | unknown region, cross-zone, 12 malformed sets | `tests` |
| Resilience | `resilience.test.ts`, `outbound-breaker.test.ts` | `guardedFetch` ≡ `fetchT`, 20 failures never open | opens at 5, half-open, per-dependency | SSRF refusal and 4xx not counted, no retry into an open circuit, budget exhaustion, abort | `tests` |
| Discovery ranking | `discovery-ranking.test.ts`, `discover-relevance-sort.test.ts` | `sort=relevance` ≡ unknown sort | ordered by match quality | private server with exact name, inflated size, tiny-server activity | `tests` |
| Leases and queues | `fenced-lease.test.ts`, `queue-delivery.test.ts` | n/a (unused) | n/a | stale token, unexpected Redis replies, corrupt attempt state | `tests` |
| Moderation | `moderation-provider.test.ts`, `moderation-rules-provider.test.ts`, `moderation-review.test.ts`, `moderation-appeal.test.ts` | n/a (unused) | n/a | encrypted and private content, provider failure, rules inventing confidence, irreversible outcomes, author or original actor as reviewer | `tests` |
| MEDIA-11 decision | `sfu-receive-stall.test.ts` | n/a (not wired) | n/a | audio-only, paused, out-of-order samples, recovery bound | `tests` (does not close MEDIA-11) |
| Staged client modules | `client/tests/platform-*.test.ts`, `local-first-sqlite-record-backend.test.ts` | n/a (not in the bundle) | n/a | throwing probes, late native replies, hostile prefix, corrupt rows, malformed flag input | `tests` (client) |

## 3. Repository-wide gates that must stay green (none weakened)
| Gate | Where | Sensitivity to this work |
|---|---|---|
| Server coverage ≥ 90 % (statements, branches, functions, lines) + per-file floors + `check:coverage-debt` | `tests` | 13 new `server/lib` files and 1 in `socket/handlers/mediasoup` count toward the global figure. Known unreachable branches: the all-zero retry in `traceContext.randomHex`; exhaustive `default` cases; `defaultSleep` timer path in `retryWithBudget` when a `sleep` is injected. |
| Client vitest thresholds 94/90/93/95 and all-source / production-reachable ≥ 90 % | `tests` | Staged files are outside `coverage.include`, so they do not affect either figure. |
| **Production reachability guard** (`unwired` must be `[]`) | client suite | Would have failed with the files under `client/js/`; they are now staged. The scanner reports 0 unwired (static run). |
| Strict typecheck of server tests (`typecheck:test-strict`) | `npm test` in `server` | 17 new server test files; 0 errors in the static run. |
| Test ownership | `scripts/verify-test-ownership.js` | exit 0. |
| `any` budget 0 | `check:any` | 0. |
| Svelte service-layer boundary, no-legacy tree | scripts | pass. |
| OpenAPI validation | `validate:openapi` | The `sort` enum in the OpenAPI comment was not changed; `relevance` is undocumented while it is behind a flag. **Not run.** |
| i18n, brand, native-version checks | scripts | No user-facing string was added. **Not run.** |
| Release integrity and product-surface contracts | `test:release-integrity` | Source-text assertions on edited files were read; **not run.** |

## 4. Scenarios the existing workflows do NOT cover (need new jobs or manual runs)
| Scenario | Needs | Why it is not covered |
|---|---|---|
| Server running with `BRIDGE_TRACE_CONTEXT=1` behind the reverse proxy | app stack + proxy | no job sets the flag |
| Server running with `BRIDGE_OUTBOUND_BREAKER=1` against a failing upstream | app stack + fault injection | no job sets the flag |
| `BRIDGE_DISCOVERY_RELEVANCE=1` on a seeded PostgreSQL | PostgreSQL | route test uses the mock database |
| `RedisLeaseStore` scripts on real Redis; fencing across a Redis failover with a PostgreSQL-side token | Redis 7 (+ replica), PostgreSQL 18 | scripts are only exercised against an evaluator double |
| SQLite backend on a real engine | SQLite | test uses a driver double |
| Typecheck of `client/staging` | `npx tsc -p client/tsconfig.staging.json --noEmit` | not in the `typecheck` chain |
| Lint of `client/staging` | an ESLint target that includes it | `lint:client` targets `js` |
| Capability probes and desktop port on real platforms | browsers, Electron build, iOS/Android builds | no test drives them |
| S3 (RustFS): none of this work touches storage | — | listed for completeness: the existing S3 suites are controls only |

Adding the flag-enabled jobs is a workflow change and therefore an owner decision (N11). Suggested shape, **not applied**: a matrix dimension on the `tests` or `e2e-smoke` job that sets one flag at a time, so a failure identifies the flag.

## 5. Order of execution after reinstatement
1. `typecheck-build` and the 23 prepared test files in isolation (fast failure, clear attribution).
2. Full `tests` job (coverage and reachability gates).
3. `e2e-smoke`, `e2e-security`, then the evidence workflows as controls.
4. Flag-enabled scenarios (§4), one flag at a time.
5. Only then consider enabling any flag outside a test environment.

No result exists for any step.
