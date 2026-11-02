# Native Wayland evidence for issue416

The original failing job120919864685 in run40110110689 timed out at the
unchanged 60-second real toplevel/configure gate. Its retained tail includes
the GDK missing-seat warning but no proof of the cause. A later green cannot
resolve that failure. The smoke still uses the installed DEB, native Wayland,
headless Weston, an unset X11 DISPLAY and the OS sandbox.

The CI-only collector persists structural observations before the temporary
profile and raw logs are deleted. It reads at most1MiB per log (head/tail when
truncated), retains at most80 first/last events, and emits fixed event kinds
and counts. Raw titles, URLs, credentials, paths, environment, profile state
and arbitrary log lines are never exported. Missing/truncated input is explicit.
The original smoke exit status is retained; collector failure makes an otherwise
successful smoke fail. No inferred seat or root-cause PASS is emitted.

The workflow uploads the JSON after either a passed or failed Wayland step.
Node/Jest regression tests exercise valid/absent seats, missing windows, both
protocol object formats, sensitive input, bounded retention and failed/truncated
collection. The collector is not shipped in the packaged application's file set.

This improves next-failure evidence only. It does not add a compositor/input
seat, change package behavior, relax a timeout/assertion, retry the smoke,
prove physical desktop UX or close issue416/P7. Controlled compositor/seat
comparisons and a causal reproduction remain outstanding.
