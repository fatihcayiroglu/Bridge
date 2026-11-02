# Controlled iOS simulator evidence

The original #720 run41297530956 failed FrontBoard launch despite successful
install/container lookup. #721 at aee42c4a ran41300688362: I01/I02/I03/I04
passed, I07 remained UNVERIFIED behind the OS's Open in Bridge confirmation
alert. Launch took414s; bridge readiness428s. A passing changed-head run
does not establish the earlier FrontBoard root cause is fixed.

The #721 registry artifact identifies iOS26.2 (iOS_23C54) while its build
log identifies Xcode16.4/SDK18.5. The selector previously chose a lexically
latest installed runtime independently of Xcode. This is a reproducibility
defect, NOT proof that this pairing caused FrontBoard NotFound or is forbidden
by Apple. Both facts must stay separate.

The matrix now records and pins Xcode16.4/SDK18.5/runtime18.5 and
Xcode26.2/SDK26.2/runtime26.2. The same deterministic selector is used for
early boot and smoke; no other OS may substitute for a missing requested
runtime. Missing toolchain/runtime fails the job and means native acceptance
was NOT EXECUTED, never PASS. Both versions run independently (fail-fast false).
The runner manifest lists these installations; future image removal must be
an explicit matrix update, not a silent fallback.

Sources: [exact runner image inventory](https://github.com/actions/runner-images/blob/macos-15-arm64/20261028.0489/images/macos/macos-15-arm64-Readme.md),
[Apple Xcode system requirements](https://developer.apple.com/xcode/system-requirements).

No launch retries, delays, signing/entitlement/privacy changes, assertion
relaxation or app feature changes are introduced. Original I02/I03/I04/I07
verdicts remain authoritative. Toolchain, runtimes, selected device, built
Info.plist, OS/console logs and per-version screenshots are retained. This
is controlled simulator evidence, not the complete OS/device matrix or a
physical-device/performance acceptance. I07 still requires genuine UI
automation/operator confirmation before dispatch can be claimed verified.
