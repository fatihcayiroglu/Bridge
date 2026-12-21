# Pending decisions (2026-11-11)

No approval is assumed anywhere in this pass. §1 restates the existing P7 register (`docs/P7_OWNER_DECISION_REGISTER.md` remains the authority); §2 lists decisions that surfaced during this pass.

## 1. P7 owner decisions D1–D13 and M7–M9
| ID | Already decided | Still undecided | Implementation depends on | Safe preparation done | Remaining blocker |
|---|---|---|---|---|---|
| D1 | The integration line carries the advisory fixes | Merge #413, or let the integration line supersede it | Merge order | None needed | Owner + GitHub |
| D2 | This line is the development base (Option A) | Whether it is the closure candidate; merge order #375 → #495 → #497 | Exact-head CI | None | Owner + GitHub |
| D3 | — | #494 auth-glow (cosmetic; not required) | — | None | Owner |
| D4 | AutoMod matches stored text after control/zero-width stripping | NFKC/homoglyph matching; timed-out members voting/reacting; display-name moderation | Abuse Lab B1 (not to be touched) | **None, deliberately** | Owner |
| D5 | #383 maps each B2 rule to evidence | Answers to #383's open questions | Per question | None | Owner |
| D6 | No client E2EE exists; claims are truthful | Whether P7 requires a cryptosystem | A separately reviewed security project | None; nothing in this pass claims E2EE. `moderationProvider` already refuses encrypted content. | Owner (scope) |
| D7 | Current 085 line: always capture, 90-day scrub, anonymise on erasure | Default on/off, retention days, erasure precedence, legal hold | A new migration if values differ; both 085 variants stay unchanged | None | Owner |
| D8 | Metadata-only export/import exists | Whether that subset is P7's C4 scope | — | None | Owner (scope) |
| D9 | Measured no-partition recommendation | Accept or partition now | P9 schema work | None; no region-aware schema was written | Owner |
| D10 | Server-side expiry is enforced | P2P media-expiry threat-model wording | Documentation | None | Owner |
| D11 | No INFO line today | Keep, or add an identifier-free line | Tests | None | Owner |
| D12 | Emulator/simulator evidence only | Physical devices: P7 gate or release gate | Hardware | None | Owner + devices |
| D13 | Offline reload implemented (#500) | Allow it as implemented | iOS simulator log-privacy step passing | Log redaction exists; the simulator run is deferred | Owner + iOS simulator run |
| M7 | `client_error_events` has no writer | Drop after census, minimise + purge, or keep | Per-deployment census, then a migration | Census script exists (`server/scripts/b3-client-error-events-census.sql`) | Owner; any row deletion needs separate approval |
| M8 | Client Sentry DSN and CSP hosts are configured but unused | Remove, or wire with an approved privacy design | CSP and config tests | None | Owner |
| M9 | DM read receipts always sent | Accept and document, or build a server-side preference | Design, migration, socket contract, UI | None | Owner |
| M2–M6 | — | Native-auth items (only if D12 makes native auth a P7 gate); deepmerge vendoring; account-switch architecture | — | None | Owner |

## 2. New decisions raised by this pass
| ID | Question | Why it could not be settled here | What was done instead |
|---|---|---|---|
| **N1** | **Phase scope.** The P7 contract's frozen P8–P10 scope (transport/SVC/overlay/WASM/gateways; scale/DR/labs; discovery/memory/music/value transfer) differs from this request's P8 (client platforms), P9 (multi-region) and P10 (AI moderation, discovery, external APIs). Which definition governs? | Changing a phase definition is a contract change. | Only foundations compatible with **both** definitions were written; the contract was not edited. |
| **N2** | **DECIDED 2026-12-10: Rust + GPUI target, Electron as temporary rollback ([ADR-0015](../ADR-0015-rust-gpui-desktop-target.md)).** Original entry: **Desktop shell.** The request names Tauri 2. ADR-0014 D2 decides Electron stays and records "no Tauri migration" with a stated reversal criterion. | Implementing Tauri would silently reverse an accepted ADR. | No Tauri code. Both options, the current shell's inventory and a bounded deciding spike are in `DESKTOP-SHELL-DECISION.md`; a host-neutral `DesktopShellPort` was prepared. |
| **N3** | **Phase sequencing.** The contract rule (no P8 work accepted while P7 is open) and the 2026-11-07 strict-sequence ruling versus this request to develop P7–P10 offline. | The two are reconcilable only by the owner. | Read as: offline preparation is authorised; **acceptance is not**. Everything is unaccepted, in an isolated worktree, unwired. |
| **N4** | **Webhook signature v2.** Sign `timestamp` and delivery id (for example `v2=<HMAC(secret, timestamp + "." + deliveryId + "." + body)>`) and keep `sha256=` during a transition? | Wire-format change for existing integrations. | Receiver verifier handles the current format and keys replay protection on the signature. |
| **N5** | **Appeals policy and storage.** Appeal window, who may review, what "overturned" restores, retention, notification, erasure precedence (links to D7). | Policy and schema. | Pure state machine only. |
| **N6** | **Moderation policy.** Thresholds, the high-impact label list, which providers (if any), the consent model for non-public content, where reviewers work. | Policy, vendor and privacy decisions; false-positive rates are unmeasured. | Boundary and types only; no provider. |
| **N7** | **Region model.** One writable region per record? May a replica ever serve another region's data? May a node proxy user data across residency zones (the code refuses)? RPO/RTO targets. | Consistency and legal decisions; needs infrastructure. | `decideRoute` refuses in every uncertain case. |
| **N8** | **MEDIA-11 mitigation.** May the receive-transport recreation (option 3) be wired, with which thresholds, given its user-visible cost? | Unmeasured cost; the preferred fix is the validated worker upgrade. | Decision contract only; not wired. |
| **N9** | **Discovery ranking.** Expose a relevance sort? With which weights, and measured how? | No quality measurement exists. | Scoring function with default weights explicitly labelled unmeasured. Round 2: reachable as `sort=relevance` only with `BRIDGE_DISCOVERY_RELEVANCE=1` (off); the client does not request it. |
| **N10** | **Shared core location.** Create the `packages/bridge-core` workspace now or when the first module moves (plan § 2)? | Workspace registration changes `package.json` and the lockfile. | New platform modules live in `client/staging/bridge-core/platform/`. |
| **N11** | **Enabling the new flags.** `BRIDGE_TRACE_CONTEXT`, `BRIDGE_OUTBOUND_BREAKER`, `BRIDGE_DISCOVERY_RELEVANCE`: who may enable each, in which environment, after which evidence? Should they be documented in `.env.example` and `docs/CONFIGURATION.md`? | Operational policy; the configuration documents are covered by contract tests that could not be run. | All three default off and are documented only in `docs/p7-p10-offline/`. Flag-enabled CI scenarios are sketched in `CI-VALIDATION-MATRIX.md` §4, not applied. |
| **N12** | **Moderation contract for the existing routes.** Should `routes/ai/moderation.ts` and `jobs/autoModeration.ts` move from `safe/score` to the versioned decision contract (`moderationProvider.ts`)? | A response-contract change, and the job is on the abuse path that must not be touched. | Adapter only (`moderationRulesProvider.ts`); callers unchanged. |
| **N13** | **React Native SQLite driver.** Which SQLite package backs `SqlDriver` on React Native, and is SQLCipher required given records are already encrypted envelopes? | Dependency and security choice for the P8 spike. | Driver-neutral backend; no package chosen. |
| **N14** | **Staged client modules.** `client/staging/bridge-core/` holds six unwired modules outside the production source tree (the reachability gate forbids unwired files under `client/js/`). Keep them staged, wire specific ones (with tests), move them to a `packages/bridge-core` workspace, or drop them? Should CI typecheck and lint the staging folder? | The repository's rule is that an unwired module must be a conscious decision. | Staged with a README; `client/tsconfig.staging.json` provided; no CI change. |
| **N15** | **Adopting the shared webhook signer in the sender.** After the parity test and the outgoing-webhook suites pass, should the route call `signWebhookBody`? | It is the live signing path for every integration. | Reverted to the original in round 3; parity test prepared. |
| **N16** | **Regional configuration strictness.** When a consumer of the regional configuration is introduced, should an invalid set become fatal at startup? | Today nothing consumes it, so it only warns. | Advisory check. |
| **N17** | **Bot API follow-ups** from `PUBLIC-API-AUTHORIZATION-REVIEW.md`: rate-limit `GET /api/bots/me`? Token expiry and rotation policy? Update `server/API_VERSIONING.md` to match the code? | Rate-limit behaviour and API contracts are pinned by suites that could not be run; lifecycle is policy. | Review document only; no code changed. |
| **N18** | **Abandoned chess seat.** When a seated player leaves the voice room for good, the game keeps both seats for the 4 h TTL and the remaining player cannot start a new game. Should departure forfeit the seat (timeout/resign), free only that colour after N minutes, or keep the seat so a short reconnect can resume? | Product rule: a network blip must not lose a game, but an abandoned seat must not lock the channel. Requires an owner-chosen window. | Authorization defect closed separately (`CHESS-VOICE-ROOM-GUARD-20261122.md`): a socket outside `voice:<channelId>` can no longer mutate the game. Seat lifecycle left unchanged. |

## 3. Directions given by the owner on 2026-11-11 (recorded as stated; nothing else is approved)
| Direction | Effect on the rows above |
|---|---|
| P8–P10 offline preparation is permitted while P7 remains open, but no phase may be accepted or released without its required verification. | **N3 is settled.** N1 (which scope governs) stays open. |
| Unverified staged client modules must remain isolated until compatibility and regression evidence is available. | **N14's main question is settled** (keep staged). Still open: whether CI typechecks/lints the staging folder; workspace location (N10). |
| All experimental feature flags remain disabled by default and require verified evidence plus explicit authorisation before activation. | **N11's main question is settled.** Still open: who authorises, operator documentation, flag-enabled CI jobs. |
Every other decision (D1, D2, D4–D13, M7–M9, MEDIA-11, N1, N2, N4–N10, N12, N13, N15–N18) is unresolved. Options, consequences and recommendations: `OWNER-DECISION-REPORT.md`.
