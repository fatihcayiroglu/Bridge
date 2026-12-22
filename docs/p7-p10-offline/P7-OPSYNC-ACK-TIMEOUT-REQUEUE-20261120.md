# ACK-timeout stranding in the durable mutation replay owner — P7 work item (2026-11-20)

**State:** IMPLEMENTED and verified locally (Windows, Node v26.13.0, node --test over the real
production source). The client vitest suite could not be executed in this workspace (root
`node_modules` absent since Round 5); its updated files are syntax-checked only and must run in CI.

## 1. Defect (reproduced locally, RED first)

`client/js/core/local-first/message-operation-sync.ts` owns the durable replay of non-send
mutations (edit / delete / reaction) from the encrypted operation log. After a successful emit it
arms a `MESSAGE_OPERATION_ACK_TIMEOUT_MS` (10 s) acknowledgement timer. When that timer fired, the
callback wrote `lastError: 'ack-timeout'` through a **no-op `sending → sending` transition** and did
nothing else.

While the socket itself stayed connected (e.g. the server event gate dropped the confirmation — the
same drop class measured in P7 B1), three effects combined into a stranded state:

1. `runReplay` only dispatches `queued` rows and computes `busyKeys` from every `sending` row, so
   the timed-out row permanently occupied its desired-state key
   (`kind|channelId|targetId[|emoji]`).
2. `EncryptedOperationLog.enqueue` only supersedes **queued** predecessors, so the retry the
   timeout UI explicitly invites ("…tekrar deneyebilirsin") was persisted but could never dispatch
   behind the stranded row.
3. Only `handleMessageOperationSocketDisconnected` (disconnect) and `replayMessageOperations(true)`
   (reconnect / browser-online / app-active / auth) re-queue `sending` rows. With the connection
   up, none of them ran.

Measured reproduction (real source in the node VM fixture, `queueDeleteMessageOperation` twice on
the same message): after firing the ACK timer the row stayed `sending`; the retry returned
`dispatched: false` with no emit for the retry nonce. Recovery required a full
disconnect/reconnect cycle.

RED run (before the fix), `node --test client/tests/local-first-message-operation-sync.node.test.mjs`:

```
✖ an ACK timeout while the socket stays connected must not strand the desired-state key
  AssertionError [ERR_ASSERTION]: timed-out operation must become replayable
  + actual   - expected
  + 'sending'
  - 'queued'
ℹ tests 20   pass 19   fail 1        exit code 1
```

## 2. Root cause

The timeout treated "no ACK within 10 s" as a recordable symptom but not as a loss-of-confirmation
event. Unlike a socket disconnect (which re-queues every in-flight desired-state mutation), the
timer left the row in the one state that both blocks its desired-state key and is skipped by every
connected-state replay path.

## 3. Fix (minimal, one transition target)

`armAcknowledgementTimer`'s timeout callback now transitions the row **`sending → queued`** with
`lastError: 'ack-timeout'` — a transition the state machine already allows and that disconnect
recovery already uses — and reports both lifecycle events, `bridge:message-operation-timeout` then
`bridge:message-operation-queued`. Nothing else changed.

- The timer itself starts **no replay**: user action, reconnect, browser-online, app-activity or a
  later enqueue own the next attempt. There is no retry loop; `attempts` still counts emits only.
- The retry now works exactly as the UI promises: the fresh operation supersedes the re-queued
  predecessor (`enqueue` collapse) and dispatches immediately.

Server-side safety of replaying a timed-out row (why re-queue is sound):

- `editChannelMessage` re-confirms without side effects when the authoritative content already
  equals the desired content, and refuses with `CONFLICT` when `baseVersion` is stale — a retry can
  never silently overwrite a newer authoritative edit.
- `deleteChannelMessage` re-confirms when `deletedAt` is already set (idempotent, cascade not
  re-run).
- `message:react` is desired-state atomic.
- A late ACK still resolves the row from `queued` (`queued → applied` is an explicitly allowed
  transition for exactly this race), and a superseded row ignores it as terminal evidence.

## 4. Regression tests

- `client/tests/local-first-message-operation-sync.node.test.mjs` (runs the REAL production source
  through `stripTypeScriptTypes` + a VM with controlled encrypted-log/socket boundaries):
  - new: `an ACK timeout while the socket stays connected must not strand the desired-state key`
    (RED before / GREEN after; asserts re-queue, `lastError`, timeout event, and that the same-key
    retry dispatches and is emitted).
  - the fixture's `enqueueLocalFirstOperation` now applies the same desired-state supersede the
    real `EncryptedOperationLog.enqueue` applies, so the controlled boundary matches production
    semantics.
  - the logout-fence test `a timeout write finishing after logout cannot publish a stale timeout`
    gates the transition it intercepts on `state === 'queued'` (the timeout write's new target);
    its assertion (no stale events after logout) is unchanged.
- `client/tests/local-first-message-operation-sync.test.ts` (vitest, real encrypted log — NOT
  executed in this workspace, must run in CI):
  - updated the two timeout expectations from `state: 'sending'` to `state: 'queued'` (deliberate
    behaviour change, documented inline);
  - new: `frees the desired-state key after an ACK timeout so a same-key retry dispatches` —
    asserts the retry emits with its own nonce, ends `sending`, and the predecessor ends
    `superseded` with `supersededBy`.

## 5. Evidence (this machine)

| Check | Command | Result |
|---|---|---|
| RED (before fix) | `node --test client/tests/local-first-message-operation-sync.node.test.mjs` | 20 tests, 19 pass, **1 fail** (the new regression), exit **1** |
| GREEN (after fix) | same | **20/20 pass**, 0 fail, exit **0** |
| Local-first node set | `node --test` over `local-first-outbox-runtime` + `local-first-offline-session` + `local-first-message-operation-sync` `.node.test.mjs` | **52/52 pass**, exit 0 |
| Wide node suite | `npm run test:recovered` (client + staging + medialab + multinode + media-p2p) | 595 tests, 558 pass, **37 fail — all in `scripts/medialab`, `scripts/media-p2p-*`, `scripts/multinode`** (POSIX/lab infrastructure: TCP ownership inspection unavailable on Windows, `#!/bin/sh` doubles, root `node_modules` absent → `socket.io-client`/`typescript`/`js-yaml` unresolvable). **0 failures in client/, server/ node tests or staging.** Exit 1 (environmental, same classes Round 5 recorded as "not product failures"). |
| Product surface contract | `node --test scripts/product-surface-contract.test.js` | the two tests covering this module (`…nonce-correlated replay owner`, `…retry-safe target state`) **PASS**; 9 failures all environmental (missing `server/.env.example`, root `node_modules` absent) |
| Server typecheck | `cd server && npm run typecheck` | exit **0** |
| Vitest file syntax | strip types + `node --check` | exit 0 |

Not executed here (unchanged facts): the client vitest suite (no vitest in this workspace), the
full server Jest suite (no server file changed; Round 5 full run 751/751 suites, 13,757 tests,
exit 0), browser/device acceptance.

## 6. MEDIA-11 (unchanged, OPEN / BLOCKED)

- `receiveStall.ts` reviewed again: still imported by nothing, still the decision contract for fix
  option 3 only. Wiring it is owner decision **N8** (`ARCHITECTURE-DECISIONS-PENDING.md`): the
  recovery re-consumes every stream (user-visible, unmeasured) and the preferred fix remains the
  validated worker upgrade.
- Its contract suite now has a local result: `npx jest tests/sfu-receive-stall.test.ts` →
  **23/23 pass, exit 0** (was `TEST_PREPARED_NOT_RUN`). This verifies the pure state machine only;
  it is **not** media evidence and does not close MEDIA-11.
- No audio/worker claim is made: the media lab (Playwright Chromium, `moto_server`, Linux network
  impairment) and a mediasoup 3.31.0/3.32.0 worker are not available in this environment.
- No new unused code was added for MEDIA-11 in this round.

## 7. DM / session security (same method, no defect found → no change)

Reviewed with the same discipline: `dm:send` nonce dedup and side-effect-free rejection ordering
(`server/socket/handlers/dm.ts`), the client `DmPanel` send/timeout/retry flow (same-nonce retry,
legacy `error:dm_rate`/`error:dm_privacy` bindings), `lib/sessionRevocation.ts` and the auth
session lifecycle. Verified locally: `npx jest` over the dm/session security suites → **15 suites,
343/343 tests pass, exit 0**. No locally reproducible defect was found, so no code was changed
(do not break code just to produce a diff).

## 8. Files

| File | Change | Backup |
|---|---|---|
| `client/js/core/local-first/message-operation-sync.ts` | timeout re-queue fix (new source SHA-256 `eaf70f05e86b61871fd4ec160e0e92754999d5de4d98d0ff32af75b62e13f82f`) | `.bak-20261120-015341` |
| `client/tests/local-first-message-operation-sync.node.test.mjs` | RED→GREEN regression, faithful fixture supersede, logout-fence gate target | `.bak-20261120-015341` |
| `client/tests/local-first-message-operation-sync.test.ts` | two expectation updates (documented), new vitest regression | `.bak-20261120-015341` |

`RELEASE_MANIFEST.sha256` was not regenerated (same convention as Round 5: the manifest belongs to
a release cut, not to in-flight work).
