# Chunk-upload refusal delivery — P7 work item (2026-11-19)

**State:** IMPLEMENTED and verified locally (Windows, Node v26.13.0, Jest 30.4.2).
**Not a MEDIA-11 fix.** MEDIA-11 stays OPEN/BLOCKED (see §6).

## 1. Defect (reproduced locally)

`POST /api/upload/chunk` decides several refusals from request headers, metadata or
quota **before** it reads the body: `411` (no `Content-Length`), `413` (chunk over
10 MB, boost entitlement), `429` (session/temporary-storage quota), `503` (quota
authority unavailable) and `409` (staging/metadata conflicts).

When the body was still in flight, the route wrote the refusal immediately. Node
then destroys the socket because request data is unread. If the client asked for
`Connection: close`, the reset reaches the client before the response and the
client observes `ECONNRESET` instead of the intended 4xx. The client therefore
retries a chunk that can never be accepted, and the operator sees a "network
error" instead of the real refusal.

Measured (same request, before the fix):

| Client | Result |
|---|---|
| `supertest` (`Connection: close`) | `read ECONNRESET` |
| plain `node:http` with `Connection: close` | `ECONNRESET` |
| plain `node:http` keep-alive | `413` (delivered) |

Four existing tests failed for this reason (`tests/upload-route-deep.test.ts`,
`tests/chunk-upload-abuse-boundary.test.ts`).

## 2. Root cause

The refusal path answered while the request stream was unread. Draining with
`req.resume()` alone is not enough; the answer must be written after the request
`'end'`. This is the same measured contract that already exists for pre-Multer
`403` paths in `server/lib/httpRequestDrain.ts` (`respondDiscardingBody`), whose
own test (`upload-early-reject-response.test.ts`) documents the three-way
measurement. The chunk route simply was not using it.

## 3. Fix

- `server/routes/upload.ts`: added a thin `refuseChunkRequest(req, res, status,
  payload, headers?)` wrapper around `afterDiscardingBody` and routed every
  pre-body chunk refusal through it. `Retry-After` and other headers are applied
  inside the continuation, so they still appear on the response.
- The `411` path is included too: `Content-Length` is missing, but a **chunked**
  body can be in flight, and the same reset was measured there
  (`delivers the 411 to a Connection: close client that streams a chunked body`,
  red before / green after). The drain is bounded, so an endless chunked stream
  cannot hold the answer.
- The streaming oversize path (`chunkSize > CHUNK_SIZE_LIMIT`, inside the `data`
  handler) is unchanged; it already drains with `req.resume()` and answers after
  the temp stream closes.

Security properties are unchanged: the bytes are discarded by `resume()`, the
route never reaches the chunk writer, no temporary file is created, and no quota
lease is taken for these refusals.

## 4. Regression test

`server/tests/upload-route-deep.test.ts` →
`delivers the 413 to a Connection: close client instead of resetting the socket`.
It sends a 10 MB + 1 declared chunk over plain `node:http` with
`Connection: close` and asserts `413` (not `ECONNRESET`), independent of
supertest. Red/green was executed:

- Against the pre-fix `upload.ts` (restored from the handoff snapshot): **FAIL**,
  `read ECONNRESET`.
- Against the fixed file: **PASS**, `413`.

## 5. Test results

### 5.1 Final results (after the bounded-drain change)

| Command | Result |
|---|---|
| `jest tests/http-request-drain.test.ts tests/upload-early-reject-response.test.ts tests/upload-route-deep.test.ts tests/chunk-upload-abuse-boundary.test.ts tests/upload-authz.test.ts tests/upload-authz-error-paths.test.ts tests/chunk-upload-quota.test.ts` | **PASS** 7/7 suites, **188/188 tests, exit 0** |
| `jest tests/custom-emoji-deep.test.ts tests/customEmoji.test.ts tests/server-member-profile-behavior.test.ts tests/serverAssets.test.ts tests/soundboard-audio-adversarial.test.ts tests/soundboard-audio.test.ts tests/soundboard.test.ts tests/sticker-packs.test.ts tests/sticker-upload-cleanup.test.ts` (the other `afterDiscardingBody` callers) | **PASS** 9/9 suites, **202/202 tests, exit 0** |
| `jest tests/http-request-drain.test.ts` alone | **PASS** 12/12 (first draft failed 4 — see §5.3) |
| new `Connection: close` regression test, pre-fix file | **FAIL**, `read ECONNRESET` — expected |
| new `Connection: close` regression test, post-fix file | **PASS**, `413` |
| ESLint on `routes/upload.ts` | **PASS**, 0 errors |
| `tsc -p tsconfig.check.json` | **PASS**, 0 errors (after adding `@types/qrcode`, §8) |

### 5.2 Full server suite

`jest --runInBand --forceExit` on the whole `server/` tree, in two states:

| Tree | Result |
|---|---|
| After the refusal fix, before the bounded-drain change | **750/750 suites, 13,742/13,742 tests PASS, 0 failed, 0 skipped, exit 0** (855.958 s) |
| Shipped tree (bounded drain + 411 drain + `@types/qrcode` + declared `socket.io-client`/`eventemitter3`) | **751/751 suites, 13,757/13,757 tests PASS, 0 failed, 0 skipped, exit 0** (436.689 s) |

An intermediate run on the shipped code but with the six socket suites unable to
resolve `socket.io-client` had **6 failed suites / 0 failed tests** (6 suites
"failed to run"). That was a **packaging defect**, not a test or product failure —
fixed in §8.3, and the final run above is on a clean `npm ci`.

### 5.3 New drain-bound tests

`server/tests/http-request-drain.test.ts` (12 tests) pins:

| Behaviour | Test |
|---|---|
| continuation runs once, after `end` | `runs the continuation once after the body ends` |
| already-consumed body answers immediately, no listener left | `answers immediately when the body was already consumed` |
| `maxBytes` exceeded → one continuation + `req.destroy()` + no double run | `stops at maxBytes, runs the continuation once and destroys the request` |
| exactly `maxBytes` is *within* the bound | `counts exactly up to the bound…` |
| client abort (`close`) → one continuation, `data` listener removed | `cleans up when the client disconnects instead of ending` |
| 5 s time bound still fires (`unref`ed timer) | `gives up after the time bound…` |
| invalid bounds (`0`, `-1`, `1.5`, `NaN`, `Infinity`) rejected | `rejects an invalid byte bound %p` |
| omitted `maxBytes` = previous unlimited behaviour | `keeps the unbounded behaviour when maxBytes is omitted` |

Route-level additions in `upload-route-deep.test.ts`:

- `delivers the 413 to a Connection: close client instead of resetting the socket`
  (plain `node:http`, 10 MB + 1, `Connection: close`).
- `delivers the 413 to a slow client that streams the oversize body in pieces`
  (1 MiB writes, 5 ms apart — the refusal must not depend on the body arriving
  in one tick).
- `delivers the 411 to a Connection: close client that streams a chunked body`
  (8 MiB chunked, `Connection: close`; red before the 411 was routed through the
  drain, green after).
- `cleans up when the client aborts mid-body and keeps serving later uploads`
  (no committed chunk, no stray `.part_*` temp file, next upload still `200`).

The first draft of the drain tests failed 4/12 because the assertions ran before
the stream emitted its events (`PassThrough` is async) and because writing the
body with `.end()` can destroy the stream before `'end'` is observed. The tests
were corrected to await a tick and to assert "exactly at the bound is not
refused-triggered"; **no production code was weakened to make them pass**.

### 5.4 Resource-usage review of `afterDiscardingBody`

The 5 s window alone is **not** a resource bound: a peer can hold a connection
for 5 s sending at line rate, so a refusal could cost ~5 s × link speed of
bandwidth per request. The 403 drain also had no byte cap at all.

What was added and why:

| Concern | Change | Evidence |
|---|---|---|
| Unbounded bytes | `DrainOptions.maxBytes`; chunk refusals use `CHUNK_SIZE_LIMIT + 1 MiB` (11 MiB) | drain tests above; route tests |
| Listener leak on abort | `close` handled, `req.off('data', onData)` on every exit path | `cleans up when the client disconnects…` |
| Timer leak | existing `timer.unref()` kept; cleared on every path | `gives up after the time bound…` |
| Double response | single-shot `continued` guard | `stops at maxBytes…` |
| Behaviour change for 5 existing callers | `maxBytes` optional: omitted = previous unlimited behaviour | `keeps the unbounded behaviour when maxBytes is omitted` + 202 caller tests |

Measured consequence of the cap: a body **larger** than the cap is answered and
then the socket is destroyed, so such a client sees `ECONNRESET` **by design**
(a 24 MiB body against the 11 MiB cap, confirmed by a local probe). This is
intentional: the body is 2.4× the largest legal chunk + overflow, so delivering
a refusal would cost more than the upload it refuses. Clients that overshoot the
chunk limit by a normal margin (≤ 11 MiB) still receive the clean `413`.

**Concurrency limit: deliberately not added.** Upload routes already carry the
shared `limits` middleware (`middleware/rateLimit`), and adding a second,
route-local semaphore would change behaviour for legitimate concurrent uploads
without any measurement to justify the new limit. The per-request cost is now
bounded (11 MiB / 5 s), which is what the review asked for; a global cap belongs
in the rate limiter, as an owner decision, not in this helper.

## 6. Not executed / still open

- **MEDIA-11 / IMP-04:** unchanged and OPEN. The preferred fix remains a verified
  mediasoup 3.31.0 worker; the media lab needs root + Linux network namespaces and
  the prebuilt worker is not available in this environment. `receiveStall.ts`
  remains imported by nothing.
- Full repository suites and the root release-integrity scripts: the root
  `node_modules` is absent and several scripts assume a POSIX host (`/bin/bash`,
  forward-slash regexes) or root-hoisted dependencies. Not a product result.
  (Specific host-only failures are listed in `P7-STATUS.md` §7.)
- Production Linux behaviour was not re-measured; the fix is transport-level and
  platform-independent, and the local Windows reproduction is the stricter case.
- Residual cost: a refused request is drained for at most 11 MiB **or** 5 s,
  whichever comes first. Both bounds are constants, not per-route settings.

## 7. Next work

1. Re-run the server suite on the intended CI host after a clean install, to
   confirm the four previously failing upload tests stay green there.
2. Continue P7 priorities that are locally testable: local-first/CRDT sync and
   DM/session security. MEDIA-11 remains blocked on infrastructure.

## 8. Quality-gate fixes in the same round

### 8.1 `qrcode` TS7016 (typecheck gate)

`tsc -p tsconfig.check.json` reported two TS7016 errors
(`routes/servers/invites.ts:321`, `routes/twoFactor.ts:90`): `qrcode@1.5.4` ships
no type declarations and no `@types/qrcode` was installed. The route code was
already correct (dynamic import with a local structural type); only the
declaration was missing.

- Added `@types/qrcode@^1.5.5` to `server/package.json` **devDependencies**
  (lockfile +11 lines). No `tsconfig` option was touched: `strict`,
  `noImplicitAny` and `skipLibCheck` are unchanged.
- Result: `tsc -p tsconfig.check.json --noEmit` → **exit 0, 0 errors**.
- QR-related suites: `tests/twoFactor.test.ts`,
  `tests/twofactor-setup-verify-disable-branches.test.ts`,
  `tests/invite-security.test.ts`, `tests/invitePreview.test.ts` →
  **4/4 suites, 99/99 tests, exit 0**.
- `package.json`: the only change for this fix is the added `@types/qrcode`
  line; npm's key reordering was reverted to keep the diff minimal.

### 8.2 Windows Activities build (`spawnSync('tsc')` → `status: null`)

`client/staging/bridge-core/activities/{demo,online}/build-*.mjs` called
`spawnSync('tsc', …)`. On Windows `tsc` is a `.cmd` shim, so without a shell
Node fails to spawn it: `status: null`, `stderr: undefined`, and the test sees
`TypeScript compiler failed (null): undefined`. The compiler was installed
(`server/node_modules/typescript`); only the invocation was wrong. This is a
**build-tool portability defect**, not a product/media defect, and it blocked
two real Activities tests.

- New `client/staging/bridge-core/activities/build-tsc.mjs` exports `runTsc()`.
  It resolves, in order: `BRIDGE_TSC`, `require.resolve('typescript/lib/tsc.js')`,
  a walk up the ancestors looking for `node_modules/typescript` or
  `server/node_modules/typescript`, then `tsc` from PATH (with `shell: true` on
  Windows as the last resort). It then runs the compiler with `process.execPath`,
  so no shim, no shell and no PATH dependency. No network, no install.
- Both builders now use it. Their error messages include `check.error?.message`
  so a spawn failure is never reported as `undefined` again.
- **RED → GREEN (executed):** with the pre-fix builders restored from
  `.evren-handoff/snapshots/20261119-231500/`:
  `tests 14, pass 12, fail 2`, exit 1, messages
  `TypeScript compilation failed: undefined` and
  `TypeScript compiler failed (null): undefined`.
  With the fixed builders: `tests 14, pass 14, fail 0`, **exit 0**.
- Full Activities group (`activities/tests`, `online/tests`,
  `online/social/tests`, `demo/tests`): **106/106 tests, 0 failed, 0 skipped,
  exit 0**.
- Regenerated artifacts were hashed before/after: `generated/{core,social-room,
  world-map,party-access,renderer}.mjs` and `demo/mini-golf-playable.html` are
  **byte-identical**, so no committed generated asset drifted.

### 8.3 Undeclared test dependencies (`socket.io-client`, `eventemitter3`)

Six server suites (`botRateLimit`, `chess-socket`, `graceful-shutdown-ordering`,
`graceful-shutdown-live-sockets`, `room-join-revocation-race`,
`voice-join-revocation-race`) import `socket.io-client`; `botRateLimit` also
imports `eventemitter3`. Neither was declared in `server/package.json`, so a
clean `npm ci` produced a tree where those six suites **could not run**
(`Cannot find module 'socket.io-client'`). Earlier local runs only passed
because a throwaway `npm install --no-save` happened to have them installed —
that is exactly the kind of accidental pass this pass is supposed to eliminate.

- Added both to `devDependencies` (`socket.io-client@^4.8.3`,
  `eventemitter3@^5.0.4`; lockfile +48 lines).
- Verified with a from-scratch `npm ci --ignore-scripts`: 749 packages, and
  `require('socket.io-client')` = 4.8.3, `eventemitter3` = 5.0.4.
- Those six suites: **6/6 suites, 60/60 tests, exit 0** on the clean install.

`package.json` now differs from the round-5 baseline by exactly three added
devDependencies (`@types/qrcode`, `eventemitter3`, `socket.io-client`) plus the
`deepmerge` line moved into alphabetical order.

### 8.4 Environment-only failures, kept out of the product verdict

These reproduce here and are **not** product regressions; none were "fixed" by
editing tests:

| Suite | Host reason |
|---|---|
| `scripts/backup-tools.test.js` | needs `/bin/bash` and POSIX paths |
| `scripts/check-svelte-boundary.test.js` | POSIX path assumptions |
| `scripts/portable-trust-registry.test.js`, `scripts/p2p-signaling/evidence.test.mjs` | needs `0700/0600` POSIX modes |
| `scripts/product-surface-contract.test.js` | requires root `node_modules` (`typescript`, `js-yaml`) |
| `scripts/verify-test-ownership-owner.test.mjs`, `scripts/require-no-skipped-tests.test.js` | forward-slash regexes / root `jest` resolution |
| `client/staging/**` before §8.2 | fixed; see above |
