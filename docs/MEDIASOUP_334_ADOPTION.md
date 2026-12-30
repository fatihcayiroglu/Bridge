# mediasoup 3.34.0 adoption and MEDIA-11 status (2026-12-22)

- **Decision (owner, 2026-12-22):** adopt mediasoup **3.34.0** (exact pin, `server/package.json`) with the `tar` override at **8.1.3**.
- **Update, 2026-12-24:** with the estimate release (`e6746304`) the hosted gates were met in 20 of 20 cycles; see *With the estimate release* below. The owner decided the same day to keep MEDIA-11 **open**: its cost for the sound and real networks are not measured. The rest of this page is the state of 2026-12-22, without it.
- **MEDIA-11 (2026-12-22):** **open, unresolved recovery defect.** 3.34.0 alone does not pass the MEDIA-11 acceptance gates on the hosted media lab. No threshold was changed and no MEDIA-11 gate is claimed as passing.
- **Update, 2026-12-30:** the `tar` override moves from 8.1.3 to **8.2.3** in the root, server and desktop locks. Four high-severity advisories published after the decision cover `tar` 8.1.5 and older (GHSA-2h56-6pjq-xv8m, GHSA-5vw7-xqq4-x9hg, GHSA-q6pp-gp3x-fc7h, GHSA-qxp6-2fh7-hvwj), so the audit gate failed. 8.2.3 keeps `extract({ input })`, the call mediasoup's install uses, and still meets mediasoup 3.34.0's `tar ^8.1.3`. mediasoup stays at 3.34.0.
- **Supersedes:** the 3.31.0 pin and `docs/MEDIASOUP_331_WORKER_ACQUISITION.md` (kept as history).

## Why 3.31.0 could not stay

The server lock carries the `tar` 8.1.3 override, because every `tar` 7.x release has high-severity advisories that are fixed only in 8.0.0. mediasoup is the only `tar` consumer in the server tree. mediasoup 3.31.0's postinstall calls `res.body.pipe(tar.extract(...))`, but `tar` 8's `extract()` returns a Promise. So the postinstall threw, npm silently dropped the optional package, and the server fell back to P2P ("mediasoup paketi yüklü değil"). On CI, that made the Android SFU journeys P03, P04, V02 and P07 fail.

mediasoup 3.33.0 and later declare `tar ^8`. 3.34.0 (`tar ^8.1.3`) installs its worker under the existing override, and the server audit stays at 0.

## Evidence

All runs use `media-evidence.yml` on GitHub-hosted `ubuntu-latest`, as root. Each sequence was one full run (`e2e,turn,impair,netchange,failover,lifecycle,authz,multiuser,soak,imp04diag,media11`, soak 20 min) followed by `media11`-only runs, with 5 requested cycles per run. Acceptance thresholds are the ones in the scenario code, unchanged.

### MEDIA-11 cycles (64 kbit/s squeeze, then clear; gate: resume ≤ 15 s in every cycle)

| | 3.34.0 candidate | 3.26.0 on the same lab code |
|---|---|---|
| Branch / commits | `sync/bridge-20261220` `fb7872ec` (runs 1–2), `cc0f90ca` (runs 3–4) | `lab/mediasoup-326-baseline` `b78cd127` (measurement-only, never merged) |
| Runs | 50870916781, 50882693408, 50884601779, 50885779104 | 50884015943, 50897371146 (run 3 cancelled at the owner decision) |
| Cycles measured (M11-04) | 10 of 20 requested | 4 of 10 requested |
| M11-01 A→B resumed ≤ 15 s | **2 / 10** — FAIL | **0 / 4** — FAIL |
| M11-02 B→A resumed ≤ 15 s | **6 / 10** — FAIL | **2 / 4** — FAIL |
| A→B reached 640×480 within 60 s | 2 / 10 | 0 / 4 |
| B→A reached 640×480 within 60 s | 6 / 10 (22.3–25.3 s) | 2 / 4 (26.4–27.5 s) |

A cycle that stays stalled for more than 60 s keeps the next cycle from warming to full resolution, which ends the run early (M11-04). That is why fewer cycles were measured than requested. In the stalled A→B cycles, often no SFU probation packet reached the receiver within 60 s. That matches the root cause documented in `docs/MEDIA_RELIABILITY.md`: an estimate stuck at its floor that nothing probes again.

### With the estimate release (2026-12-24)

Same workflow, same scenario code and thresholds, mediasoup 3.34.0, server code of `e6746304` (no change to `server/` that touches media since). Four runs, each on its own hosted machine: 51469201654, 51474387901, 51474406047, 51478671410.

| | without (above) | with `estimateRelease.ts` |
|---|---|---|
| Cycles measured (M11-04) | 10 of 20 requested | **20 of 20** |
| M11-01 A→B resumed ≤ 15 s | 2 / 10 | **20 / 20** (3.0–11.2 s) |
| M11-02 B→A resumed ≤ 15 s | 6 / 10 | **20 / 20** (3.0–8.1 s) |
| A→B reached 640×480 within 60 s | 2 / 10 | 20 / 20 (4.0–25.3 s) |
| B→A reached 640×480 within 60 s | 6 / 10 | 20 / 20 (22.4–26.4 s) |

The first probation packet reached the receiver 1.0–5.1 s after every clear; without the release it often did not come within 60 s.

The other scenarios ran once with it (51445636508, `e6746304`): 77 PASS, 0 FAIL, IMP-04 included.

`73e1d3fb` changed how the release steps after a lift that filled the queue, because the sound paid for it. Four more hosted runs with that change (51598578224, 51598587837, 51598597448, 51598607795): again **20 of 20** cycles both ways, A→B 3.0–10.1 s, B→A 4.0–9.2 s.

What the probing costs the sound is measured in `docs/MEDIA_RELIABILITY.md`: nothing found at 300 kbit/s and above, a cost that remains at 150 kbit/s.

Not shown by this: real networks, phones, more than two people on a bad link.

### Full scenario matrix (run 1 of each sequence)

| | 3.34.0 (`50870916781`) | 3.26.0, same lab code (`50884015943`) |
|---|---|---|
| Summary | 78 PASS / 3 FAIL / 0 BLOCKED | 76 PASS / 5 FAIL / 0 BLOCKED |
| Failures | M11-01, M11-02, M11-04 | IMP-04 (both variants), M11-01, M11-02, M11-04 |
| e2e, TURN, impairment, netchange, failover (incl. FO-05 worker kill), lifecycle, authz, multiuser, 20-min soak | PASS | PASS |

The soak gates (SOAK-01: no unbounded growth in server RSS, fds or sockets, Redis keys, or client PCs, tracks or heap; SOAK-03: everyone still hears everyone) pass on 3.34.0. The lab reports no separate CPU gate.

### Other runs, kept for completeness

- `main` at `c061d72f` (mediasoup ^3.26.0, older lab code): run `50870934957` scored 77 PASS, then crashed because `main` lacks the `imp04diag` scenario. Run `50881984542` crashed because `main` lacks `media11`. Those runs can't answer the MEDIA-11 question.
- PR #755 CI on `cc0f90ca`: all required checks pass, including the Android emulator journeys P03/P04/V02/P07 on the real SFU, and iOS.

## Relation to earlier evidence

- **3.31.0, local lab (P7 register A13, 2026-11-23):** passed both 10-cycle 64 kbit/s batches (20/20 ≤ 15 s), with zero SRTP replay warnings in the paired fingerprint. 3.31.0 has **not** been run on the hosted lab, because its worker cannot install under `tar` 8.
- **3.26.0:** passed MEDIA-11 on the local lab in P7 (r2–r6 of six attempts), but fails it on the hosted lab above.
- So the hosted lab reproduces MEDIA-11 far more often than the local lab did. 3.34.0 was **not** compared with 3.31.0 on the same lab. On the same hosted lab, 3.34.0 did as well as or better than 3.26.0 on every measure above.

## What is not proven

- That 3.34.0 without the estimate release meets the MEDIA-11 gates on any lab. It does not on the hosted lab.
- 3.34.0 against the 3.31.0 local-lab result (different lab, different worker route).
- **Worker provenance:** CI uses mediasoup's own postinstall download of the 3.34.0 prebuilt worker. No owner-recorded worker SHA-256 exists yet (see the 3.31.0 procedure, §1, for the record format).
- MEDIA-11 sample sizes on 2026-12-22: 10 candidate cycles and 4 baseline cycles, fewer than the 20 the gates call for. The 20 of 2026-12-24 have no baseline of the same day.

## Evidence retention

The `medialab-report` artifacts and run logs of every run above were downloaded and are kept by the owner outside the repository. The GitHub artifacts expire with the workflow's retention period; the run IDs above identify them.
