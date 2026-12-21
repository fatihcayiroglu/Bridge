# P8 status — offline pass of 2026-11-11

**P8 is not started as an accepted phase.** The P7 contract's rule "no P8 implementation accepted while a P7 gate is open" still holds: the modules below are unaccepted preparation in an isolated worktree. Two scope conflicts are recorded in `ARCHITECTURE-DECISIONS-PENDING.md` (N1, N2) and were **not** resolved by implementation.

Governing documents: `docs/ADR-0014-cross-platform-client-architecture.md` (Svelte 5 web, **Electron** desktop, React Native mobile, shared TypeScript core) and `docs/P8_CLIENT_READINESS_PLAN.md`.

## 1. Implemented in this pass
All three live in `client/staging/bridge-core/platform/` (moved there in round 3, §6): plain TypeScript, no `window`/`document`/`navigator`, no Svelte or React import, so they satisfy the plan's rules for modules that later move to `packages/bridge-core`.

| Task | Files | What it gives | Status |
|---|---|---|---|
| Platform capability contract | `capabilities.ts`, `client/tests/platform-capabilities.test.ts` | One typed question, "can this platform do X?", for web / Electron / Capacitor / React Native. Three states; `unknown` (probe threw or timed out) is never treated as available, so hardware key storage or an encrypted database is never assumed. | `IMPLEMENTED_UNVERIFIED` |
| Cancellation-safe native call | `native-operation.ts`, `client/tests/platform-native-operation.test.ts` | Time limit and `AbortSignal` for Keychain/SQLite/IPC/Turbo Module calls; a reply that arrives after cancellation is handed to a cleanup hook and never returned; replies are validated; errors are a closed code set and do not copy native messages. | `IMPLEMENTED_UNVERIFIED` |
| Native feature flags with rollback | `feature-flags.ts`, `client/tests/platform-feature-flags.test.ts` | Five off-by-default flags for the native replacements, each with required capabilities and a named fallback. Order: kill switch > missing capability > remote boolean > default off. Malformed configuration can only leave a flag off. | `IMPLEMENTED_UNVERIFIED` |

Dependencies: none added. Compatibility: no existing client file imports these modules; the Capacitor and Electron clients are untouched and Capacitor is not removed.

## 2. Already present (not duplicated)
| Request item | Where |
|---|---|
| Deep-link parsing and routing | `client/js/core/native-deeplink.ts` (`parseNativeDeepLink`), `client/js/core/desktop-deeplink.ts` (`parseDesktopDeepLink`) |
| Local-first persistence adapters with injected backend and key provider | `client/js/core/local-first/store.ts` (`LocalFirstRecordBackend`, `LocalFirstKeyProvider`), `indexeddb.ts`, `ios-crypto.ts` |
| Session lifecycle and refresh | `client/js/core/session-authority.ts`, `refresh-coordinator.ts`, `auth-compat.ts` |
| Native push and installation identity | `client/js/core/native-push.ts`, `push-installation.ts` |
| Desktop update interface | `client/js/core/desktop-updater.ts`, `docs/DESKTOP_AUTO_UPDATE.md` |
| iOS native key vault (CryptoKit/Keychain) | `mobile/plugins/local-first-crypto/` |

## 3. Not implemented, with the reason
| Request item | State | Reason |
|---|---|---|
| Tauri 2 desktop integration | `NOT_IMPLEMENTED` — `BLOCKED_BY_OWNER_DECISION` (N2) | ADR-0014 D2 decides **Electron stays** and records "no Tauri migration" with its reason (system WebViews differ in WebRTC and capture support). Implementing Tauri would silently reverse an accepted decision. Both options are laid out in `DESKTOP-SHELL-DECISION.md`. |
| React Native app, Fabric/JSI modules, Kotlin/Swift native modules | `NOT_IMPLEMENTED` — `BLOCKED` | No React Native project exists on this base (`apps/mobile` lives on unmerged `codex/p8-*` branches). Creating one needs new dependencies (forbidden here) and cannot be built or run without the toolchains. Only the platform-neutral contracts above were written. |
| `packages/bridge-core` workspace | `NOT_IMPLEMENTED` | Registering a workspace changes `package.json` and the lockfile. The plan creates it "when the first module moves"; the new modules sit in `client/staging/bridge-core/platform/` until then. |
| Extraction of message state, loader, socket manager, SFU signaling (plan steps 3–6) | `NOT_IMPLEMENTED` — `BLOCKED_BY_TESTS` | Each step must leave behaviour unchanged and is gated by existing suites and acceptance journeys, which cannot run here. Refactoring 600–1,700-line modules without their tests is the "blind rewrite" the request forbids. |
| Svelte 5 component, accessibility and keyboard changes | `NOT_IMPLEMENTED` — `BLOCKED_BY_TESTS` | The client coverage thresholds (94/90/93/95) and the a11y checks need the suites to run. |
| Storage migrations, versioned envelopes | `NOT_IMPLEMENTED` | No format change was introduced, so there is nothing to migrate. Existing envelope versioning stays as is. |

## 4. Acceptance still required (all unverified)
Real-device acceptance on Android and iOS for authentication, delivery and ack identity, offline queue and reload, notifications, deep links, account separation, media permissions and calls (the plan's § 3 list); Electron and browser matrices; platform parity before any Capacitor retirement. None of this was attempted.

**P8 is not declared complete; no platform parity is claimed.**

## 5. Round 2 (2026-11-11, integration pass)
*Path note: in round 2 these files were created under `client/js/core/platform/` and `client/js/core/local-first/`. Round 3 moved them to `client/staging/bridge-core/` (§6); the table below shows their current paths.*

| Task | Files | What it gives | Status |
|---|---|---|---|
| SQLite record backend for the existing local-first store (the React Native persistence adapter) | `client/staging/bridge-core/offline/sqlite-record-backend.ts`, `client/tests/local-first-sqlite-record-backend.test.ts` | Implements the existing `LocalFirstRecordBackend` interface, so `EncryptedLocalStore` (encryption, namespaces, mutation guards) is reused unchanged. The SQLite library is injected through a one-method `SqlDriver`; no package is chosen or added. Stores the encrypted envelope only; refuses an empty prefix; a corrupt row is an error. | `IMPLEMENTED_UNVERIFIED`. Nothing constructs it. **The SQL has never run on a real SQLite engine**; the test uses an in-memory driver double. |
| Capability adapter for today's clients | `client/staging/bridge-core/platform/browser-adapter.ts`, `client/tests/platform-browser-adapter.test.ts` | Real probes for browser, Electron and Capacitor, built from the markers the client already uses (`window.Capacitor`, `electronBridge`, `bridgeUpdater`) and the same iOS key-vault condition as `local-first/ios-crypto.ts`. Claims nothing that has no implementation (call integration, background audio, biometrics). | `IMPLEMENTED_UNVERIFIED`. Nothing calls it. |
| Desktop shell port with the Electron implementation | `client/staging/bridge-core/platform/desktop-shell.ts`, `client/tests/platform-desktop-shell.test.ts` | The complete desktop surface the client uses (8 calls) as one interface, wrapped over the existing preload API. Neutral between Electron and Tauri. | `IMPLEMENTED_UNVERIFIED`. `desktop-deeplink.ts` and `desktop-updater.ts` still read the globals directly. |
| Electron-versus-Tauri decision material | `DESKTOP-SHELL-DECISION.md` | Inventory of the current shell read from source, both options with their costs and required evidence, and a bounded spike that would settle it. | Document only. No Tauri code. |

**Still standalone in P8:** every module in `client/staging/bridge-core/platform/` and the SQLite backend. Why they were not connected:
- The modules that would consume them (`desktop-updater.ts`, `desktop-deeplink.ts`, `native-push.ts`, `local-first/indexeddb.ts`) have dedicated suites and the client runs under 94/90/93/95 coverage thresholds. Re-routing them changes mocked call shapes in those suites; that cannot be validated without running them.
- The feature flags have no configuration source, and inventing one (a query string, `localStorage`) would create a user-settable switch for security-relevant features.
- React Native itself: no project exists on this base, no React Native package is installed, and none may be added. The SQLite backend and the capability/native-call contracts are the parts that could be written against existing interfaces alone.

## 6. Round 3 (2026-11-11, hardening)
- **Staging move (required by an existing gate).** `client/tests/production-reachability-guard.test.ts` requires every source file under `client/js/` to be reachable from a production entry point. The six P8 modules are not wired, so they would have failed it. They now live in `client/staging/bridge-core/` (`platform/` and `offline/`), outside the production source tree, with a README that says so. The gate's scanner reports 0 unwired files (static run; the test was not executed).
  - Consequence: staged files are outside the client coverage include, lint target and repository tsconfigs. `client/tsconfig.staging.json` typechecks them (0 errors here); no CI job runs it yet (N14).
- **Flag lifecycle:** `reconcileFlagUpdate` — a flag may turn off at any moment (rollback), but may turn on only at the next start, and a rollback is sticky until restart. Prevents swapping a storage, key or push implementation under live state.
- **Reviewed, no change needed:**
  - *SQLite transaction boundaries.* Every operation of `LocalFirstRecordBackend` is a single statement, which SQLite executes atomically; `clearPrefix` is one `DELETE`. No multi-statement operation exists, so no explicit transaction is required. The mutation guard is checked with no `await` between the check and issuing the statement. A future batch operation would need `SqlDriver` to gain a transaction method.
  - *Native-operation cancellation and errors.* Late replies are released, never returned; native messages are not copied into thrown errors; a synchronously throwing bridge is a `native_failure`.
  - *Electron adapter completeness.* `DesktopShellPort` covers all 8 calls the client makes on `electronBridge` and `bridgeUpdater`. The connect window's `bridgeConnect` (2 calls) is used only by that window's own page and is intentionally outside the port.
- **Still not done, and not claimed:** any React Native integration (no native project exists), a permissions port beyond the capability contract, wiring of any staged module.
- **ADR-0014 unchanged:** Electron remains; no Tauri code.
