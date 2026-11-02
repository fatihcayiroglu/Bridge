# Current P7 native evidence integration — 2026-11-02

This isolated development candidate preserves the two independently tested
follow-ups to #726 (`4903145494c1ff95820a00ddc66909145781a7ee`):

| Source | Preserved head | Behavior |
| --- | --- | --- |
| #729 | `1f59270b46948b79e6ed590483c053d6f2a76398` | Retain bounded structural Wayland evidence before temporary logs disappear, including the original smoke result. |
| #730 | `2609a8f3177e5c0cda4f1c74a26524b83ba55b51` | Require actual internal iOS dispatch when the XCTest driver is enabled, and retain markers from the generated Swift source actually compiled. |

Explicit merge commits preserve both histories. Server files and migrations are
identical to #726. Android product sources, authentication, entitlements and
Abuse Lab behavior are unchanged. #375 is not an ancestor. No production merge,
deployment or production database action is authorized by this integration.
Main was verified at `c061d72fee43a23a068a86c6d8f9726c44ad6f41`.

Local validation on the combined source:

- Exact locked root/Electron installs using npm 11.19.0, without install scripts.
- Required plugins/client/mobile builds, then **166/166 mobile tests** and
  **57/57 Electron tests**; zero failures/skips.
- **130/130 source contracts**, zero failures/skips; test ownership reports
  zero orphan files. The first ownership invocation used a nonexistent command;
  its failure is retained separately from the corrected verifier result.
- Electron TypeScript, both workflow YAML structures, JavaScript/Bash syntax and
  diff checks pass. Generated tracked web build outputs are retained separately
  as a patch rather than included as unrelated source changes.
- Root/server/Electron/E2E audits pass the existing high-severity gate: no high
  or critical findings. Moderate/low advisories remain; this is not a clean
  vulnerability audit or a security-closure claim.

These local tests do not execute XCTest, a real Wayland compositor or native
Windows/macOS packaging. The successful source runs (#729 desktop 41352389910,
#730 iOS 41356707692 and #726 full Quality Gate 41351002859) establish their own
heads only. The new combined head requires fresh CI and review. Retain first
failures and cancelled/unexecuted work with their original classifications.

P7 and #321/#209 remain open. Missing internal dispatch must fail I07 under the
real driver; an accepted alert, foreground app or build is insufficient. A
successful later run does not explain intermittent delivery/FrontBoard failures
or historical Wayland #416. iOS 16.4, physical phones, full native auth/APNs/calls,
Android version coverage and startup targets remain unqualified. The database
clock-only INSERT-to-durable-COMMIT gap and the other lifecycle/cleanup limits in
`P7_D2_MESSAGE_WRITE_FENCE.md` remain unsatisfied. Human review, explicit owner
approval and final main verification are still required before production
integration; #375 must not be imported or merged without that approval.

## Verified console-probe correction

The first combined iOS run41405678793 on `b85dab6b` failed I07 on iOS26.2,
while iOS18.5 passed. iOS26.2's real XCTest and native URL receipt/proxy stages
passed. Artifact13124400299 (SHA256
`700d5c2080ace0b0a2036fb5bb09a05c70f3f13835d212ab316caef2e74f1833`)
retains the actual dispatch line. Its generated Swift hash also matches the
retained source manifest. Do not relabel that first failure as passed.

The exact retained files reproduce a quiet-pipeline false negative: across20
local observations, grep found the marker every time but cat exited141 once.
Under pipefail that successful observation becomes a false condition. The
reader now greps both files directly for readiness, the existing dispatch poll
and final classification. Missing actual dispatch still FAILs I07. No timeout,
URL retry, relaunch, JS injection, native behavior or classification is relaxed.

Five executable Bash/Node regressions cover the large-log SIGPIPE hazard,
positive direct reads, absent dispatch despite native markers, literal matching,
missing evidence and production wiring. Combined mobile tests171/171, focused
iOS tests29/29 and source contracts130/130 pass, with zero skips. The new Bash
regressions also run on each real macOS matrix job. New exact-head native CI is
required. Retained-file contents do not establish when the line arrived during
the original run, nor explain every historical delivery/FrontBoard failure.
