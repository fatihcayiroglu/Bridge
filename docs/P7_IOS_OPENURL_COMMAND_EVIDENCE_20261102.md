# P7 iOS primary URL command evidence — 2026-11-02

## Retained failure and missing observation

Draft #736 exact `3c89a1c3ac299469903a5f04a7d28c8c0ad902da` native run
41419267152 fails I07 on both iOS18.5/Xcode16.4 and iOS26.2/Xcode26.2.
Each runtime passes one real confirmation XCTest, but neither retained console
observes native URL receipt, proxy acceptance or actual JS dispatch. The generated
Swift source matches its SHA256 manifest; fixed NSLog launch/resign/active markers
work. Both built plists register the expected scheme and have no SceneManifest.
This narrows the investigation without proving the precise platform cause.

The primary `simctl openurl` command previously piped its output into `tail` and
discarded the resulting status with `|| true`. The evidence therefore did not
retain the actual command exit code or its full output. System routing, successful
command completion, actual native receipt and JS dispatch are distinct boundaries.

## Change

Keep exactly one primary URL, the same 120-second limit and the same independent
I04/I07/I08 assertions. Before tail handling, save full stdout/stderr in
`primary-openurl.log` and actual exit status, elapsed seconds and configured limit
in `primary-openurl.json`. Continue printing the same final three output lines.
The existing artifact upload retains these files on success or failure.

Zero exit status is not delivery proof. A nonzero code alone is not proof of a
timeout or platform cause. No failure is converted to PASS, no extra URL is sent,
and no deadline, UI prerequisite, poll budget or application behavior changes.
The separate legacy diagnostic URLs are unchanged; these files identify only the
primary fixed smoke URL, not arbitrary authentication/user payloads.

## Verification and limits

- Original production-phase controls: 1 passed / 3 failed / 0 skipped. All three
  commanded exit-code variants lost their metadata/output evidence.
- Tests execute the actual Bash command phase with native-command stubs for
  exit0/17/142; they check exact one-request/120-second bounds, actual status
  capture, complete output retention and unchanged three-line tail. They do not
  simulate a successful native delivery or prove a real watchdog timeout.
- First unprepared full mobile invocation: 162 passed / 1 freshness failure /
  22 NOT EXECUTED because the packaged web root had not been built. Preserve this
  JSON/log as failed/unprepared evidence; it is not a zero-skipped success.
- Build required plugin/client/mobile assets before final full mobile tests.
  The first built Windows check then passed184 but failed the byte-exact
  freshness assertion: Git's checked-out bridge JS had CRLF, whereas actual
  esbuild output has LF. Normalizing solely for diagnosis made the bytes equal;
  the assertion was NOT normalized or weakened. Regenerate with the actual
  compiler and repack before final verification. Retain both failed invocations.
  Record final local counts, source contracts and exact-head native CI in the PR.
- Mac compilation, actual command results and native I07 delivery remain
  NOT EXECUTED for this new source until its independent CI matrix completes.

This is a diagnostic child of #736, separate from server #737/#741/#742/#743.
Original first failures and histories remain intact. Keep #209/#416/P7 and native
acceptance open; no physical-device, minimum-OS, native auth/recovery or startup
target claim. No production delegate/routing feature, authentication weakening,
#375 import, Abuse Lab B1 change, main merge, deployment or production data access.
