# ADR-0015: Rust + GPUI is the target production desktop architecture

**Status:** Accepted by the project owner, 2026-12-10. Supersedes ADR-0014 **D2 only** (desktop shell). ADR-0014 D1, D3 and the rest stay in force. (ADR-0014 D3, the phones, was later superseded by [ADR-0018](ADR-0018-native-mobile-clients.md) on 2026-12-27; the phones share this desktop's Rust crates.)

**Decision record:** owner instruction "Bridge — Official Rust + GPUI Migration Decision", 2026-12-10, quoted in [OWNER-DECISION-REPORT.md § 0](p7-p10-offline/OWNER-DECISION-REPORT.md).

## Decision

1. **Rust + GPUI is the primary desktop development target.**
2. **Electron is the temporary compatibility and rollback client.** It stays built, tested and shippable until the GPUI client meets every mandatory acceptance criterion below. It is removed only after that.
3. **The shared Rust core (`rust/`) is the foundation of native desktop functionality:**
   - storage, crypto and sync (`bridge-core`);
   - networking (`bridge-net`);
   - media (`prototypes/gpui-client/bridge-voice`, to be promoted).
4. **Web, mobile and server architectures are unchanged** unless separately authorised. (Mobile was, on 2026-12-27: [ADR-0018](ADR-0018-native-mobile-clients.md).)
5. **Candidate `bridge-codex-native-takeover-20261209b` and its acceptance evidence are preserved.** It remains the production reference and rollback.

## Context

The evidence before the decision is in [DESKTOP-ARCHITECTURE-COMPARISON-20261210.md](p7-p10-offline/DESKTOP-ARCHITECTURE-COMPARISON-20261210.md). The engineering recommendation there (section 7) was to keep Electron. The owner chose GPUI as the target architecture instead. The open risks recorded there become migration work items, not reasons to stop:
- GPUI has no measured hardware-GPU result.
- On Windows, GPUI ran at 12 fps on the WARP software renderer.
- The GPUI client has no video or screen share yet.
- No NVDA, Orca or VoiceOver run has been made.
- The accessibility support is a local GPUI patch.

## Mandatory acceptance before Electron is replaced

Electron is replaced only when all of the following hold for an immutable GPUI candidate:

1. **Feature parity with the production client**, implemented against the real server contracts, with no placeholder or simulated features:
   - authentication and account management;
   - servers, channels, roles and permissions;
   - direct messages and group conversations;
   - real-time messaging, reactions, threads and attachments;
   - voice, video and screen sharing, including multi-user media and network recovery;
   - Draw Together, Chess and Watch Together (Watch Together scheduling and mounting stay owner-restricted as before);
   - notifications, search and moderation;
   - federation and identity portability;
   - encrypted local storage, local-first offline operation and CRDT sync;
   - accessibility and internationalisation;
   - native window management, tray and shortcuts;
   - automatic updates and secure installation.
2. **Acceptance gates:** PRODUCT, NATIVE, RUST, AUDIO and MEDIA-11 acceptance pass on the candidate. The P0 integrity rules are unchanged:
   - no unjustified skips;
   - no weakened assertions;
   - no fabricated evidence;
   - no reduced coverage or audio-latency thresholds;
   - no security policy bypasses.
3. **Real end-to-end media:** voice, video and screen share are verified against a real SFU, not mocked.
4. **Accessibility:** NVDA (Windows), Orca (Linux) and VoiceOver (macOS) are verified on real sessions.
5. **Reproducible physical-GPU benchmarks** on Windows, Linux and macOS, using the desktop-bench workloads and the native Linux kit's pass marks.
6. **A signed installer with automatic update and rollback,** at the policy level of `docs/DESKTOP_AUTO_UPDATE.md`.

## Engineering rules

- **GPUI dependency:** pinned and reproducible. Today that is `gpui 0.2.2`, vendored in `prototypes/gpui-spikes/vendor/gpui`, with its patches listed in `PATCHES.md`.
  - A maintained fork is introduced only where upstream lacks something required, such as AccessKit and the Windows rendering fixes.
  - Each fork change records its upstream status, the upstream version it tracks, and its security-update procedure.
- **Production location:** the desktop client lives in `prototypes/gpui-client/` until a coordinated move to a non-prototype path. That move is one integration step, done when no workstream holds a lock on that tree.
- **Electron remains the rollback** throughout. `electron/` and its gates are not removed or weakened.
- **Constraints:** no new paid resources and no GitHub push. Timing-sensitive work runs isolated.

## Consequences

- The media matrix gains a native engine (libwebrtc or webrtc-rs) next to Chromium. The two must pass the same MEDIA-11 scenarios.
- Update signing moves to a new scheme for the GPUI client. Electron's chain stays in place for the rollback client.
- The effort is large. The spike estimate is 38–56 engineer-weeks for text input, accessibility, media and screen share alone, before the rest of the UI. Progress is tracked in TAKEOVER-STATUS.md and the roadmap.
