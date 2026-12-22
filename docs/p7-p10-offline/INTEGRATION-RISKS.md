# Cross-phase integration risks (2026-11-11)

Reviewed by reading the new modules against the existing architecture. No suite was run, so each item is a risk to check, not a finding of failure.

| # | Risk | Phases | Why it matters | Mitigation in this pass | Check later |
|---|---|---|---|---|---|
| 1 | **Unrun tests may fail.** 13 test files were written without execution. | all | A failing new test turns the Quality Gate red. | Typechecked strictly; assertions were traced by hand against the code. | `DEFERRED-VALIDATION.md` §2 first. |
| 2 | **Global coverage thresholds.** New files count toward server 90 % and client 94/90/93/95. | all | An uncovered branch in a new file can lower a global figure. | Tests target every branch; known unreachable branches are listed. | Coverage runs in §2. |
| 3 | **Unwired code looks like features.** | all | A reader may assume circuit breakers, regions or appeals are active. | Every file header states `IMPLEMENTED_UNVERIFIED` and "not wired"; the register repeats it. | Keep the headers until wiring lands with evidence. |
| 4 | **Region key namespace vs existing Redis keys.** | P9 × P7 | Adopting `regionKey` renames keys; during a rolling deploy old and new nodes would not see each other's presence, rate-limit or SFU-registry entries. | `regionKey(null, …)` returns the key unchanged; nothing calls it. | A dual-read migration plan and a multi-node run before adoption. |
| 5 | **Fenced leases vs existing job leases.** | P9 × P7 | Channel-expiry, scheduled-message and evidence-retention workers have their own tested lease logic; replacing it changes ownership semantics that D2 evidence depends on. | Not replaced. | If adopted, re-run the D2 live suite and the worker suites. |
| 6 | **Trace context vs metadata minimisation (B3).** | P9 × P7 | A trace id that crosses services is a new correlatable identifier. | Random ids; `tracestate` dropped; inbound sampling untrusted. | B3 review before propagating `traceparent` outward; decide retention. |
| 7 | **Moderation digests are guessable.** | P10 × P7 | `inputDigest` of short text can be brute-forced, so a stored decision is linkable to content. | Stated in the module header; no storage exists. | Decide keyed digest (HMAC) vs plain when storage is designed; apply erasure precedence (D7). |
| 8 | **Moderation boundary vs "no E2EE" reality.** | P10 × P7 | `visibility: 'encrypted'` is refused, but today nothing is end-to-end encrypted (D6); callers must classify visibility correctly. | Unknown visibility is refused. | Define the mapping from channel/DM types to visibility with the owner. |
| 9 | **Webhook delivery id is unsigned.** | P10 | Replay protection keyed on the id is bypassable in the current format. | Verifier keys on the signature; finding recorded (N4). | Decide v2; the sender is unchanged. |
| 10 | **MEDIA-11 detector could be wired prematurely.** | P7 × P9 | Recreating transports during real congestion would add glitches and signalling load. | Bounded recoveries, cooldown, `give-up`; not wired. | Media lab with the detector on and off before any wiring (N8). |
| 11 | **Feature flags without a configuration source.** | P8 | A flag system invites ad-hoc sources (localStorage, query strings) that users can set. | Resolution accepts explicit inputs only; all default off. | Design the signed/served configuration source before first use. |
| 12 | **Capability probes can lie.** | P8 × P7 | A wrong `available` for secure storage would weaken the local-data threat model. | `unknown` fails closed; no probe ships. | Each platform probe needs a device test. |
| 13 | **Phase-scope ambiguity.** | P8–P10 | Work may be judged against the contract's frozen scope instead of this request. | N1–N3 recorded; nothing presented as accepted. | Owner ruling. |
| 14 | **Release manifest.** `RELEASE_MANIFEST.sha256` lists file hashes. | all | New and changed files are not in it. | Not regenerated: the manifest is produced by the packaging script at release time. | `scripts/release-integrity.test.js` does not reference the checked-in manifest (read, not run), so no gate is expected to trip; regenerate at release. |
| 15 | **This worktree is uncommitted and the host is temporary.** | all | Losing the host loses the work. | A patch file and checksums are produced (`GITHUB-RECOVERY-HANDOFF.md`). | Apply the patch on the Mac workspace and verify the checksums. |
| 16 | **Typecheck artifact.** One TS2883 appeared in an untouched file under symlinked dependencies. | all | If it reproduces on a real install it is a pre-existing or environment issue to triage. | Recorded, not "fixed". | Re-run `npm run typecheck` on a real install. |

## Round 2 additions (2026-11-11)
| # | Risk | Phases | Why it matters | Mitigation in this pass | Check later |
|---|---|---|---|---|---|
| 17 | **One change is live without a flag:** the webhook sender signs through the shared module. | P10 × P7 | A difference in signature bytes would break every integration that verifies webhooks. | Same algorithm and inputs; a contract test pins equality with the previous formula. | `outgoing-webhook-signature-contract.test.ts` and all outgoing-webhook suites before anything else. |
| 18 | **Edited P7-era files** (`requestId.ts`, `requestContext.ts`, `env.ts`, `gifProvider.ts`, `discover.ts`, `outgoingWebhooks.ts`). | P9/P10 × P7 | Recorded P7 evidence for these files no longer covers the tree. | Changes are additive and inert by default; source-text assertions were read. | `DEFERRED-VALIDATION.md` §7.3. |
| 19 | **`env.ts` gained a rule that can stop a production start.** | P9 | A typo in a regional variable now refuses startup. | Fires only when a regional variable is set; message names the cause. | Document the variables before anyone sets them (N11). |
| 20 | **Module mocks in existing suites.** `gif-provider-behavior.test.ts` mocks `../lib/fetch` with `fetchT` only. | P9 | `outboundBreaker.ts` also needs `SSRFError`. | It imports `SSRFError` from `ssrfGuard.ts` directly, so the mock does not remove it; with the flag off it is not evaluated at all. | The two GIF suites. |
| 21 | **Flag reads per request.** | P9/P10 | A flag flipped at runtime changes behaviour mid-flight; per-process breaker state is not shared between nodes. | Flags are plain environment reads; documented as per process. | Decide whether flags should be read once at startup (N11). |
| 22 | **Relevance sort cost.** It reads presence for every candidate, as `sort=online` does. | P10 | Latency with many discoverable servers. | Flag off; same cost profile as an existing sort. | Measure before enabling. |
| 23 | **Trace ids in logs.** | P9 × P7 (B3) | With the flag on, log lines carry two more correlatable identifiers and responses expose the span id. | Off by default; random ids; inbound sampling untrusted; no outbound propagation. | B3 review before enabling. |
| 24 | **SQLite backend is stricter than IndexedDB.** It throws on a corrupt row and on an empty prefix. | P8 × P7 | A caller relying on the lenient behaviour would see errors on React Native. | Documented in the file header; nothing constructs the backend. | Run the local-first suites against it before adoption. |
| 25 | **Patch transfer.** The work exists only in this temporary worktree and as patch files on the same host. | all | Host loss loses the work; a patch applied to a different source state can fail or mis-apply. | Two patch sets with checksums; applicability checked against a clean tree of the same code. | Verify transfer and source state before any apply (`GITHUB-RECOVERY-HANDOFF.md`). |

## Round 3 changes to this list (2026-11-11)
- **Risk 17 is closed:** the webhook sender was restored to its original code; nothing is live without a flag.
- **Risk 19 is closed:** the regional check can only warn.
| # | Risk | Phases | Why it matters | Mitigation in this pass | Check later |
|---|---|---|---|---|---|
| 26 | **Reachability gate.** Unwired files under `client/js/` fail `production-reachability-guard.test.ts`. | P8 × P7 | Rounds 1–2 would have turned the client suite red. | Files staged outside `client/js/`; scanner shows 0 unwired. | Run the guard test; decide N14. |
| 27 | **Staged code is outside lint, typecheck and coverage gates.** | P8 | It can rot unnoticed. | `client/tsconfig.staging.json`; README; linted once through a temporary copy. | Add the typecheck to CI or wire/drop the modules (N14). |
| 28 | **Tests importing from `client/staging`.** | P8 | If the client vitest setup restricts imports to `js/`, six test files fail to resolve. | Paths are inside the vitest root (`client/`). | Run the six files. |
| 29 | **Two webhook signing implementations exist.** | P10 | They could drift. | Parity test over five bodies and a non-ASCII secret; the route is asserted to keep its formula. | N15. |
| 30 | **A wrong statement was made in round 2** (GIF callers return "no results"). | P9 | A reader could have enabled the breaker expecting graceful empty results. | Corrected in the audit and status files; the flag was never enabled. | — |
