# Owner decision report — P7 to P10 (2026-11-11)

For approval. **Nothing in this report is implemented or assumed.** Each entry gives the question, the constraints already in the repository, the options, their consequences, a recommendation, what approval would unlock, and the GitHub Actions evidence that must exist before the result can be accepted. Workflow names refer to `.github/workflows/`; test files marked *(prepared)* exist but have never been executed.

## 0. Directions already given by the owner (recorded, not extended)
| Direction (as stated on 2026-11-11) | Closes | What it does NOT decide |
|---|---|---|
| P8–P10 offline preparation is permitted while P7 is open; no phase may be accepted or released without its required verification. | N3 (sequencing) | Which scope definition governs P8–P10 (N1). |
| Unverified staged client modules stay isolated until compatibility and regression evidence is available. | N14, main question | Whether CI should typecheck/lint `client/staging`; whether the modules later move to `packages/bridge-core` (N10). |
| All experimental flags stay disabled by default; activation needs verified evidence plus explicit authorisation. | N11, main question | Who authorises; whether the flags are documented in `.env.example` / `docs/CONFIGURATION.md`; whether flag-enabled CI jobs are added. |
| **2026-12-10: "Rust + GPUI becomes the primary desktop development target. Electron becomes the temporary compatibility and rollback client."** Full feature parity, real end-to-end media, NVDA/Orca/VoiceOver, physical-GPU benchmarks and PRODUCT, NATIVE, RUST, AUDIO and MEDIA-11 acceptance are required before Electron is replaced. Web, mobile and server architectures are preserved; candidate 20261209b is preserved. Recorded in [ADR-0015](../ADR-0015-rust-gpui-desktop-target.md). | N2 | Removal of Electron (only after the acceptance above); changes to web, mobile or server architecture. |
| **2026-12-27: "The owner explicitly approves starting Bridge's native mobile migration now."** Kotlin + Jetpack Compose, Swift + SwiftUI, shared Rust core with secure native bindings. Recorded in [ADR-0018](../ADR-0018-native-mobile-clients.md). | The React Native question of ADR-0014 D3 | Removal of the Capacitor apps (only after parity and real devices); publishing in a store. |

No other approval is recorded or implied. In particular: P7 is open, MEDIA-11 is open, Abuse Lab B1 is untouched, ADR-0014 stands except D2, which ADR-0015 supersedes (Rust + GPUI target, Electron as rollback), and D3 with its consequences for phones, which ADR-0018 supersedes.

---

## 1. P7 closure decisions

### D2 + D1 — closure candidate and merge path
1. **Question.** Is the integration line the single P7 closure candidate, in what order is it merged (#375 → #495 → #497), and is #413 merged or superseded?
2. **Constraints.** The owner chose this line as development base (Option A). `main`'s scheduled audit is red until the dependency fixes land. GitHub is unavailable.
3. **Options.** (a) One candidate, merged after exact-head CI. (b) Split per pull request. (c) Merge #413 first, then (a).
4. **Consequences.** (a) keeps the tested combination intact. (b) re-opens interaction risk between stacks already tested together. (c) restores the scheduled audit earliest but adds a merge.
5. **Recommend (a)**, with #413 superseded by the line: the evidence in the closure register was collected on the combined tree.
6. **Unlocks.** A defined head to run exact-head CI on; post-merge `main` green.
7. **CI.** `quality-gate.yml` (all jobs) on the pushed head; `mobile-ios.yml`, `mobile-android.yml`, `desktop-native-gates.yml`, `media-evidence.yml`, `multinode-evidence.yml`, `federation-evidence.yml`.

### D12 (+ M2–M4) — physical devices
1. **Question.** Are physical Android/iOS devices a P7 gate or a release gate? (If a P7 gate, native-auth items M2–M4 also become required.)
2. **Constraints.** Only emulator/simulator evidence exists; no device lab.
3. **Options.** (a) Release gate; P7 needs emulator and simulator evidence. (b) P7 gate.
4. **Consequences.** (b) makes P7 unclosable without hardware and pulls in owner-only data (callback domain, certificate fingerprint, Apple Team ID). (a) leaves device-only defects to be found before release, not before P7 closes.
5. **Recommend (a)** (the register's recommendation): it keeps the closure criterion testable in CI.
6. **Unlocks.** A P7 exit that depends only on runs that CI can perform.
7. **CI.** `mobile-ios.yml` and `mobile-android.yml` green on the closure head.

### D13 — offline reload before session confirmation
1. **Question.** May encrypted local history open read-only before `/api/me` confirms the session, with purge on 401/403?
2. **Constraints.** Implemented (#500). The iOS native log-privacy fix has no simulator run yet.
3. **Options.** (a) Allow as implemented once the log-privacy step passes. (b) Require online confirmation first.
4. **Consequences.** (b) breaks offline reload (gates A4/A7). (a) accepts a short window in which a revoked session can still read already-local data.
5. **Recommend (a)**: the data is already on the device and encrypted per account; purge on rejection bounds the exposure.
6. **Unlocks.** A4/A7 closure.
7. **CI.** `mobile-ios.yml` including "Native decrypt result log privacy"; the eight offline-reload journeys in `quality-gate.yml` E2E.

### D6 — E2EE scope
1. **Question.** Does P7 require an end-to-end cryptosystem, or does the truthful-capability boundary close B4?
2. **Constraints.** No client E2EE exists; claims were corrected.
3. **Options.** (a) Close B4 on truthful capability; plan E2EE as its own phase. (b) Build a cryptosystem inside P7.
4. **Consequences.** (b) is a large, separately reviewed security project that would hold P7 open indefinitely.
5. **Recommend (a).**
6. **Unlocks.** B4 closure; lets the moderation boundary's `encrypted` visibility stay a reserved value.
7. **CI.** None new; existing claim-accuracy tests in `quality-gate.yml`.

### D7 — report evidence retention (B5)
1. **Question.** Capture default, retention period, erasure precedence, legal hold, hard-delete cascade.
2. **Constraints.** Current line: always capture, 90-day scrub after resolution, author anonymised on erasure, reports survive message deletion. Two migration-085 variants exist and both stay unchanged until decided.
3. **Options.** (a) Register's values (always on; survive deletion; 30-day scrub; anonymise; no legal hold in P7). (b) Keep 90 days. (c) Off by default (#572 line).
4. **Consequences.** Shorter retention favours privacy and weakens late abuse investigations; (c) loses evidence for reports filed before an admin opts in.
5. **Recommend (a).**
6. **Unlocks.** B5 closure; the retention job's configured value.
7. **CI.** Report-evidence suites and the retention job tests in `quality-gate.yml`; PostgreSQL migration and rollback gate if any schema value changes.

### D4 — B1 abuse policy (Abuse Lab stays untouched until approved)
1. **Question.** Unicode normalisation for matching; whether timed-out members may vote and react; display-name moderation.
2. **Constraints.** AutoMod matches stored text after control/zero-width stripping; no NFKC.
3. **Options.** Per item: normalise on match only / not at all; block / allow; moderate names on change / not.
4. **Consequences.** NFKC reduces evasion but can over-match legitimate text; allowing timed-out actions weakens the timeout.
5. **Recommend** the register's set: NFKC on match only (stored text unchanged), block votes and reactions while timed out, moderate names on change.
6. **Unlocks.** B1 implementation with failing-first tests.
7. **CI.** `abuse-lab.yml` (extended only after approval) and the AutoMod suites in `quality-gate.yml`.

### D5, D8, D9, D10, D11 — accept-current-state decisions
| ID | Question | Options | Recommend | CI evidence |
|---|---|---|---|---|
| D5 | Answers to #383's open B2 questions | answer each as mapped / revise rules | answer per #383 | per-rule evidence re-run on the closure head |
| D8 | Is metadata-only portability P7's C4 scope? | accept subset / require full migration | accept subset (full migration is a far larger trust surface) | existing portable-import suites |
| D9 | Accept the measured no-partition recommendation? | accept with a re-measurement trigger / partition now | accept | none new; the trigger is recorded in the partition document |
| D10 | P2P media-expiry threat model | document that delivered media cannot be recalled / forbid P2P in expiring channels | document the limit | D2 expiry suites (unchanged) |
| D11 | Logged-event INFO line | keep none / add an identifier-free line | keep none | existing log-privacy tests |

### M7, M8, M9 — B3 metadata minimisation
| ID | Question | Options | Recommend | Unlocks | CI evidence |
|---|---|---|---|---|---|
| M7 | Dormant `client_error_events` table holding `ip`, `user_agent` | drop after a zero-row census / minimise and purge / keep | census per deployment, then drop if empty, minimise if not (row deletion approved separately) | a migration with rollback | migration up/down and rollback gate in `quality-gate.yml` |
| M8 | Unused client Sentry DSN and CSP hosts | remove / wire with an approved privacy design | remove | smaller CSP; no new data flow | CSP and config tests |
| M9 | DM read receipts without opt-out | accept and document / add a server-side preference | owner's product choice; the preference needs its own design first | — | socket-contract and UI suites if built |

### MEDIA-11 — media recovery (not in the register's numbered list; blocks the media gate)
1. **Question.** How does P7 treat the intermittent IMP-04 failure?
2. **Constraints.** Root cause is in the mediasoup 3.26.0 worker; the fix is in 3.31.0; the official worker binary could not be obtained offline.
3. **Options.** (a) Obtain the official 3.31.0 worker and validate. (b) Accept the intermittent risk explicitly for P7. (c) Authorise the application-level mitigation (recreate the receive transport) — see N8.
4. **Consequences.** (a) is the real fix and needs the full media matrix. (b) closes the gate with a known defect. (c) treats the symptom with a visible re-consume of every stream.
5. **Recommend (a)**; (c) only if (a) fails, and only with media-lab evidence.
6. **Unlocks.** Media gate closure.
7. **CI.** `media-evidence.yml` with the `media11` scenario: negative control on 3.26.0, positive on 3.31.0; IMP-04 in the full matrix.

---

## 2. Scope (precedes the P8–P10 entries)

### N1 — which P8–P10 scope governs
1. **Question.** The P7 contract's frozen P8–P10 scope (transport/SVC/overlay/WASM/gateways; scale/DR/labs; discovery/memory/music/value transfer) or the scope of the 2026-11-11 request (client platforms; multi-region; AI moderation, discovery, external APIs)?
2. **Constraints.** The contract is the governing document; ADR-0014 notes that a React Native client is not in the frozen P8 scope and needs owner acceptance.
3. **Options.** (a) Amend the contract to add the requested items alongside the frozen ones. (b) Keep the contract; treat this work as preparation outside phase scope. (c) Replace the frozen scope.
4. **Consequences.** (c) drops committed items without review. (b) leaves the prepared work without acceptance criteria. (a) needs explicit acceptance criteria per added item.
5. **Recommend (a).**
6. **Unlocks.** Acceptance criteria against which the status files can be judged.
7. **CI.** None; a document change.

---

## 3. P8

### N2 — desktop shell

**Decided 2026-12-10 by the owner: Rust + GPUI is the target desktop architecture; Electron is the temporary rollback client ([ADR-0015](../ADR-0015-rust-gpui-desktop-target.md)).** The options below are kept as the record of what was weighed.

1. **Question.** Keep Electron, or authorise a Tauri 2 evaluation?
2. **Constraints.** ADR-0014 D2 keeps Electron and states why (system WebViews differ in WebRTC and capture). The shell is about 1,400 lines; MEDIA-11 is open on the single-engine baseline. Detail: `DESKTOP-SHELL-DECISION.md`.
3. **Options.** (a) Keep ADR-0014. (b) Authorise a bounded spike: media scenarios only, in a minimal Tauri host on three operating systems. (c) Migrate.
4. **Consequences.** (c) triples the media test matrix and replaces update signing. (b) costs toolchain setup and three runners but ends the question with data.
5. **Recommend (a)**, and (b) only if a concrete installer-size or memory target exists.
6. **Unlocks.** (a) nothing further needed. (b) a go/no-go measured against ADR-0014's own reversal criteria.
7. **CI.** For (b): a new job running the media-evidence scenarios in the system WebView per OS; for (a): none.

### N10 + N13 — shared-core location and React Native storage driver
1. **Question.** When do staged modules become a `packages/bridge-core` workspace, and which SQLite package backs the React Native store (is SQLCipher required)?
2. **Constraints.** The owner's direction keeps staged modules isolated until evidence exists. The P8 plan creates the workspace "when the first module moves". Records are already encrypted envelopes. No React Native project exists on this base.
3. **Options.** (a) Decide both in the P8 spike. (b) Create the workspace now. (c) Choose a driver now.
4. **Consequences.** (b) changes `package.json` and the lockfile with nothing consuming it. (c) picks a dependency before the spike measures it.
5. **Recommend (a).**
6. **Unlocks.** The P8 spike's terms of reference.
7. **CI.** After the spike: the staged test files, the SQLite backend suite against a real engine, `client/tsconfig.staging.json` typecheck.

### N14 (remaining part) — should CI check the staging folder?
1. **Question.** Add typecheck and lint of `client/staging` to CI while the modules stay isolated?
2. **Constraints.** Staged files are outside the repository's lint target, tsconfigs and coverage include.
3. **Options.** (a) Add the typecheck (and a lint target) as non-bundled checks. (b) Leave them unchecked until wired.
4. **Consequences.** (b) lets isolated code rot unnoticed; (a) is a small workflow change with no effect on the product.
5. **Recommend (a).**
6. **Unlocks.** Confidence that staged modules still compile when the spike starts.
7. **CI.** `npx tsc -p client/tsconfig.staging.json --noEmit` in `typecheck-build`.

---

## 4. P9

### N7 + N16 — region model
1. **Question.** One writable region per record? May a replica serve another region's data? May a node proxy user data across residency zones? Should an invalid regional configuration become fatal once something consumes it?
2. **Constraints.** No region concept in the schema; D9 (no partitioning) is pending; the regional check is advisory only; `decideRoute` refuses in every uncertain case.
3. **Options.** (a) Single home region per record, no cross-zone proxying, no replica reads; fatal configuration errors only when a consumer exists. (b) Read replicas within a residency zone. (c) Multi-writer.
4. **Consequences.** (c) needs conflict resolution the server does not have. (b) adds staleness to define and test. (a) trades availability for consistency and residency.
5. **Recommend (a).**
6. **Unlocks.** Region-aware schema design, routing design, and the adoption plans in `P9-STATUS.md` §6.
7. **CI.** `multinode-evidence.yml` extended to two regions; the scenarios in `P9-FAILURE-MODES.md`; `region-config.test.ts`, `env-region-config.test.ts` *(prepared)*.

### N11 (remaining part) — flag governance
1. **Question.** Who authorises enabling a flag, are the flags documented for operators, and are flag-enabled CI jobs added?
2. **Constraints.** The owner's direction: off by default; evidence plus explicit authorisation before activation.
3. **Options.** (a) CI-only jobs that enable one flag at a time; owner authorises any non-CI use; document after the jobs pass. (b) Document now, no jobs. (c) Keep undocumented and untested.
4. **Consequences.** (c) leaves the flagged code permanently unverified. (b) invites use before evidence.
5. **Recommend (a).**
6. **Unlocks.** The evidence the direction itself requires.
7. **CI.** One matrix dimension per flag (`CI-VALIDATION-MATRIX.md` §4); `request-trace-context`, `outbound-breaker`, `discover-relevance-sort` tests *(prepared)*.

---

## 5. P10

### N4 + N15 — webhook signature
1. **Question.** Introduce a v2 signature that also covers the timestamp and delivery id? Should the sender later use the shared signing function?
2. **Constraints.** Today only the body is signed; the `X-Bridge-Delivery` header is unsigned, so replay checks keyed on it can be bypassed. The sender is unchanged; a parity test is prepared.
3. **Options.** (a) Add `v2` alongside `sha256=` for a transition period, then retire v1. (b) Keep v1; receivers key replay protection on the signature. (c) Switch to v2 at once.
4. **Consequences.** (c) breaks every existing integration. (b) is safe today but leaves the delivery id untrustworthy. (a) is compatible and needs sender and SDK changes.
5. **Recommend (a)**; adopt the shared signer in the sender only after the parity test and the outgoing-webhook suites pass.
6. **Unlocks.** Sender change, bot SDK verifier, developer documentation.
7. **CI.** `webhook-signature.test.ts`, `outgoing-webhook-signature-contract.test.ts` *(prepared)*; all `outgoing-webhook-*` suites; `federation-evidence.yml` as a neighbour control.

### N6, N5, N12 — moderation policy, appeals, route contract
1. **Question.** Thresholds, high-impact label list, providers and consent model (N6); appeal window, reviewer eligibility, restoration, retention and storage (N5); whether the existing moderation routes move to the versioned decision contract (N12).
2. **Constraints.** No model provider exists; rules are labelled as rules; no irreversible automatic action; encrypted content never eligible. The auto-moderation job is on the abuse path (B1 untouched). D7 governs evidence retention.
3. **Options.** (a) Rules-only with human review; no external provider; storage for review and appeal designed after D7. (b) Add a self-hosted model provider with measured error rates. (c) External provider with explicit consent for non-public content.
4. **Consequences.** (c) sends content off the deployment and needs a privacy review; (b) needs a labelled data set and infrastructure; (a) changes nothing about data flow.
5. **Recommend (a) now**, with N12 deferred until the review/appeal storage exists; revisit (b) with measurements.
6. **Unlocks.** A migration and routes for review and appeal; wiring `evaluateModeration` behind the existing per-server AI switch.
7. **CI.** `moderation-provider`, `moderation-rules-provider`, `moderation-review`, `moderation-appeal` tests *(prepared)*; migration rollback gate; route suites; `abuse-lab.yml` as an unchanged control.

### N17 — bot API follow-ups
1. **Question.** Rate-limit `GET /api/bots/me`? Define token expiry and rotation? Bring `server/API_VERSIONING.md` in line with the code?
2. **Constraints.** Three bot write routes are limited, the read is not; no expiry or rotation was found; the code already mounts `/api/v1` as canonical.
3. **Options.** (a) Add the limiter and update the document now; design lifecycle separately. (b) Leave as is. (c) Do all three together.
4. **Consequences.** (b) leaves an unthrottled credential-checking endpoint; (c) couples a one-line change to a design task.
5. **Recommend (a).**
6. **Unlocks.** A small, testable change and an accurate API document.
7. **CI.** Bot route suites and rate-limit suites in `quality-gate.yml`.

### N9 — discovery relevance
1. **Question.** Expose relevance ordering to users, with which weights?
2. **Constraints.** Implemented behind a flag that is off; weights are unmeasured; no moderation hold exists in the schema.
3. **Options.** (a) Keep off until a quality measure and a hold field exist. (b) Enable as an optional sort. (c) Make it the default.
4. **Consequences.** (c) changes what every user sees on unmeasured weights.
5. **Recommend (a).**
6. **Unlocks.** A measurement plan and a schema field for moderation holds.
7. **CI.** `discovery-ranking`, `discover-relevance-sort` tests *(prepared)*; all `discover*` suites.

### N8 — MEDIA-11 application-level mitigation
1. **Question.** May receive-transport recreation be wired?
2. **Constraints.** The detector is unwired by design; its user-visible cost is unmeasured; the preferred fix is the worker upgrade.
3. **Options.** (a) Not until the 3.31.0 evaluation is done. (b) Wire as observe-only diagnostics. (c) Wire with recovery.
4. **Consequences.** (b) and (c) touch the SFU hot path without regression evidence.
5. **Recommend (a).**
6. **Unlocks.** Nothing now; a fallback if the worker fix fails.
7. **CI.** `media-evidence.yml` with the mitigation on and off; `sfu-receive-stall.test.ts` *(prepared)*.

---

## 6. Suggested approval order
1. D2/D1, D12, D13 — define the P7 closure head and criteria.
2. D6, D7, D4, D5, D8–D11, M7–M9 — close the P7 policy rows.
3. MEDIA-11 path.
4. N1 — scope.
5. N11 and N14 remaining parts, N17, N4/N15 — small, testable.
6. N7/N16, N6/N5/N12, N2, N9, N10/N13, N8 — design-level.

Until GitHub access returns, every recommendation above is unverifiable; approval authorises implementation, not acceptance.
