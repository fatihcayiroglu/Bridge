# Desktop shell benchmark prototypes

Isolated prototypes. None of this is product code and Electron remains the production shell (ADR-0014).

## The shared workload

- 10,000 seeded messages (`generate-fixture.mjs`, seed 1): avatar colour, author, time, one line of text, an attachment chip on every 20th.
- One 1200 x 800 logical-pixel window, 64 px rows, a virtualised list.
- Phases: first frame with rows, 5 s idle, 10 s scripted scroll at 3,000 px/s, 5 s idle, exit.

Each app reads `BENCH_FIXTURE_DIR` and appends lines to the file named by `BENCH_OUT`:

    first_frame <unix ms>
    scroll_start <unix ms>
    scroll_end <unix ms>
    frames <comma-separated frame intervals in ms during the scroll>
    done <unix ms>

`run-benchmark.ps1` launches the candidates interleaved and samples each process tree.

## Not covered

Network, authentication, media, accessibility, installers, signing and updates. A result here says how a
shell or toolkit draws and scrolls this list on this machine, nothing more.

## Dependencies since the measurements

The GPUI numbers in `docs/p7-p10-offline/DESKTOP-ARCHITECTURE-*.md` were measured with `gpui-app` as committed in
`35beca4b` (`Cargo.lock` SHA-256, CRLF checkout, `efd8c3c9b4828f824e9228507e5de4ce978f5466bc9bcd8641cf63c758e69cd9`).
On 2026-12-22 its `taffy` went 0.9.0 → 0.9.2, which takes `grid` 0.18.0 → 1.0.1 (GHSA-38c5-483c-4qqp). The
benchmark was not run again: use that commit to reproduce the numbers, and do not compare them with a build of today's lockfile.
