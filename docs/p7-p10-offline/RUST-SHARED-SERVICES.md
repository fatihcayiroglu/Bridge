# Rust shared services for Bridge (shell-independent core)

Status: **started — additive, not wired into any shipping client** (2026-12-02).
Code: `rust/` (Cargo workspace, crate `bridge-core`). Evidence:
`.evren-handoff/codex-20261122/continuation/evren-takeover/rust-core-{vectors,tests,negative-controls}-20261201.log` (UTC date stamp).

Electron stays the production shell. This document picks which client
services can move into a Rust core that **any** desktop shell can use (Electron
today, possibly Rust + GPUI later), records what was ported first, and how a
shell would call it.

---

## 1. What "shell-independent" means here

A service qualifies when it has no DOM, Svelte, socket or window dependency
and talks to its environment only through narrow interfaces (a record
backend, a key provider, a clock). The P7 local-first code was written that
way on purpose: `store.ts` takes a `LocalFirstRecordBackend`, the iOS port
already swaps the key provider for a native cipher, and
`client/staging/bridge-core/offline/sqlite-record-backend.ts` is a second
physical backend. The split between **pure decision modules** and
**runtimes** (`*-runtime.ts`, which own timers, registries and the browser
store) is the seam a Rust core can take over.

## 2. Inventory

Effort: S ≤ 1 day, M 2–4 days, L ≥ 1 week (for a behaviour-equivalent port
with interop vectors). Risk is the risk of *behaviour drift* or of a
*security regression* if the port is wrong.

| # | Service | JS location | Existing tests | Shell-independent? | Effort | Risk | Status |
|---|---------|-------------|----------------|--------------------|--------|------|--------|
| 1 | AES-256-GCM v1 envelope, AAD scope binding, base64 rules, `localDigestHex` | `client/js/core/local-first/crypto.ts` | `client/tests/local-first-crypto.test.ts` | yes (Web Crypto only) | S | **High** (format break = data loss; scope bug = cross-account read) | **Ported** |
| 2 | Encrypted record store: ids, scopes, record shape, CAS update loop, mutation guards, erasure guard, wipe order | `local-first/store.ts`, `erased-accounts.ts` | `local-first-store.test.ts`, `local-first-account-erasure.test.ts` | yes (backend/key provider are interfaces) | M | High | **Ported** (erasure *persistence* left to the shell) |
| 3 | Physical backends: IndexedDB (browser), SQLite (staged) | `local-first/indexeddb.ts`, `client/staging/bridge-core/offline/sqlite-record-backend.ts` | `local-first-indexeddb.test.ts`, `local-first-sqlite-record-backend.test.ts` (fake driver only) | IndexedDB: no (browser API). SQLite: yes | S (SQLite) | Medium | **SQLite ported** (same schema/SQL, real engine) |
| 4 | Key providers: IndexedDB non-extractable `CryptoKey`, iOS Keychain cipher | `indexeddb.ts`, `ios-crypto.ts` | `local-first-indexeddb.test.ts`, `local-first-ios-crypto.test.ts` | interfaces yes, implementations are per-OS | M per OS | **High** | Interface ported (`KeyProvider`, `LocalCipher`); OS keystores **deferred** |
| 5 | Encrypted canonical send outbox (validation, ordering, change merge, restart replay, legacy migration) | `local-first/outbox.ts` (+ types in `core/outbox-store.ts`) | `local-first-outbox.test.ts`, `local-first-outbox-migration.test.ts` | yes | M | High (lost or duplicated sends) | **Ported** |
| 6 | Encrypted operation log (edit/delete/reaction desired state, supersession, transitions, compaction) | `local-first/operation-log.ts` | `local-first-operation-log.test.ts`, `local-first-operation-log-validation.test.ts` | yes | M | High (wrong supersession = lost edits) | **Ported** |
| 7 | Channel reconciliation decision (purge local copies of de-listed channels) | `local-first/channel-reconcile.ts` (`staleLocalChannels`) | `local-first-channel-reconcile.test.ts` | decision yes; runtime deps no | S | Medium (privacy: stale copies kept) | **Ported** (decision + deps trait) |
| 8 | Draft repository + legacy migration | `local-first/drafts.ts` | `local-first-drafts.test.ts`, `local-first-drafts-validation.test.ts` | yes | S–M | Medium | Deferred (next) |
| 9 | History cache (bounded, server-confirmed snapshots) | `local-first/history.ts` | `local-first-history*.test.ts` | yes | M | Medium | Deferred |
| 10 | Offline search over the encrypted cache (no plaintext index) | `local-first/local-search.ts` | `local-first-search.test.ts` | yes (but uses JS string/Intl semantics heavily) | M | Medium (result drift) | Deferred |
| 11 | Offline session grant bound to token digest | `local-first/offline-session.ts` | `local-first-offline-session.node.test.mjs`, `auth-compat-offline-reload.test.ts` | mostly (grant logic) | M | **High** (auth bypass if wrong) | Deferred — needs threat review first |
| 12 | Navigation cache, account erasure sweep | `navigation-cache.ts`, `account-erasure.ts` | `navigation-durability.test.ts`, `local-first-account-erasure.test.ts` | yes | S each | Medium | Deferred |
| 13 | Runtimes: outbox/draft/history/operation runtimes, `message-operation-sync.ts` (ACK timers, socket emit, `BridgeRegistry`) | `local-first/*-runtime.ts`, `message-operation-sync.ts` | `*-runtime*.test.ts`, `local-first-message-operation-*.test.ts` | **no** — own UI timing, socket and registry | L | High | Stay in the shell for now (see §5) |
| 14 | Socket protocol contract types | `server/socket/contracts.ts` | server type-check | yes (types only) | M | Low | Deferred — generate, don't hand-port |
| 15 | REST API contract | `server/generated/openapi.json` | server tests | yes | S (codegen) | Low | Deferred — generate Rust types from OpenAPI when a Rust client needs them |

## 3. What was ported (this change)

Crate `rust/bridge-core` (synchronous API, `Send + Sync`, `unsafe` forbidden):

| Rust module | Ports | Notes |
|---|---|---|
| `crypto` | `crypto.ts` | Same envelope `{"v":1,"alg":"AES-GCM","iv","ct"}`, same AAD `bridge-local-first:v1:<scope>`, same size caps, same strict-then-forgiving base64 (`atob` accepts non-zero trailing bits — vector `non-canonical-trailing-bits`). `LocalKey` has no byte getter, redacted `Debug`, zeroized on drop. |
| `record` | ids/scopes/record shape in `store.ts` | `encodeURIComponent` and UTF-16 length limits reproduced. |
| `store` | `EncryptedLocalStore`, memory backend/key provider, erasure guard | `RecordBackend`, `KeyProvider`, `LocalCipher`, `ErasureRegistry`, `Clock` traits. CAS loop with 8 attempts, guard re-checked before the physical write, records deleted before the key on wipe. |
| `sqlite` (feature) | staged `sqlite-record-backend.ts` | Identical `CREATE TABLE` / statements; adds `compare_and_swap` in an `IMMEDIATE` transaction so the outbox works on SQLite. **First time these statements ran on a real SQLite engine** (the TS suite uses a fake driver). |
| `outbox` | `outbox.ts` | Entries kept as ordered JSON objects so unknown fields and `JSON.stringify`-equality semantics survive. |
| `oplog` | `operation-log.ts` | Reproduces `String(x)`/`Number(x)` coercion, ECMAScript `trim`, safe-integer checks, `localeCompare` ordering. |
| `reconcile` | `staleLocalChannels` / `reconcileLocalChannels` | UTF-16 default sort for the result arrays. |
| `jscompat` | — | The JS semantics above in one place, each pinned by vectors. |

### Interop proof

- `rust/interop/gen-vectors.mjs` imports the **production** modules from
  `client/js/core/local-first/` unchanged (Node 24 `--experimental-transform-types`;
  `staleLocalChannels` is evaluated from its source text because the module's
  imports pull in browser runtimes). It records SHA-256 of every source file in
  `vectors/manifest.json`. IVs come from a counter and `Date.now` is fixed, so
  results are deterministic; the AES-GCM primitive is real Web Crypto.
- Rust consumes the vectors (`src/interop_tests.rs`): 15 encrypt vectors
  (incl. 100 KB, 1024-byte AAD boundary) match **byte for byte**; 16 decrypt
  vectors match outcome and error; JSON plaintext bytes equal `JSON.stringify`
  (incl. `1e+21`, `1.5e-7`, control characters, U+2028); 88 record id/scope rows;
  60 outbox validation verdicts; change-merge and `localeCompare` order;
  a 26-step outbox scenario and a 29-step operation-log scenario where every
  **stored record, ciphertext included, is identical** after every step; 72
  operation normalisation cases (coercions, trims, surrogate edge cases); 4
  reconcile cases.
- Reverse direction: a cargo test writes records produced by the Rust
  production path (random IVs) and `rust/interop/verify-rust-output.mjs` opens
  them with the JS repository/log classes — 11 checks, including scope binding.
- Negative controls (`rust/scripts/negative-controls.sh`): a flipped
  ciphertext byte, envelopes swapped between records, a tampered JS ciphertext
  vector and a tampered outbox decision each make the corresponding check fail.

### Known, tested divergences

1. **Lone surrogates.** JS can truncate `lastError` (or other text) inside a
   surrogate pair and `JSON.stringify` then writes an escape such as `\ud83d`.
   A Rust `String` cannot hold that: Rust reads the escape as U+FFFD
   (`jscompat::replace_lone_surrogate_escapes`) and truncates to U+FFFD itself,
   so both directions stay readable; the only effect is that one unpaired
   code unit becomes U+FFFD. Without this, Rust would have reported such a
   JS-written record as corrupt — the vectors caught it.
2. **`localeCompare` is locale dependent in JS.** The outbox and op-log use it
   as an ordering tie-break, so on a device whose default locale has different
   collation (e.g. Turkish casing of `i/İ/ı`) two JS clients could order equal
   timestamps differently. Rust uses ICU root collation (= Node/Electron
   `en-*`). Worth fixing in JS too (pass an explicit locale or compare code units).
3. JSON nesting depth: serde_json stops at 128 levels; JS has no fixed limit.
   Not reachable with the validated shapes.

Measured: 46 tests, **98.03 % line coverage** (`cargo llvm-cov`, all features,
`interop_tests.rs` excluded from the denominator; in-file unit-test modules are
counted, as llvm-cov cannot exclude `#[cfg(test)]` blocks), `cargo clippy
--all-targets --all-features -D warnings` and `cargo fmt --check` clean.
Run everything with `bash rust/scripts/check.sh` inside WSL.

## 4. Recommended order

1. **Done:** crypto envelope → record store (+SQLite) → outbox → op-log → reconcile decision.
2. Drafts repository (`drafts.ts`) — small, same store, finishes the "everything a user typed is durable" set.
3. Per-OS key providers behind `KeyProvider`/`LocalCipher`: Windows DPAPI /
   CNG (current-user, non-roaming), macOS Keychain (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`),
   Linux libsecret with explicit "non-durable" fallback. Needs a security review before use.
4. History cache + local search (one unit; search reads only the history cache).
5. Offline session grant — only after a threat-model review: this is an
   authentication decision, not a storage one.
6. Contract types generated from `server/socket/contracts.ts` and
   `server/generated/openapi.json` (codegen, not hand ports), when a Rust
   network client exists.
7. Runtimes (timers, ACK tracking) last, and only for a GPUI shell; under
   Electron they stay in TypeScript (§5).

## 5. How shells would call the core

### 5.1 GPUI (Rust shell) — direct crate dependency

`bridge-core` is a normal dependency. The shell runs store calls on GPUI's
background executor (the API is synchronous and `Send + Sync`), owns a
`SqliteRecordBackend` file under the per-user app-data directory, and
supplies the OS keystore `KeyProvider`. No IPC, no serialisation, one
process: the trust boundary is the process itself.

### 5.2 Electron — two options

Constraint from the current shell: renderers run with `sandbox: true`,
`contextIsolation: true`, `nodeIntegration: false` (`electron/main.ts`), so
**no native code can load in the renderer**. Either way the core lives in a
privileged process and the renderer reaches it through the existing
`contextBridge`/IPC layer (`electron/ipcSecurity.ts`).

**Option A — N-API addon (napi-rs) loaded in the main process or a
`utilityProcess`.** A thin `bridge-core-node` crate exposes coarse calls
(`outbox.put(entry)`, `oplog.enqueue(op)`, …) returning JSON; heavy calls run
on the libuv thread pool (`AsyncTask`).
- Pros: no extra executable, lowest latency, Electron's own process
  lifecycle.
- Cons: a crash in Rust takes down the hosting process (prefer
  `utilityProcess` over main); the `.node` binary must be built per Electron
  ABI and **code-signed** like the app (Smart App Control / Gatekeeper treat it
  as native code); napi-rs adds `unsafe` FFI glue outside this crate.

**Option B — sidecar process over local IPC.** A signed `bridge-core-daemon`
started by the main process, speaking length-prefixed JSON (or protobuf) over a
Windows named pipe / Unix domain socket.
- Pros: crash isolation, can be shared by a future GPUI shell unchanged,
  independent release.
- Cons: a second process to sign, update and supervise; every value is
  serialised; **a new local attack surface** (below).

Recommendation: **A in a `utilityProcess`** for Electron. It keeps decrypted
data inside processes Electron already isolates, needs no new listening
endpoint, and the same crate is linked directly by GPUI. Choose B only if
several shells must share one store concurrently.

## 6. Security implications

| Concern | GPUI direct | Electron N-API | Electron sidecar |
|---|---|---|---|
| Where plaintext exists | shell process | main/utility process + whatever the renderer is sent | daemon + main + renderer |
| New attack surface | none | native addon loaded into a privileged process | local IPC endpoint; any same-user process can try to connect |
| Required controls | keystore-backed key; app-data ACLs | addon signed with the app; load only from the app bundle path; IPC allow-list per channel (`ipcSecurity.ts`); never expose generic "get record" to the renderer | pipe/socket ACL to the current user SID / mode 0600; per-launch random token handed over an inherited handle (not argv/env); peer-credential check (`GetNamedPipeClientProcessId` / `SO_PEERCRED`) against the parent PID; message size limits; no network listener |
| Crash blast radius | whole app | main (or only the utility process) | daemon only |
| Key exposure | `LocalKey` never leaves the process; no byte getter | same, inside the addon | same, inside the daemon |
| Update / signing | one binary | `.node` must be signed and ABI-matched | second signed binary |

Unchanged by any option (same as the JS design, stated in `indexeddb.ts`):
this is **at-rest protection for a device-local cache, not E2EE**. A
compromised renderer (XSS) can still ask for whatever the IPC surface
exposes, and an OS-level attacker running as the user can use the keystore.
The Rust port therefore must keep the API **coarse and purpose-specific**
(e.g. "list outbox for the signed-in account") rather than a raw record
interface. The scope binding (AAD = user + namespace + record) is preserved
bit-for-bit, so moving ciphertext between accounts/records still fails, and
the erasure guard still blocks writes after account deletion — but the
*persistence* of erasure marks (localStorage in JS) becomes the shell's job.

## 7. Not done / deferred, and why

- **Not wired into Electron or the web client** — by instruction; production
  stays on IndexedDB. No data migration exists or is needed yet.
- OS keystore providers — need per-OS code and a security review (item 3).
- Drafts, history, search, offline session, navigation cache, account-erasure
  sweep — next in order; same pattern (vectors from the production module).
- napi-rs binding / sidecar — design only; building either adds a native
  artefact that must be signed, which this change does not do.
- Contract types — should be generated from the server's sources, not hand-ported.
- A JS-side fix for the locale-dependent `localeCompare` tie-break (§3) is a
  `client/` change owned by other sessions; recorded here as a finding.
- Finding for the staged TS `SqliteRecordBackend`: it has no `compareAndSwap`,
  so `EncryptedLocalStore.updateJson` — and therefore the whole outbox
  repository — would throw on it. The Rust backend adds CAS; the TS one needs
  the same before P8 uses it.

## 8. Reproduce

The December 2 continuation adds typed encrypted draft and cached-channel-history repositories. Draft saves, scoped deletion, expiry, and legacy-record migration use conditional writes. History loads preserve the browser ordering and deduplication rules, and merge, tombstone and clear operations use compare-and-swap. The new repositories use the existing AES-GCM records and shared storage interfaces. This work is callable from Rust clients.

Production JS generated 22 draft and 23 history fixtures. The Rust checks validated both sets, including the encrypted wire representation, and JS completed 18 reverse reads and checks on Rust output. The WSL gate passed formatting, Clippy with warnings denied, 53 default-feature tests and 56 all-feature tests. Six tampered controls failed the intended assertions. LLVM coverage was 97.69% of measured lines overall, 94.18% for `drafts.rs` and 96.62% for `history.rs`. Branch coverage requires instrumentation unavailable in the installed stable toolchain and remains unmeasured. [Rust verification evidence](../../.evren-handoff/codex-20261122/continuation/evren-takeover/rust-repositories-20261202/)

Electron and GPUI have yet to adopt these repositories. Session authority, a reviewed client IPC protocol and end-to-end cancellation across the shell boundary are still open.

Inside WSL (`BridgeP7-Acceptance-20261115`; Windows Smart App Control blocks
locally built executables on the host):

```
bash rust/scripts/gen-vectors.sh   # regenerate vectors from client/js/core/local-first
bash rust/scripts/check.sh         # fmt, clippy, tests, reverse interop, coverage gate 90 %
```

### Post-H shared-service verification

The workspace now includes typed protocol validation, operation sync, a session-scoped service dispatcher, and a bounded Unix-socket sidecar. The sidecar receives launch credentials through stdin and creates a private socket directory. GPUI continues to use the shared draft repository, with an ephemeral key and in-memory records. Windows and Linux durable OS-backed key storage, erasure persistence and Electron transport wiring remain open.

Local search, deterministic UTF-16 outbox and operation ordering, and repaired UTF-16 error text use fixtures generated from production JavaScript. The operation-sync lifecycle keeps already-admitted work tied to its captured account and drains it before erasure. The TypeScript SQLite adapter issues a single conditional insert, update or delete per compare-and-swap and has a two-connection SQLite regression.

The stable compiler supports line coverage. The isolated D: installation of nightly-2026-12-01 exposes branch instrumentation, with a separate branch gate and report. Branch coverage is recorded only when that run yields a real branch denominator. [Rust coverage instrumentation](https://doc.rust-lang.org/stable/unstable-book/compiler-flags/coverage-options.html) · [Rust workstream](../../.evren-handoff/codex-20261122/continuation/WORKSTREAM-C.md)

## 9. December 3 continuation (workstream C): IPC/2, device lifecycle, erased-key fix

### 9.1 Sidecar transport `BRIDGE-IPC/2` (for the Node client in Electron main)

The sidecar no longer depends on a peer-credential check (`SO_PEERCRED` /
`GetNamedPipeClientProcessId`, §6). Each connection now starts with a cryptographic
handshake keyed by the per-launch capability token:

```text
raw frame   = u32 length ‖ payload[length]              (big-endian)
hello (c→s) = raw("BRIDGE-IPC/2" ‖ client_nonce[32])
reply (s→c) = raw(server_nonce[32] ‖ proof[32])
derive(label) = HMAC-SHA256(token, label ‖ 0x00 ‖ u32 32 ‖ client_nonce ‖ u32 32 ‖ server_nonce)
proof   = derive("bridge-ipc/2 server-proof")
c2s/s2c = derive("bridge-ipc/2 c2s") / derive("bridge-ipc/2 s2c")
data    = raw(u64 seq ‖ body ‖ HMAC(dir_key, u64 seq ‖ body))
```

- **Mutual proof.** The server proves it holds the token with `proof`. The
  client proves it with the tag on its first data frame. The token is never
  sent during the handshake. The JSON envelope still carries it, and
  `CoreService` checks it again.
- **Sequence numbers.** Requests use seq 1, 2, 3 and so on. Each response
  repeats its request's seq.
- **Tampering closes the connection.** If a frame is forged, altered, replayed,
  reordered, truncated or reflected back, the connection closes before the body
  is parsed.
- **Errors (deliberately coarse).**
  - The client returns `PermissionDenied` when the proof is wrong.
  - The server closes the connection on a bad tag (`IPC frame authentication
    failed`), a bad sequence (`… out of sequence`) or a short frame (`… too short`).
- **Bounds (`Limits::default`).**
  - Handshake: 5 s.
  - Each frame: 10 s from its first byte.
  - Idle gap between frames: 30 s.
  - Request body: `MAX_REQUEST_BYTES`. Response body: 16 × that.
  - Concurrent connections: at most 4.
  - An over-limit length prefix is refused before anything is allocated.
- **Zeroization.** Frame bodies, derived keys and HMAC pads are zeroized when
  dropped. `CapabilityToken` zeroizes itself on drop. `verify` computes the
  expected hex digits on the fly, so no copy of the secret stays in a heap string.
- **HMAC implementation.** HMAC-SHA256 (`crypto::hmac_sha256`) is built on the
  existing `sha2` dependency and tested against RFC 4231 cases 1, 2, 3, 6 and 7.
  No new crate was added, so D's `--locked` Cargo.lock still builds.
- **Process tests.** `bridge-core-sidecar/tests/launch.rs` spawns the binary and
  checks the following:
  - Malformed launch lines exit 2 and never echo the token or key.
  - A planted `runDir` is refused.
  - A stranger's token cannot complete the handshake.
  - A forged JSON token is rejected.
  - The database holds no plaintext.
  - The sidecar exits when the parent closes stdin.
- **Node client (owned by B).** The Node client in Electron main has to
  implement the same three steps: the hello, the proof check with
  `crypto.timingSafeEqual`, and sealing/opening frames with HMAC. The Unix
  socket is the only transport implemented so far. A Windows named-pipe
  listener is still open.

### 9.2 Device lifecycle and persistent erasure (`bridge_core::device`, feature `sqlite`)

- **`SqliteErasureRegistry`.** It stores erasure marks in the
  `local_first_erased_accounts` table. It follows the "mark first, delete
  second" order from `account-erasure.ts`: the in-memory mark is set before
  the SQLite write, so a write that fails still fences the running process.
  *Changed in §9.9:* there is no longer a 64-entry cap. A pending mark keeps
  the raw account ID until its wipe finishes; then SQLite atomically replaces
  it with a permanent HMAC fingerprint under a per-database salt, so a
  completed erasure is never forgotten and the raw ID is not kept. A missing
  or ambiguous salt next to completed fingerprints fails closed (`Corruption`).
- **`LocalDevice::open(db, keys)`.**
  - Refuses a non-durable `KeyProvider`.
  - On startup, sweeps every account that is marked but not yet wiped: it clears
    the records, then deletes the key.
  - `open_with_os_keystore` wires up the OS keystore provider.
- **`LocalDevice::account(user)`.** Returns an encrypted store and refuses
  erased or invalid accounts.
- **`LocalDevice::erase_session(&CoreService)`.**
  1. Marks the account.
  2. Ends the service session.
  3. Sweeps the account.

  It returns `ErasureOutcome { erased, mark_persisted }`, so the shell can tell
  "wiped" apart from "fenced in memory only; retry on next start".

GPUI Drafts (D) can switch from the ephemeral key to `LocalDevice` now.

### 9.3 Bug fixed: an erased account got a fresh key

`EncryptedLocalStore::encrypt` called `KeyProvider::get_or_create` without
checking erasure. A `put_json` that came in late after an erasure therefore
created a new key in the OS keystore for the erased account. The write itself
was still dropped. The fix refuses erased accounts before the key is fetched.

- RED: `rust-erased-key-RED-20261203.log`, assertion "no key was re-created".
- GREEN: `rust-erased-key-GREEN-20261203.log`.
- A store test covers erasure that races with the key fetch.

### 9.4 Windows Credential Manager: LOCAL_MACHINE via `rust/win-cred-local` (compiled only)

**Finding (earlier pass).** keyring 3.6.3 `windows.rs` hard-codes
`CRED_PERSIST_ENTERPRISE`. On a domain machine with a roaming profile, the
DPAPI-protected cache key would roam off the device. The coordinator rejected
ENTERPRISE.

**Fix.** The Windows `os` provider no longer uses keyring. It calls the new
crate `rust/win-cred-local`. That crate is the **only** place in `rust/` that
contains `unsafe`.

- **Lints.** The crate root is `deny(unsafe_code)` and `deny(unsafe_op_in_unsafe_fn)`,
  plus clippy `undocumented_unsafe_blocks` and `multiple_unsafe_ops_per_block`.
  Every other crate keeps the workspace `forbid(unsafe_code)`.
- **The unsafe code.** It is confined to one `#[cfg(windows)] mod sys` with six
  blocks: `CredWriteW`, `CredReadW`, the read of the returned `CREDENTIALW`, the
  blob slice, `CredFree` (in `Drop`), and `CredDeleteW`. Each block is a single
  operation with a `// SAFETY:` comment.
- **Public API.** It is safe: `write`, `read` (returns `Zeroizing`) and `delete`.
  Empty names, names with interior NUL, over-long names, and blobs over 2560
  bytes are refused before any platform call.
- **Persistence.** It writes `CRED_TYPE_GENERIC` with `CRED_PERSIST_LOCAL_MACHINE`.
  A test pins this value as 2, not 3 (ENTERPRISE), and on Windows a `const` assert
  checks it against `windows-sys`.
- **Errors.** Win32 errors map to fixed text only: access denied/locked, no
  logon session, invalid name, platform failure, unsupported. bridge-core turns
  every one into `Backend`. There is no plaintext fallback; on non-Windows
  hosts the crate fails closed (`Unsupported`).
- **Linux.** It still uses keyring Secret Service, which is unchanged.

**Verification.** All results are recorded in
`evren-takeover/rust-slice-win-cred-local-20261203.log`.
- `clippy -D warnings` and `cargo test --no-run` pass for `x86_64-pc-windows-gnu`
  (win-cred-local and bridge-core with `sqlite,os-keystore`).
- The Linux tests pass.
- Branch coverage for `win-cred-local/src/lib.rs` and `keystore.rs` is 100%.
- **The Windows binaries were compiled and linked but not executed**, because
  Smart App Control blocks unsigned test executables. A real Windows round-trip
  (write, read, delete, and `Persist == 2` in `cmdkey /list`) is still owed.

### 9.5 Session lifecycle and offline history pages for shells (December 3, morning)

**Session lifecycle (`bridge_core::device::LocalDevice`).** `LocalDevice` covers
the whole lifecycle of one device:

| Step | Call | Effect |
|---|---|---|
| Open | `LocalDevice::open` / `open_with_os_keystore` | Finishes any erasure left incomplete. |
| Sign in | `open_session(&CoreService, user_id)` | The account becomes the active session; any previous session is drained and retired. Erased or invalid accounts are refused. |
| Sign out | `CoreService::close_session` | The account's records and key stay on the device. |
| Erase | `erase_session(&CoreService)` | Marks the account first, then fences, wipes and deletes the key. |

A test covers sign-in, a draft that survives sign-out and a device restart, and
refusal to sign back in after erasure.

**History pages (`bridge_core::history`).**
- `ServerHistoryPage::from_value` validates a raw `GET /channels/:cid/messages`
  page before it reaches the cache:
  - the page must be an object with a `messages` array of at most
    `HISTORY_PAGE_MAX_MESSAGES`;
  - `hasMore` must be a boolean or null;
  - `prevCursor` must be a non-empty string of at most 512 UTF-16 units, or null;
  - a message with only `id` gets `_id`.

  Shells pass the raw message maps, which bridge-api keeps in `extra`, so no
  shell type crosses into the crate.
- `EncryptedHistoryRepository::apply_page(channel, page, PagePosition::Latest | Older, now)`
  writes a page to the cache. The newest page replaces the cached messages and
  keeps tombstones. An older page is merged.
- `read_before(channel, before, limit, now)` serves offline pagination from the
  cache, oldest to newest, with a `has_older` flag. If `before` is not in the
  cache, it returns `NotFound`, so the shell falls back to the server's
  `prevCursor` instead of concluding there is nothing older.

**Windows check.** `cargo clippy -D warnings` and `cargo test --no-run` pass for
`x86_64-pc-windows-gnu` with `sqlite,os-keystore`, using MinGW in WSL and no
downloads. This is compile and link only. Nothing ran against a real Credential
Manager. A cfg-gated unit test pins the platform store selection
(`windows-credential-manager` on Windows) and checks that every keyring failure
maps to `Backend` with a fixed reason that never echoes platform detail. It
runs on Linux and on Windows, wherever it is built.

### 9.6 `rust/bridge-net` (moved from `prototypes/gpui-client/bridge-api`; owner C, approved by E)

`bridge-net` is the native REST and Socket.IO client: auth, servers, channels,
message pages, idempotent sends, and SFU request/response. It moved into the
shared workspace unchanged in behaviour, so other shells can reuse it.

**What changed in the move.**
- The crate was renamed `bridge_net`.
- rustfmt reformatted the code to workspace defaults.
- Two `Debug` impls were added, because the workspace lints require them.
- The live suite is a `[[test]]` with `test = false`: workspace runs never build or run it, and it never shows as ignored. It is not `#[ignore]`, and it does not use `required-features`, because the gates use `--all-features`. Run without `BRIDGE_DEV_URL`, it panics instead of skipping. `check.sh` clippies it.

The diff against bridge-api, with the originals formatted the same way, is
recorded in the evidence folder. D's sources are untouched; their hashes are in
`bridge-net/MOVED-FROM-bridge-api.sha256`.

**Wire behaviour pinned by the hermetic tests.**
- **REST** (`tests/rest_hermetic.rs`, an in-process HTTP stub):
  - honest User-Agent and Accept/Accept-Language/Accept-Encoding headers;
  - the `bridge_refresh` cookie is sent only to `/api/refresh`;
  - every mutation fetches a CSRF token first (`X-CSRF-Token`); a token from another session gets 403;
  - message paging clamps `limit` to 1..=100 and percent-encodes the `prevCursor`;
  - 2FA is recognized by a 202 or by the `requiresTwoFactor` flag;
  - error bodies are cut to 500 characters, and responses map to Http, Decode or Transport errors.
- **Socket.IO** (`tests/realtime_hermetic.rs`, an in-process Engine.IO v4 / Socket.IO v5 websocket stub):
  - the handshake sends `auth.token`;
  - `message:ack` is matched by ackId; refusals that echo the ackId resolve that send;
  - after a timeout, no send or request waiter is left behind;
  - `requestId` correlation, where `sfu:error` wins;
  - after a reconnect, the client re-authenticates and re-joins only the rooms still joined.

The two hermetic suites passed 20 out of 20 repeats.

**Live suite.** It runs unchanged against an isolated server:

```
BRIDGE_DEV_URL=http://127.0.0.1:3901 cargo test -p bridge-net --test live_server
```

**Dependencies.** They are exactly bridge-api's, and every new
`rust/Cargo.lock` entry matches the version in D's lock. The only addition is a
test-only `tokio-tungstenite` 0.21, which is rust_socketio's own transport and
does not ship.

**What D does.** D switches `app` from `bridge-api` to
`bridge-net = { path = "../../../rust/bridge-net" }` after its device gate is
GREEN, and deletes `prototypes/gpui-client/bridge-api` in the same change.

### 9.7 Windows named-pipe transport for `BRIDGE-IPC/2` (compiled and linked only)

The sidecar now serves the same `BRIDGE-IPC/2` protocol on Windows over a named
pipe. The wire format, handshake, sequencing, bounds and connection cap are
unchanged: the framing is generic over `IpcStream` (bounded reads and writes),
and both transports share one `ConnectionSlots` guard.

**Launch contract.** The stdin launch line is the same. On Windows the sidecar
prints `{"pipe":"\\\\.\\pipe\\bridge-core-<64 hex>"}` (JSON-escaped; the name
itself is `\\.\pipe\bridge-core-<64 hex>`) and ignores `runDir`. A
Node client calls `net.connect(pipeName)` and runs the same handshake with
`node:crypto`.

**Pipe security.** This is the coordinator's decision, option A, with an
explicit SID.
- **Owner-only DACL on every instance:** `O:<sid>G:<sid>D:P(A;;GA;;;<sid>)`, where
  `<sid>` is the token user read via `GetTokenInformation(TokenUser)` and
  `ConvertSidToStringSidW`. `OW` is not used, because an elevated token's
  default owner is BUILTIN\Administrators. `P` blocks inheritance.
- **Fail closed:** if the SID cannot be read or does not validate, pipe
  creation fails. There is no default DACL.
- **Where the code lives.** The SDDL builder and SID validator are pure safe code,
  tested on Linux: the exact string, and refusal of empty, malformed, alias and
  injecting SIDs. The FFI is in `win-cred-local/src/pipe.rs` (feature `pipe`), the
  only crate allowed `unsafe`. It has 12 single-call blocks, each with a
  `// SAFETY:` comment. CloseHandle and LocalFree run through RAII guards on
  every path.
- **Instance options:** `first_pipe_instance(true)` on the first instance, so a
  name someone created in advance makes startup fail. `reject_remote_clients(true)`.
  Byte mode.
- **Squatters and strangers:** a server squatting on the name still fails the
  mutual handshake proof. The client opens the pipe with the default
  `SECURITY_IDENTIFICATION` level, so a squatter cannot impersonate it.

**How the pipe is driven.** Tokio's named pipes run from the existing blocking
connection threads through `Runtime::block_on`. Every read and write is under a
`tokio::time::timeout`, so the handshake, frame and idle deadlines behave as
they do on Unix.

**Verification.** The record is the staging logs (RED, then GREEN) and the c gates.
- Linux: clippy -D warnings passes. Tests pass, including the transport-neutral
  in-memory server test and the slot test.
- x86_64-pc-windows-gnu: clippy -D warnings and `test --no-run` pass.
- **The Windows round-trip test (`windows_tests`) is compiled and linked only,
  never executed here.** It covers a token holder succeeding, a client without
  the token being refused, and a squatter being unable to create the name.

### 9.8 December 3 integration checks

Candidate B's archive passed its full manifest audit, with Rust at 91.95% branches (857/932) and 96.87% lines (8,394/8,665). Its 50 concurrency and robustness repetitions passed. The named-pipe source landed after B. The staged Linux and Windows GNU checks and exact live-file comparisons are recorded together under `evren-takeover/rust-windows-pipe-staging-20261203/`.

The GPUI lock resolves offline with device-local credentials. The root Rust workspace lock records `win-cred-local`'s Tokio edge for the sidecar's `pipe` feature. Cargo removes that edge from the GPUI lock during a clean platform-filtered resolve, and the manually added edge fails `--locked` on Linux and Windows GNU. This preserves the existing package versions. Windows and Linux metadata controls are in the staging evidence directory.

The Electron main-process integration must preserve startup token custody, bounded authenticated framing, account-scoped OS keys and restart erasure. The current JSON sidecar starts with an injected memory key and memory erasure registry. The Electron renderer's IndexedDB draft path remains in service. The Rust durable store's persisted erasure list keeps the most recent 64 entries. A failed older erasure must be tested across that boundary and across processes before relying on it for Electron restart fencing. [Current Rust and IPC evidence](../../.evren-handoff/codex-20261122/continuation/TAKEOVER-STATUS.md#december-3-codex-integration-handoff)

### 9.9 Electron Node IPC/2 client and OS-keyed sidecar launch (December 3, evening)

Promoted from Codex's unrun staging tree `D:\bridge-build\ipc2-post-c.M24dGepq` (base = candidate e's rust/), reviewed and extended. Live-tree only until E freezes a candidate.

- **Node client, product location `electron/bridge-core/`** (strict TS, its own `tsconfig.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, no unused code). Not yet wired into `electron/main.ts` or `tsconfig.build.json`: those are B's files.
  - `ipc.ts`: the BRIDGE-IPC/2 transport over `net.connect(endpoint)`, byte-identical to §9.1. Mutual handshake proof, per-direction HMAC keys, sequence and request-ID checks, 1 MiB request / 16 MiB response bounds checked from the header, fixed handshake (5 s) and request (10 s) deadlines that response bytes cannot extend, one request in flight per connection, cancellation, and zeroing of tokens, keys and frame buffers. Any authentication, protocol, timeout or mid-request abort closes the connection; nothing is replayed.
  - `sidecar.ts` (`BridgeCoreSidecar`): one supervisor per account and device database. It spawns the sidecar, writes the launch line on stdin (`token`, `userId`, `db`, `keySource: "os"`, `runDir` on Unix only; **no key material**), accepts only `{"socket": <the expected path>}` or `{"pipe": "\\.\pipe\bridge-core-<64 hex>"}`, and keeps one authenticated connection. Requests are served one at a time in arrival order, with a bounded wait queue (default 32, excess → `busy`) and cancellation before dispatch. A crash or a request that broke the connection retires the child (the request is not replayed) and the next request starts a new one, at most 5 launches a minute (`restart-limit`). An idle connection the sidecar closed (30 s idle bound) is re-established without a restart. A refused startup fails closed and is never retried: `account-erased`, `storage-locked` (another sidecar owns the database) and `startup` are classified from the sidecar's fixed diagnostics, which are never logged. `close()` stops every child, escalating stdin close → SIGTERM → SIGKILL, and removes the private Unix directory.
  - The injected-key path (`forTest`, `keyHex`) of the staged client is **removed** from the product client. The Rust sidecar still accepts `keyHex` without `keySource` for its own process tests; with `keySource: "os"` it refuses `keyHex`.
- **Sidecar OS-keyed mode (`rust/bridge-core-sidecar`, now `features = ["sqlite", "os-keystore"]`).** `keySource: "os"` opens `LocalDevice::open_with_os_keystore` (Secret Service on Linux; Credential Manager with `CRED_PERSIST_LOCAL_MACHINE` through `win-cred-local` on Windows) and serves `CoreService::with_local_device`. It canonicalizes the database path (a dangling symlink is refused) and holds an exclusive `<db>.bridge-core-sidecar.lock` (0600) for its lifetime, so a second sidecar on the same database (under any spelling) is refused. Launch never creates a key: the first explicit write provisions it. Existing records without a key, or a damaged key, refuse startup instead of re-keying. `session.erase` persists the mark, drains the session, wipes records then key, and replaces the mark with its fingerprint; it reports `backend` errors if the mark was not persisted or cleanup is pending. A reopened erased account is refused.
- **Pipe security is unchanged** (§9.7): owner-only DACL naming the user's SID, `reject_remote_clients`, `FILE_FLAG_FIRST_PIPE_INSTANCE`, random name, mutual handshake; `unsafe` remains confined to `win-cred-local`.
- **Tests.**
  - `electron/bridge-core/tests/ipc.node-test.ts` (transport, 23 tests against an independent server in `tests/wire.ts`): framing and sequence/ID layout, token handling, mid-handshake close, auth failure (wrong proof, wrong token), handshake and request timeouts, cancellation before and after dispatch, backpressure with a stalled reader, mid-request disconnect, 11 malformed-frame cases.
  - `tests/sidecar.node-test.ts` (supervisor, 20 tests against `tests/fake-sidecar.ts`): launch-line contract (OS-keyed, no key material), FIFO concurrency, queue bound, cancel-before-dispatch, request timeout → restart without replay, crash and external-kill restart with endpoint cleanup, idle reconnect without restart, remote errors keep the child, startup timeout, five fail-closed startups, restart limit, shutdown (in flight, waiting, during startup, SIGKILL escalation on Unix), option validation.
  - `tests/sidecar-os.node-test.ts` (real Rust sidecar inside the private Secret Service): concurrency, cancel-before-dispatch, SIGKILL restart with the encrypted draft surviving, endpoint cleanup, `storage-locked` for a second sidecar, account isolation on one database, no plaintext in the database files, durable erase and `account-erased` on reopen, the other account unaffected.
  - Rust: `bridge-core-sidecar --test launch_os` (`test = false`, run explicitly in the fixture like `live_server`), new `launch.rs` refusal test for `keySource`/`keyHex`, and device/service unit tests for the fingerprint registry and durable IPC erase.
  - Runner: `rust/scripts/node-ipc.sh` (WSL); `check.sh` now also clippies `--test launch_os`.
- **Windows.** The Node transport and supervisor suites run natively on Windows named pipes (Node is signed). The Rust sidecar is compiled and linked for `x86_64-pc-windows-gnu` only; executing it, and therefore a real Credential Manager round-trip through IPC, stays blocked by Smart App Control. The sidecar canonicalizes the database to a `\\?\` path on Windows; SQLite's handling of that spelling is unverified at runtime.
