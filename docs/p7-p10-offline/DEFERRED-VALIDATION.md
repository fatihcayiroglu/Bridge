# Deferred validation (2026-11-11)

**No test was executed in this pass.** Every test file below is `TEST_PREPARED_NOT_RUN`: it typechecks, it has never run, and it may fail. Nothing here is a PASS.

## 1. Static checks that WERE executed (not tests)
Host: remote Linux VM, Node v22.22.0. Tree: base `1c24c53af2add4d0942ad235f9ac8b045b9f9cba` plus the uncommitted files of this pass. Dependencies were reached through symlinks to another worktree's `node_modules` (removed afterwards), so these must be repeated on a real install.

| Check | Command | Result here |
|---|---|---|
| Server typecheck | `npx tsc --noEmit -p server/tsconfig.json` | 1 error, `routes/health.ts(357)` TS2883 naming a type through the symlinked dependency path. It is in an untouched file and is attributed to the symlink, **not confirmed** on a real install. 0 errors in the new files. |
| Server tests, strict typecheck | `npx tsc --noEmit -p server/tsconfig.test-strict.json` | Same single TS2883; the 10 new test files are included and report 0 errors. |
| Client typecheck | `npx tsc -p client/tsconfig.json --noEmit`, `-p client/tsconfig.strict.json`, `-p client/tsconfig.bridge5.json` | 0 errors each. |
| New client tests, strict typecheck | temporary tsconfig extending `client/tsconfig.strict.json` over `client/tests/platform-*.test.ts` | 0 errors. (Client tests are not part of a repository tsconfig.) |
| ESLint, new server sources | `cd server && npx eslint <10 new source files>` | 0 errors (the repository config ignores `tests/`). |
| ESLint, new client sources | `cd client && npx eslint js/core/platform` | 0 errors. *(Path as it was in round 1. The files moved to `client/staging/bridge-core/platform/` in round 3; see §8.2.)* |
| Test ownership | `node scripts/verify-test-ownership.js` | exit 0; 1,296 files claimed, 0 unowned. The 10 server tests → `server (jest)`, the 3 client tests → `client (vitest)`. |
| `any` budget | `node scripts/check-any-count.js` | 0 / 0. |
| Whitespace | `git diff --check` | clean (see the final report). |

## 2. Prepared tests — run these first
| Feature | Test file | Command | Negative controls inside the file | Expected failure behaviour of the feature | Acceptance |
|---|---|---|---|---|---|
| Resilience | `server/tests/resilience.test.ts` | `cd server && npx jest --runInBand tests/resilience.test.ts` | invalid options; late failure after open; excluded errors; clock moving backwards | open circuit throws `CircuitOpenError`; never a fabricated value | file green; then branch coverage of `lib/resilience.ts` ≥ 90 % |
| Trace context | `server/tests/trace-context.test.ts` | `… tests/trace-context.test.ts` | 15 malformed headers incl. CRLF injection and uppercase hex | malformed header → new trace, request not failed | as above |
| Region config | `server/tests/region-config.test.ts` | `… tests/region-config.test.ts` | 12 invalid configurations; unknown region; cross-zone | invalid config throws `RegionConfigError`; unknown region refused | as above |
| Fenced lease | `server/tests/fenced-lease.test.ts` | `… tests/fenced-lease.test.ts` | stale owner/token; six unexpected Redis replies; evaluator error | unparseable reply throws; stale token rejected | as above **plus §3 real-Redis run** |
| Queue delivery | `server/tests/queue-delivery.test.ts` | `… tests/queue-delivery.test.ts` | corrupt attempt state; poison/permanent; free-text error code | corrupt state dead-letters; no payload in record | as above |
| Moderation provider | `server/tests/moderation-provider.test.ts` | `… tests/moderation-provider.test.ts` | hanging/failing/throwing providers; six malformed verdicts; rules provider inventing confidence; private and encrypted input | `status: 'unavailable'`; external provider not called | as above; real timers (20 ms) — watch for flakiness on a loaded runner |
| Moderation appeal | `server/tests/moderation-appeal.test.ts` | `… tests/moderation-appeal.test.ts` | original actor or appellant as reviewer; closed appeal; bad reason codes | refusal code, appeal unchanged | as above |
| Discovery ranking | `server/tests/discovery-ranking.test.ts` | `… tests/discovery-ranking.test.ts` | unlisted, held, empty; inflated size; tiny-server activity | excluded with a reason | as above (not a quality measure) |
| Webhook verification | `server/tests/webhook-signature.test.ts` | `… tests/webhook-signature.test.ts` | wrong secret, altered body, re-serialised body, stale/future timestamp, replay with changed delivery id | rejection reason; nothing recorded on failure | as above **plus interop with the real sender (§3)** |
| MEDIA-11 stall decision | `server/tests/sfu-receive-stall.test.ts` | `… tests/sfu-receive-stall.test.ts` | audio-only, paused, score 0; out-of-order sample; recovery bound | `give-up` at the bound; no recovery loop | file green. **Does not close MEDIA-11** (§4) |
| Platform capabilities | `client/tests/platform-capabilities.test.ts` | `cd client && npx vitest run --config vitest.config.mts tests/platform-capabilities.test.ts` | throwing, hanging, non-boolean probes | `unknown`, and `requireCapability` throws | file green; client thresholds 94/90/93/95 still met |
| Native operation | `client/tests/platform-native-operation.test.ts` | `… tests/platform-native-operation.test.ts` | pre-cancelled; late reply; late rejection; throwing cleanup; sync throw | typed error; late reply released, never returned | as above; uses real timers (10 ms timeout) |
| Feature flags | `client/tests/platform-feature-flags.test.ts` | `… tests/platform-feature-flags.test.ts` | malformed remote values, prototype injection, malformed kill switch | flag stays off | as above |

Then the full suites, because global coverage thresholds apply to the new files:
```
cd server && npm run typecheck && npm test            # typecheck:test-strict + jest --runInBand
cd server && npm run test:coverage                    # global 90/90/90/90
cd client && npx vitest run --config vitest.config.mts --coverage   # thresholds 94/90/93/95
npm run lint && npm run lint:client && npm run typecheck
node scripts/verify-test-ownership.js && npm run check:any
```
Known coverage gaps to expect in the new files (unreachable or timing-only branches): the all-zero retry in `traceContext.randomHex`; the `default` branches of exhaustive switches.

## 3. Needs real infrastructure (not attempted)
| What | Needs | Command / method | Negative control |
|---|---|---|---|
| `RedisLeaseStore` scripts | a real Redis 7 | integration test calling `client.eval(script, { keys, arguments })` through the `RedisEval` adapter: acquire/renew/release, expiry, token monotonicity across release | renew/release with a wrong `owner|token` must return 0 |
| Fencing across failover | Redis primary + replica with async replication, PostgreSQL | kill the primary between `INCR` and replication; show a PostgreSQL-side token column rejects the stale writer | without the column check the stale write succeeds |
| Webhook verifier interoperability | running server + a receiver | deliver a real webhook from `routes/outgoingWebhooks.ts`; verify with `verifyWebhookDelivery` on the raw body; replay the captured request | replay with a modified `X-Bridge-Delivery` must still be rejected |
| Region policy | two regions | scenarios in `P9-FAILURE-MODES.md` | each row names its control |
| Moderation quality | a provider and an agreed labelled data set | per-label precision/recall and false-positive rate | a rules provider must never be reported as a model |
| Existing PostgreSQL suites on the final head | PostgreSQL 18 | `cd server && PG_TEST_URL=… npm run test:pg` | unchanged by this pass; re-run because the head changes |

## 4. MEDIA-11 (unchanged; NOT EXECUTED)
```
MEDIA11_CYCLES=5 MN_MOTO_SERVER=$(command -v moto_server) node scripts/medialab/run.mjs --scenarios media11 --out <dir>
```
Root, Linux network namespaces, a real mediasoup worker; see `scripts/medialab/README.md` and `MEDIA11-ROOT-CAUSE.md` § Regression test. Negative control: 3.26.0 worker (stall reproduces intermittently). Positive control: an official 3.31.0 worker. Acceptance: M11-01 and M11-02 pass in every cycle and IMP-04 passes in the full media matrix.

## 5. Devices and platforms (not attempted)
- iOS simulator, including the native log-privacy step: `docs/P7_NATIVE_VALIDATION_ON_MAC.md`; the prepared script is `mac-p7-ios-validation.sh` (delivered separately; it does not run `cap add`/`cap sync`, so the app build is NOT EXECUTED unless a generated `ios/` already exists).
- Android emulator journeys, Electron (Windows/macOS/Linux), Firefox and WebKit: the workflows in `GITHUB-RECOVERY-HANDOFF.md`.
- Physical Android and iOS devices: only if D12 makes them a P7 gate.
- P8 React Native acceptance: no application exists on this base.

## 6. Evidence rule
A result recorded earlier stays attached to its exact HEAD and host (`docs/P7_CLOSURE_REGISTER.md`). The files added in this pass change the tree; no earlier PASS covers them.

## 7. Round 2 (2026-11-11)
**Still no test executed.** Static checks only, same host and method as §1 (Node v22.22.0; dependencies via temporary symlinks, removed afterwards).

### 7.1 Static checks executed in round 2 (not tests)
| Check | Result here |
|---|---|
| `npx tsc --noEmit -p server/tsconfig.json` | Same single TS2883 in the untouched `routes/health.ts`; 0 errors in new or changed files. |
| `npx tsc --noEmit -p server/tsconfig.test-strict.json` | Same single TS2883; the 6 new server test files report 0 errors. |
| Client: `tsconfig.json`, `tsconfig.strict.json`, `tsconfig.bridge5.json` | 0 errors each. |
| New client tests, strict (temporary tsconfig over `platform-*.test.ts` and `local-first-sqlite-record-backend.test.ts`) | 0 errors. |
| ESLint: changed and new server sources; `client/js/core/platform`; `sqlite-record-backend.ts` | 0 errors. *(Client paths as they were in round 2; both moved to `client/staging/bridge-core/` in round 3; see §8.2.)* |
| `node scripts/verify-test-ownership.js` | exit 0, no unowned test file. |
| `node scripts/check-any-count.js` | 0 / 0. |
| `bash scripts/check-svelte-boundary.sh`, `node scripts/check-no-legacy.mjs` | both pass. |
| Source-text assertions read by hand | `url-safety.test.ts`, `schema-contract-regressions.test.ts`, `product-surface-contract.test.js` and `request-correlation.test.ts` assert strings in the edited files; each asserted string is still present. **Read, not run.** |

### 7.2 New prepared tests (`TEST_PREPARED_NOT_RUN`)
| Covers | Test file | Command | Negative controls | Expected failure behaviour | Acceptance |
|---|---|---|---|---|---|
| I1 webhook signer | `server/tests/outgoing-webhook-signature-contract.test.ts` | `cd server && npx jest --runInBand tests/outgoing-webhook-signature-contract.test.ts` | route must contain no second HMAC | — | green; plus every `outgoing-webhook-*` and `outgoingWebhooks` suite unchanged |
| I2 trace context | `server/tests/request-trace-context.test.ts` | `… tests/request-trace-context.test.ts` | flag off with an inbound header; 4 malformed headers; forced sampling | malformed header → new trace, HTTP 200 | green; `request-correlation.test.ts` unchanged |
| I3 region rule | `server/tests/env-region-config.test.ts` | `… tests/env-region-config.test.ts` | 4 inconsistent configurations in production | production start refused, reason printed | green; `env-validation.test.ts` unchanged |
| I4 breaker | `server/tests/outbound-breaker.test.ts` | `… tests/outbound-breaker.test.ts` | flag off with 20 failures; 4xx and SSRF refusals; per-dependency isolation | `CircuitOpenError`, no network call | green; `gif-provider*.test.ts` unchanged |
| I5 relevance sort | `server/tests/discover-relevance-sort.test.ts` | `… tests/discover-relevance-sort.test.ts` | flag off equals an unknown sort; private server with an exact name | private server never listed | green; all `discover*.test.ts` unchanged. Uses the mock-DB harness of `discover-sort-members.test.ts`; the most likely file to need a harness fix. |
| Rules provider | `server/tests/moderation-rules-provider.test.ts` | `… tests/moderation-rules-provider.test.ts` | encrypted input; fixture guard on `rulesMod` output | `unavailable` for encrypted content | green |
| SQLite backend | `client/tests/local-first-sqlite-record-backend.test.ts` | `cd client && npx vitest run --config vitest.config.mts tests/local-first-sqlite-record-backend.test.ts` | stale guard; empty prefix; 8 invalid records; 5 corrupt rows; hostile prefix | error, nothing written, content not echoed | green **and** §7.4 |
| Browser adapter | `client/tests/platform-browser-adapter.test.ts` | `… tests/platform-browser-adapter.test.ts` | Android, missing plugin, updater without shell | capability not claimed | green |
| Desktop shell port | `client/tests/platform-desktop-shell.test.ts` | `… tests/platform-desktop-shell.test.ts` | incomplete bridge; updater alone | `null` | green |

### 7.3 Existing suites that must be re-run because their subject files changed
`server/tests/request-correlation.test.ts`; `env-validation.test.ts`, `env-webauthn-origin-list.test.ts`; `gif-provider.test.ts`, `gif-provider-behavior.test.ts`, `serverGifs.test.ts`; every `discover*.test.ts`; `outgoingWebhooks.test.ts` and every `outgoing-webhook-*.test.ts`; `url-safety.test.ts`; `schema-contract-regressions.test.ts`; `scripts/product-surface-contract.test.js`. Then the full server and client suites with coverage (§2).

### 7.4 Needs real engines or platforms (not attempted)
| What | Needs | Method |
|---|---|---|
| SQLite backend SQL | a real SQLite engine | run the backend suite through a real `SqlDriver` (for example Node's built-in SQLite or the driver chosen under N13): `instr`-based prefix matching, `INSERT OR REPLACE`, ordering, behaviour with non-ASCII ids |
| Trace context end to end | a running server with `BRIDGE_TRACE_CONTEXT=1` behind the real proxy | confirm the header survives the proxy and appears in logs; B3 review before enabling |
| Outbound breaker | a running server with `BRIDGE_OUTBOUND_BREAKER=1` and a failing upstream | confirm open, half-open and recovery timings; confirm GIF search degrades to empty results |
| Relevance sort | a seeded database with `BRIDGE_DISCOVERY_RELEVANCE=1` | agreed quality measure (N9); latency with many discoverable servers (the sort reads presence for every candidate, like `sort=online`) |
| Capability probes, desktop port | real browsers, an Electron build, iOS and Android Capacitor builds | compare each probe with the platform's actual behaviour |
| Desktop shell choice | Tauri toolchain and three OS runners | the spike in `DESKTOP-SHELL-DECISION.md` §6, if authorised |

### 7.5 GitHub Actions matrix after reinstatement
| Workflow | Must be green because | Covers round-2 changes |
|---|---|---|
| `quality-gate.yml` | server/client suites, coverage, lint, typecheck, release-integrity, E2E | all of I1–I5 and the new modules |
| `multinode-evidence.yml` | request correlation and logging across nodes | I2 (flag off: must be unchanged) |
| `federation-evidence.yml` | `fetchT` users and webhook delivery are neighbours of I1/I4 | I1, I4 |
| `desktop-native-gates.yml`, `electron-windows-unsigned.yml` | desktop client bundle includes the new platform files | #17, #18 |
| `mobile-android.yml`, `mobile-ios.yml` | Capacitor bundle includes the new client files; D13 step | #16–#18 |
| `media-evidence.yml` | unchanged media path; MEDIA-11 stays open | none (control) |
| `selfhost-evidence.yml`, `stepup-lab.yml`, `deepmerge-security.yml` | unchanged areas, new head | none (control) |
| `abuse-lab.yml` | run only; not modified | none (control) |
A green run with every flag off shows the default path is unbroken. It does **not** validate the flagged behaviour; that needs the runs in §7.4.

## 8. Round 3 (2026-11-11)
**Still no test executed.** The complete per-feature and per-workflow matrix is now in `CI-VALIDATION-MATRIX.md`; the integration audit is in `INTEGRATION-AUDIT.md`.

### 8.1 Changes to earlier sections
- §7.2 "I1 webhook signer": the route was **reverted**; that test file now asserts the sender still has its own HMAC and that the shared signer matches it byte for byte. §7.3 no longer needs the outgoing-webhook suites because of this work (the file is unchanged), though they remain part of the full run.
- §7.2 "I3 region rule": the test now asserts production **starts** with an invalid regional configuration and prints a warning.
- Client paths: `client/js/core/platform/*` and `client/js/core/local-first/sqlite-record-backend.ts` moved to `client/staging/bridge-core/`. The lint commands recorded in §1 and §7.1 were correct for the locations at that time.

### 8.2 Static checks executed in round 3 (not tests)
| Check | Result here |
|---|---|
| `npx tsc --noEmit -p server/tsconfig.json` | First run: 2 errors in `lib/env.ts` from this round's change (return type). Fixed. Final run: only the known TS2883 in the untouched `routes/health.ts`. |
| `npx tsc --noEmit -p server/tsconfig.test-strict.json` | Only the known TS2883; all 17 new server test files 0 errors. |
| Client: `tsconfig.json`, `tsconfig.strict.json`, `tsconfig.bridge5.json` | 0 errors each. |
| `npx tsc -p client/tsconfig.staging.json --noEmit` | 0 errors. |
| Staged sources + their 6 tests, strict (temporary tsconfig) | 0 errors. |
| ESLint, changed and new server sources | 0 errors. |
| ESLint, staged client sources | The repository config does not match `client/staging`. They were linted through a temporary copy under `client/js/` (removed afterwards): 0 errors. |
| `node scripts/verify-test-ownership.js` | exit 0. |
| `node scripts/check-any-count.js`, `bash scripts/check-svelte-boundary.sh`, `node scripts/check-no-legacy.mjs` | all pass. |
| Reachability scanner (`client/scripts/production-reachable-coverage.js` `reachableSet()`, called directly) | 262 production sources, 0 unwired. **The guard test itself was not run.** |
| `git diff HEAD -- server/routes/outgoingWebhooks.ts` | empty. |

### 8.3 New or extended prepared tests in round 3 (`TEST_PREPARED_NOT_RUN`)
| Covers | Test file | Command |
|---|---|---|
| Human-review queue | `server/tests/moderation-review.test.ts` | `cd server && npx jest --runInBand tests/moderation-review.test.ts` |
| Outbound trace boundary (appended) | `server/tests/trace-context.test.ts` | `… tests/trace-context.test.ts` |
| Budgeted retry (appended) | `server/tests/resilience.test.ts` | `… tests/resilience.test.ts` |
| Advisory regional check (rewritten) | `server/tests/env-region-config.test.ts` | `… tests/env-region-config.test.ts` |
| Signer parity (rewritten) | `server/tests/outgoing-webhook-signature-contract.test.ts` | `… tests/outgoing-webhook-signature-contract.test.ts` |
| Flag lifecycle (appended) | `client/tests/platform-feature-flags.test.ts` | `cd client && npx vitest run --config vitest.config.mts tests/platform-feature-flags.test.ts` |
| Existing gate to watch | `client/tests/production-reachability-guard.test.ts` | `… tests/production-reachability-guard.test.ts` |

Totals: 23 new test files (17 server, 6 client) — every one unexecuted.

## 9. Round 4 (2026-11-11)
**Still no test executed.** 23 prepared test files, all `TEST_PREPARED_NOT_RUN`.
- Changed prepared tests: `server/tests/env-region-config.test.ts` (resets the same 43 variables as `env-validation.test.ts`), `server/tests/outbound-breaker.test.ts` (restores `TENOR_API_KEY`). Both changes address cross-file environment leakage under `jest --runInBand`; neither changes an assertion.
- Static check executed (not a test): `npx tsc --noEmit -p server/tsconfig.test-strict.json` and `-p server/tsconfig.json` — only the known TS2883 in the untouched `routes/health.ts`; `node scripts/verify-test-ownership.js` exit 0. Dependencies were reached through temporary symlinks, removed afterwards.
- Read for effects on the prepared tests, not run: `server/package.json` jest configuration (ts-jest, `tests/setup.js`, no global fake timers) and `server/tests/setup.js` (replaces `console.log/debug/info/warn` with mocks; may load `.env.test`).

## 10. Consolidated acceptance queue (2026-11-24, owner directive after v10)
Not re-run now by decision: these go to the consolidated acceptance run. Nothing below is claimed as passed.

| Item | Why deferred | What already exists | What acceptance must show |
|---|---|---|---|
| Turkish transcription accuracy (P8-07) | No Turkish speech sample on this machine (only an en-US TTS voice) | English: Chromium exact, Android API 34 emulator 11/11 words (`android-v10-transcription-20261124.log`) | Word error rate on recorded Turkish voice notes from several speakers, with the `tr` language hint |
| Firefox and WebKit transcription | Not run | Chromium real-browser harness (`transcription-harness/real-browser-run-20261124.log`) | Opt-in download, worker CSP (`wasm-unsafe-eval` on the worker only), transcript, cancel, removal in Firefox and Safari/WebKit |
| Physical Android devices and low-memory phones | Hardware not available | API 34 emulator only | Download (59 MB through CapacitorHttp), memory peak and transcription time on a low-end and a mid-range phone |
| iOS | No Apple hardware or iOS shell build | none | iOS app shell build, WKWebView worker/WASM behaviour, voice playback and transcription |

### Unresolved reliability observation — Android login (keep open until the cause is known)
`android-v10-transcription-20261124-FAILED-login-cdp-reattach.log`: on the first v10 run the login button produced **no** `/api/login` request (`loginRequests: []`, empty form message). The log shows `ANDROID_BOOT_CDP_REATTACH=Runtime.evaluate`, i.e. the page context was replaced while the harness attached. The rerun on the same APK and stage passed every phase. Not established: whether the reload was the app (service worker, auth bootstrap, Capacitor reload) or the harness. Do not classify it as harness-only until a run captures the reload reason (CDP `Page.frameNavigated` with its cause, logcat around app start) or the app is shown to reload itself.
## 11. December 3 platform validation

Physical validation remains open for Radeon 680M and RTX 4060 hardware acceleration, CPU and memory measurements, frame times, Orca, desktop portals, physical audio devices and PipeWire screen and system audio. Isolated Linux Secret Service and virtual PipeWire fixtures have their own results. Windows named-pipe and device-local Credential Manager tests cross-compile and link. Smart App Control blocks execution on this Windows installation. A macOS Keychain acceptance result remains pending. The [current integration ledger](../../.evren-handoff/codex-20261122/continuation/TAKEOVER-STATUS.md#december-3-codex-integration-handoff) separates those platform verdicts from local package gates.
