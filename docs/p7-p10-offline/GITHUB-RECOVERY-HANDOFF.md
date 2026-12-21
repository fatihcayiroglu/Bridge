# Handoff for when GitHub access returns (2026-11-11)

## State left by this pass
- Worktree `/var/tmp/wtP7P10` on the remote Linux host, branch `wip/p7-p10-offline-20261111`, HEAD `1c24c53af2add4d0942ad235f9ac8b045b9f9cba` (unchanged; **no commit was made**).
- All work is uncommitted: 6 modified tracked files (`client/vitest.setup.ts` from the earlier Node 25 fix, and 5 server files; `server/routes/outgoingWebhooks.ts` was restored in round 3) plus new files.
- No fetch, pull, push, remote change, GitHub CLI/MCP call or CI run was made. No protected branch was touched. The other worktrees and their evidence are untouched.
- The work is also exported as a patch against the base HEAD, with SHA-256 checksums (paths in the final report).

## Transfer status (round 2)
- The patch files exist **only on the remote host**. Whether any copy reached another machine is unknown and is not assumed.
- Nothing in this pass touched, or requires any action on, the Mac workspace.
- **No apply step is given here on purpose.** Before any patch is applied anywhere, three things must be verified, in this order:
  1. *Transfer:* the file on the target machine has the SHA-256 recorded in `SHA256SUMS.txt` next to the patch.
  2. *Source state:* the target tree is at HEAD `1c24c53af2add4d0942ad235f9ac8b045b9f9cba`, and the 6 tracked files the full patch modifies (5 if the variant without `client/vitest.setup.ts` is used) are unmodified there. A tree that already carries `client/vitest.setup.ts` at blob `2921300204f542cd4a8345eab155aa14b6ae033c` must use the variant that excludes it.
  3. *Dry run:* a check-only application reports no conflict.
  Only after all three hold should apply instructions be written for that specific tree.
- Earlier rounds' patches are preserved unchanged. Each round's patches are cumulative against the base HEAD (round 3 contains rounds 1 and 2); they are not increments, and only the latest round should ever be applied.

## Order of work after reinstatement
1. **Local, before any push:** `DEFERRED-VALIDATION.md` §2, §7.2 and §8.3 — all 23 prepared test files (17 server, 6 client), then the full server and client suites with coverage, lint, typecheck, test ownership.
2. **Fix what fails** by correcting the code or the test's own mistake; do not skip tests, relax assertions or lower thresholds.
3. **Decide what to keep.** Standalone modules are two files each. Dependencies between them: `queueDelivery.ts` and `outboundBreaker.ts` import `resilience.ts`; `feature-flags.ts` and `browser-adapter.ts` import `capabilities.ts`; `moderationRulesProvider.ts` imports `moderationProvider.ts`. Each integration point (I1–I5 in the register) is a small edit to one or two existing files and can be reverted on its own.
4. **Commit in reviewable units** (suggested: one commit per module pair, one for the documents), on a branch — never directly on a protected branch.
5. **Push and open pull requests only when authorised**, in the order the owner chooses under D2.

## Hosted checks to run on the pushed head
| Workflow (`.github/workflows/`) | Why |
|---|---|
| `quality-gate.yml` | Server and client suites, coverage, lint, typecheck, release-integrity tests, E2E matrix (Chromium/Firefox/WebKit). |
| `mobile-ios.yml` | iOS simulator build, journeys, native log-privacy step (D13). |
| `mobile-android.yml` | Android emulator journeys. |
| `desktop-native-gates.yml`, `electron-windows-unsigned.yml` | Electron gates on Windows/macOS/Linux. |
| `media-evidence.yml` | Media matrix; MEDIA-11 stays open until the worker fix is validated. |
| `multinode-evidence.yml` | Multi-node behaviour; required before any `regionKey` or lease adoption. |
| `federation-evidence.yml`, `selfhost-evidence.yml`, `stepup-lab.yml` | Unchanged areas; re-run because the head changes. |
| `abuse-lab.yml` | **Run only; do not modify** (Abuse Lab B1 is out of scope). |
| `deepmerge-security.yml` | Dependency guard. |

Also re-check after reinstatement: the state of `main` and of the open pull requests (the last fetch here predates the suspension), the scheduled audit (D1), and `npm audit` for `e2e/ios` (recorded red at `--audit-level=low` in the closure register).

## Infrastructure and device checks (not GitHub)
`DEFERRED-VALIDATION.md` §3–§5: real Redis and PostgreSQL for the lease scripts and fencing; a two-region lab for `P9-FAILURE-MODES.md`; the media lab with an official mediasoup 3.31.0 worker; external STUN/TURN for the P2P measurement; physical devices if D12 requires them.

## What must not be inferred from this pass
- No phase is complete, accepted or released.
- No new file has a test result.
- No earlier PASS extends to the new files.
