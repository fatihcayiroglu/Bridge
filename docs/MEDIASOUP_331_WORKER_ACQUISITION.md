# mediasoup 3.31.0 worker: acquisition and verification procedure

- **Status:** SUPERSEDED (2026-12-22). The owner adopted mediasoup 3.34.0; see `docs/MEDIASOUP_334_ADOPTION.md`. This procedure is kept as history.
- **Former status:** BLOCKED. No 3.31.0 worker executable is available in this environment.
- **Why:** mediasoup's postinstall downloads the prebuilt from GitHub release assets, and the source build fetches meson subprojects from GitHub. Both are excluded.
- **Use:** this procedure applies once the owner supplies a worker through an authorized route.
- **No worker SHA-256 is known or assumed here.**
- **Context:** `MEDIA11-ROOT-CAUSE.md` (root cause, PR #2008), `MEDIA11-MEDIASOUP-332-AUDIT.md` (why not 3.32.x).

## 1. What is needed
| Item | Value |
|---|---|
| mediasoup npm package | `3.31.0`. Tarball SHA-512 `q0Vuw2ID+kxmgG7BtNcGVvkWxyUI2iAdVkgxLi/xOHsPaMYMijNiKfmjf5gd31Bhb58DeL9i5uclgmTH+V6m+Q==`, SHA-1 `5297f829a6710dc9c00cb27e8c0eae3d26b4778b` (both equal to the npm registry's `dist`) |
| Worker OS / arch | Linux x86_64, glibc ≥ 2.39 as in this lab (Ubuntu 24.04), kernel major 6. Official prebuilt name: `mediasoup-worker-3.31.0-linux-x64-kernel6` |
| Node.js | ≥ 22 (`engines.node`); lab: v22.22.0 |
| Where the application looks | `MEDIASOUP_WORKER_BIN` if set (`node/lib/Worker.js`, `getDefaultWorkerBin`), else `<server>/node_modules/mediasoup/worker/out/Release/mediasoup-worker` |
| Candidate worktree | `/var/tmp/wtM31b` (branch `claude/media11-mediasoup-331-candidate-b` at `7b7c76e8`, which is after `9166b29c`; exact pin `3.31.0` in `server/package.json` and `server/package-lock.json`, uncommitted; the npm package is installed, but `worker/out/Release/` does not exist: no worker). `/var/tmp/wtM31` is stale (created at `42c27d4a`) and kept only as history |

## 2. Authorized acquisition routes (owner chooses one)
1. **Internal artifact mirror:** an owner-operated copy of the official prebuilt, with the publisher's checksum recorded at mirroring time.
2. **One-time approved download:** the owner allows the official prebuilt download once and records the URL, time, SHA-256 and who approved it.
3. **Reproducible source build:** on a machine with approved access. Pre-fetch the meson subprojects listed in `worker/subprojects/*.wrap` of the 3.31.0 tarball, build `worker/out/Release/mediasoup-worker`, and record the compiler, the flags and every subproject archive hash.

Do not take a worker from any other source.

## 3. Verify before executing (all must pass; run `scripts/medialab/mediasoup-candidate-acceptance.sh --verify-only`)
1. **SHA-256:** `sha256sum <worker>` equals the SHA-256 supplied with the artifact by the owner (passed as `EXPECTED_WORKER_SHA256`). No value means no run.
2. **Provenance record:** `WORKER_PROVENANCE` points to a non-empty file naming the acquisition route or source and the approver (§2). The runner refuses without it.
3. **File type:** `file <worker>` reports an ELF 64-bit x86-64 executable. Not setuid/setgid. Owned by root or the invoking user (the runner checks the uid). Mode `0755` or stricter.
4. **Linkage:** `ldd <worker>` resolves every library; no `not found`.
5. **Package:** the candidate's `node_modules/mediasoup/package.json` is `3.31.0`, and its lockfile entry has the integrity in §1.
6. **Start-up:** `MEDIASOUP_WORKER_BIN=<worker>` with the candidate's Node API. `createWorker()` succeeds and `worker.pid` is set. The binary has no `--version` flag; it takes its version from the `MEDIASOUP_VERSION` the Node library passes, so start-up alone does not prove the version.
7. **Behavioural fingerprint (decisive):**
   - Run `scripts/medialab/repro/probation-shared-seq.mjs` with `REPRO_DELAY_MS=100`, 6 trials, plain RTP and then SRTP.
   - **A 3.31.0 worker must show:** no reseed of C1's probation sequence when C2 is created; no shared counter (each transport's SSRC-1234 sequence contiguous); zero `index too old` warnings.
   - **The 3.26.0 worker (`4e43d409…552c4`) fails this** (4/4 shared counter; 3/6 SRTP refusals). It is the negative control and must be run alongside.

## 4. Record for the evidence log
Worker path, SHA-256, `file` output, `ldd` output, acquisition route and approver, the candidate worktree HEAD and lockfile hash, Node version, the reproducer output for both workers, and the time.

## 5. Then run the acceptance plan
- **Prerequisite:** `/var/tmp/wtM31` was created at `42c27d4a`, before the runner, the reproducer and `imp04diag.mjs` existed. Before a run, create or advance a candidate worktree to an integration HEAD at or after `9166b29c`. Re-apply only the exact pin (`server/package.json` `"mediasoup": "3.31.0"` and the matching single lockfile entry), then build server and client. The runner refuses (BLOCKED) if these files are missing.
- `scripts/medialab/mediasoup-candidate-acceptance.sh` (see its header). It runs strictly serially on the exclusive media lab.
- The 3.26.0 baseline results stay in `MEDIA11-ROOT-CAUSE.md`. Candidate results are recorded in a separate section, never merged into the baseline tables.

## 6. Unblock checklist: what the owner must supply (status 2026-11-07: none supplied)
The gate stays **BLOCKED** until all four exist. Nothing else can stand in for them: no mock worker, no unofficial build, no 3.32.x.
1. **The worker executable:** `mediasoup-worker` for mediasoup **3.31.0**, Linux x86_64 (`linux-x64-kernel6`), from one of the three routes in §2.
2. **Its expected SHA-256**, recorded by the owner from the publisher's release or the mirror's record, not computed from the file received. It goes into `EXPECTED_WORKER_SHA256`.
3. **A provenance record** (`WORKER_PROVENANCE`): the route, the source URL or mirror path, the time, and the approver's name. For a source build, add the compiler, the flags and every meson subproject archive hash.
4. **Approval to use the exclusive media lab** for the serial acceptance run (§5). It takes about 10 minutes per IMP-04 attempt; six attempts as in the 3.26.0 baseline.

After that:
- `--verify-only` (§3) must pass in full.
- The reproducer fingerprint (§3.7) must differ from the 3.26.0 negative control, which is run alongside.
- Only then does IMP-04 run.

A 3.31.0 worker that passes §3 proves only that the shared-buffer defect is gone. Whether IMP-04 recovers with 3.31.0's (unchanged) estimator is the separate question that §5 answers.
