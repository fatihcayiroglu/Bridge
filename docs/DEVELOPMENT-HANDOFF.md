# Development handoff

For whoever goes on from GitHub alone, on any computer. Newest batch first; keep the last few, older ones are in
the history. What is to be done: [`MASTER-ROADMAP.md`](MASTER-ROADMAP.md) and [`MASTER-REQUIREMENTS-MATRIX.md`](MASTER-REQUIREMENTS-MATRIX.md).

## Rules in short

One branch, `feat/p7-p10-continuation`. No merge into `main`, no force-push, nothing bought or published, no
security-sensitive switch on by default without the owner. Before you start: `git fetch`, look at the last push and at
running CI, and do not work next to somebody else. Local copies of November (`claude/p7-integration-wayland`,
`1c24c53a`) are out of date and are not to be merged.

## Start on a new computer

```bash
git clone --branch feat/p7-p10-continuation https://github.com/fatihcayiroglu/Bridge.git
```

Node 24.20 (22.19 at least), PostgreSQL 16 or 18, Redis; Rust stable for `rust/` and `prototypes/gpui-client`. Then `npm ci`, and
`npm ci && npm run build` in `server/`. `npm run build` at the top rewrites three tracked files (`client/index.dist.html`,
`client/marketplace.dist.html`, `client/sw.js`): do not commit them by accident.

On macOS: `MN_PG_BIN=/opt/homebrew/opt/postgresql@18/bin` for `scripts/selfhost`. Known to fail there and not on Linux:
`scripts/multinode/lib` (reads `/proc`), two tests of `scripts/disk` (need GNU `tar`); five tests need `npm ci` in `electron/`.
The whole server suite in one process runs out of memory with 8 GB: `npx jest --maxWorkers=2 --workerIdleMemoryLimit=1200MB`.

## Batch of 2026-12-24, night (first on an Apple M2)

Base `83c97551`, found unchanged on GitHub 4.5 hours after its push, its Quality Gate green, nothing running.

| Commit | What | Requirements |
|---|---|---|
| `e7ef6b1f` | An upgrade that is cut off or started twice: schema lock for the command too, everything on the session of the lock, a migration and its record in one transaction; scenario `upgradecut` | MR-12, F5 |
| `029559be` | The rules of the games give the same result on ARM as on x86 | MR-5P |
| `677b4cc5` | Test of two renewals of backup codes at once no longer depends on the speed of the computer | MR-10S |

Seen on this computer (macOS, Node 25.8, PostgreSQL 18.6):

| Check | Result |
|---|---|
| `scripts/selfhost`, all scenarios, previous release `main` `308ff891` (107 → 110 migrations) | 106 PASS, 0 FAIL. Before the fixes `upgradecut` had 2 FAIL of 17 |
| Rollback gate, `--ordered`, 110 migrations | passed |
| `test:pg` with PostgreSQL and Redis | 555 passed, 14 skipped (no MinIO, no pgvector here) |
| Server suite | 15 128 of 15 133; four failures were the ARM defect, fixed after this run. The fifth, `gdm-rest-security` “a block involving someone else changes nothing”, failed once and passed 9 times alone: **not explained** |
| Games, server and web copy | 106 of 106 (with the 2FA file), 65 of 65; vectors come out of the generator on ARM without a changed byte |
| Type checks and lint of the server | clean |

Not done: the Rust tests and the native client were not built here (no Rust on this computer). Nothing of this batch was
tried under Docker Compose.

CI of this batch: see the runs of the branch after its push; dispatch `Bridge Quality Gate`, `Bridge Self-host Evidence` and
`Rust / GPUI` by hand, a push does not start them.

## Next

1. Results of the three CI runs above; repair what is red.
2. **Native client on macOS**: build it, start it on the M2, measure memory, processor, start and frames as in
   `p7-p10-offline/NATIVE-UI-PERFORMANCE-20261224.md` (F4, B1, B2), the real key store of macOS (F1, B4), VoiceOver (B6).
   No Mac has run it so far. Needs the Rust toolchain on this computer.
3. End-to-end encryption in the web client: `rust/bridge-e2ee` as WebAssembly (F1). Needs the owner's answer on
   `'wasm-unsafe-eval'` in the security header, and a place for keys in a browser, which has no key store: an ADR first.
4. Administration centre: roles instead of one `isAdmin` and a log that shows tampering (G5). Needs nobody.
5. The unexplained `gdm-rest-security` failure.

## Waits for the owner

MEDIA-11 stays open (sound at 150 kbit/s, real networks). P7: D1, D2, D4–D13, M7–M9. Appeals: N5. Age policy (G3), a lawyer (G1, G2), a second
host (G8, G6), certificates and signing keys (G9), independent review of encryption and Controller Pass. The original
texts of directives 1–7 (`MASTER-DIRECTIVES.md`).
