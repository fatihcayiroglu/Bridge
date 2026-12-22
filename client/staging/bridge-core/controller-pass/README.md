# Bridge Controller Pass — experimental P8 host-side permission gate

**Status: staged proof-of-contract only. NOT wired into Bridge production, IPC, WebRTC or native input.**

`session.ts` provides a host-controlled, one-controller state machine that requires explicit approval, exact stream and authenticated viewer identity, fresh packet sequencing, a short grant lifetime, native game-process identity and local foreground checks. It denies high-privilege keyboard shortcuts and caps input events. On pause, revoke, process change, disconnect and stream end it synchronously requests release of all held remote inputs.

The host must call `sweep()` periodically to expire grants even when there are no packets. Input packet timestamps must be calibrated to the host clock domain by the transport (or supplied by a trusted ingress layer); arbitrary remote wall-clock timestamps are not reliable.

It makes no claim to safely inject keyboard/mouse input into games. Before a production integration the following must be implemented and verified:

1. **Signaling authentication and authorization:** the server must verify the requester's identity and membership in the exact stream, authenticate the controller on each packet and enforce a unique active grant across nodes. Viewer-provided `peerId` is never authoritative.
2. **Trusted host adapter:** capture canonical executable path and OS process start identity; ensure the selected game window is foreground, in an unprivileged desktop, before **each actual injection**, preventing a check/use race. Reject OS dialogs, elevated windows, other application windows and lock screens. Never use kernel drivers or evade anti-cheat.
3. **Transport** (native client: `rust/bridge-controller-pass/src/e2e.rs` and `prototypes/gpui-client/bridge-voice/src/control.rs`, end-to-end encrypted through the media server; not wired to this TypeScript module)**:** versioned authenticated WebRTC DataChannel with ordered signaling/grant revocation, session bind, secure expiration and stream teardown. `authorizeInput` is defense in depth, not transport authorization.
4. **Input cleanup:** OS adapter must track held buttons and release them synchronously on revoke, pause, process change, stream termination, account switch or device disconnect. A failed native release is a critical incident and should not be silently ignored.
5. **Host UI:** explicit per-request consent; highly visible controller identity, pause, revoke and emergency takeover controls. Feature must be disabled by default.
6. **Real-device acceptance:** windows-native test app and games compatibility, per-OS permissions, multi-device sessions, reconnect, latency, hostile/forged packets and stuck-key tests before production enabling.

Run the offline contract tests in Node 22+:

```sh
node --experimental-strip-types --test client/staging/bridge-core/controller-pass/tests/session.test.mjs
```

No npm dependencies or service secrets are required for the host-side contract tests. These tests do NOT establish working game streaming or input injection.
