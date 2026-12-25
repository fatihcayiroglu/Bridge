# Master directives

The owner's directives, kept so that nobody has to rely on a conversation. What they ask for is tracked in
[`MASTER-REQUIREMENTS-MATRIX.md`](MASTER-REQUIREMENTS-MATRIX.md); what comes next is in [`MASTER-ROADMAP.md`](MASTER-ROADMAP.md);
where the work stands is in [`DEVELOPMENT-HANDOFF.md`](DEVELOPMENT-HANDOFF.md).

| # | Directive | Given | Original text |
|---|---|---|---|
| 1 | Master Development Directive | 2026-12-24 | **not in this repository** |
| 2 | Production-Grade Native UI/UX Redesign | 2026-12-24 | **not in this repository** |
| 3 | Appearance Studio | 2026-12-24 | **not in this repository** |
| 4 | Advanced Differentiation and Ecosystem Expansion | 2026-12-24 | **not in this repository** |
| 5 | Modular Architecture, Resilience and Next-Generation Social Experience | 2026-12-24 | **not in this repository** |
| 6 | Remaining Security, Reliability and Performance Gaps | 2026-12-24 | **not in this repository** |
| 7 | Production Readiness and Product Launch | 2026-12-24 | **not in this repository** |
| 8 | Master Development Continuation and Complete Project Takeover | 2026-12-24 | below, unchanged |
| 9 | Continuation, macOS Validation and Remaining Implementation Gaps | 2026-12-25 | below, unchanged |

The texts of 1 to 7 were given in conversations on another computer. No file, commit message or document here
holds them, so they are not quoted or reconstructed. What was taken from them is the content of `MASTER-ROADMAP.md`,
which was written from them the same day, and directive 8, which sums them up and says that it neither replaces nor
narrows them. **The owner can add the originals here**; until then a requirement that was only in them and in
neither of these two may be missing.

## 8. Master Development Continuation and Complete Project Takeover

> BRIDGE — MASTER DEVELOPMENT CONTINUATION AND COMPLETE PROJECT TAKEOVER DIRECTIVE
> 1. Project identity and continuation
> Continue developing Bridge as a complete, original, next-generation social, communication, gaming, collaboration and community platform.
> Repository: https://github.com/fatihcayiroglu/Bridge
> Active development branch: `feat/p7-p10-continuation`
> Last known commit: `83c97551945f11c81d3e8ce89dc8f2617ae890de`
> I have changed computers. This is a continuation of the existing development effort, not a new project, migration or rewrite.
> Before modifying anything:
>
> * Fetch and inspect the latest GitHub state.
> * Check the current branch, HEAD, remotes, working tree and running development processes.
> * Check whether another computer or agent is still actively modifying the same branch.
> * Preserve all existing local work, uncommitted changes and backups.
> * Do not resume development from an outdated November worktree.
> * Do not blindly merge old local histories into the current branch.
> * If concurrent development cannot be ruled out, perform read-only inspection until coordination is established.
> * Use the latest verified active branch as the development baseline.
> * Do not create competing long-lived development branches.
> * Keep `main` stable.
>
> 2. Recover the complete development roadmap
> Read and reconcile all relevant project documents, including:
>
> * `docs/MASTER-ROADMAP.md`
> * `ROADMAP.md`
> * `docs/P7_TRUST_SOCIAL_FOUNDATION.md`
> * `docs/P7_CLOSURE_REGISTER.md`
> * `docs/P7_OWNER_DECISION_REGISTER.md`
> * `docs/p7-p10-offline/REQUIREMENTS-MATRIX-P8-P10.md`
> * `docs/p7-p10-offline/CLOSURE-REGISTER.md`
> * `docs/p7-p10-offline/ARCHITECTURE-DECISIONS-PENDING.md`
> * `docs/p7-p10-offline/OWNER-DECISION-REPORT.md`
> * `docs/ADR-0015-rust-gpui-desktop-target.md`
> * `docs/ADR-0016-end-to-end-encryption-mls.md`
> * `docs/p7-p10-offline/NATIVE-UI-PERFORMANCE-20261224.md`
> * `docs/MEDIASOUP_334_ADOPTION.md`
> * `docs/BACKUP-RESTORE.md`
> * `docs/COST-MODEL.md`
> * `docs/HELP.md`
> * `docs/legal/`
> * All other relevant architecture decisions, handoff records, acceptance registers and test evidence.
>
> Recover the seven recent development directives:
>
> 1. Master Development Directive.
> 2. Production-Grade Native UI/UX Redesign.
> 3. Appearance Studio.
> 4. Advanced Differentiation and Ecosystem Expansion.
> 5. Modular Architecture, Resilience and Next-Generation Social Experience.
> 6. Remaining Security, Reliability and Performance Gaps.
> 7. Production Readiness and Product Launch.
>
> Preserve all original P7–P10 requirements, expanded requirements, subsequent owner decisions and previously approved features.
> This directive supplements existing requirements. It does not replace, narrow or cancel them.
> Create or maintain:
>
> * `docs/MASTER-DIRECTIVES.md`
> * `docs/MASTER-REQUIREMENTS-MATRIX.md`
> * `docs/MASTER-ROADMAP.md`
> * `docs/DEVELOPMENT-HANDOFF.md`
>
> Every requirement must have a stable identifier, implementation status, acceptance criteria, dependencies, evidence and remaining work.
> Preserve the original directive texts when available. Explicitly identify unavailable original texts instead of inventing them.
> 3. Mandatory architecture decisions
> Always choose the best technology based on measurable performance, security, reliability, maintainability and portability.
> Desktop
>
> * Rust + GPUI is the primary production desktop architecture.
> * Do not develop new Electron features.
> * Electron is only a temporary compatibility and rollback client.
> * Remove Electron only after mandatory native acceptance on Windows, Linux and macOS.
> * Avoid unnecessary WebViews, browser runtimes and duplicated implementations.
> * Prefer native hardware acceleration and efficient Rust implementations.
>
> Server, web and mobile
>
> * Keep Node.js/TypeScript for the server, Svelte for the web and Capacitor for mobile unless measured evidence supports a superior alternative.
> * Do not perform unnecessary framework migrations.
> * Preserve existing APIs, data integrity and compatibility.
> * Use shared Rust cores where appropriate.
> * Use WebAssembly where it provides measurable portability or performance advantages.
> * Keep game rules and protocol behavior consistent across platforms.
> * Evaluate wgpu, Rapier and other technologies through benchmarks rather than assumptions.
>
> Bridge must remain one coherent product. Product domains are not automatically separate applications, repositories or microservices.
> 4. Complete P7–P10 development
> Continue every unfinished original and expanded P7–P10 requirement.
> P7 — Trust and social foundation
> Complete:
>
> * Encrypted local-first storage.
> * Offline messaging and synchronization.
> * CRDT-based synchronization where appropriate.
> * Secure account recovery.
> * Portable identities and communities.
> * Privacy-preserving data export and deletion.
> * Anti-spam, anti-raid and abuse protection.
> * Risk-adaptive security.
> * Moderation and appeals.
> * Metadata minimization.
> * PostgreSQL scalability.
> * Complete security and privacy acceptance.
>
> P8 — Next-generation communication
> Complete:
>
> * QUIC and WebTransport evaluation.
> * Transport abstraction and secure fallback.
> * Network switching and connection migration.
> * Voice and video calling.
> * Group calls and SFU architecture.
> * AV1, VP9, SVC and simulcast.
> * Hardware encoding and decoding.
> * Screen sharing and window capture.
> * Multi-monitor support.
> * Screen-sharing audio.
> * Adaptive bitrate and resolution.
> * Jitter, congestion and packet-loss recovery.
> * Noise suppression and echo cancellation.
> * Voice messages and waveforms.
> * Optional privacy-preserving transcription.
> * Proximity and positional voice.
> * Game SDK and safe game overlays.
> * WASM bot and plugin sandboxing.
> * Secure resumable file transfers.
> * Encrypted P2P file distribution where appropriate.
> * Community relay architecture.
> * Matrix and IRC interoperability.
> * Native mobile and desktop feature parity.
>
> P9 — Global scale and resilience
> Complete:
>
> * Multi-node deployment.
> * Regional routing and failover.
> * Distributed session management.
> * PostgreSQL and Redis optimization.
> * Replication and partitioning where justified.
> * Safe zero-downtime migrations.
> * Fenced leases and reliable queues.
> * Backpressure and circuit breakers.
> * Backup and point-in-time recovery.
> * Disaster recovery drills.
> * Privacy-safe observability.
> * Capacity and cost models.
> * Sustained load and soak tests.
> * Real Android and iOS verification.
> * Cellular network testing.
> * Accessibility testing on real platforms.
>
> P10 — Social ecosystem
> Complete:
>
> * Explainable community and event discovery.
> * User-controlled social graph.
> * Community Memory.
> * Permission-aware knowledge indexing.
> * Optional AI-assisted features.
> * Shared playlists and social listening.
> * Creator tools.
> * Community analytics.
> * Moderation transparency and appeals.
> * Public developer APIs.
> * Interoperability and portability.
> * Plugin and marketplace foundations.
>
> 5. Complete Bridge product ecosystem
> Develop and integrate all previously approved product domains without sacrificing simplicity, performance or security.
> Bridge Core
> Authentication, accounts, messaging, communities, channels, direct messages, group conversations, friends, forums, threads, polls, events, scheduled messages, notifications, search, permissions, moderation, file sharing, profiles and accessibility.
> Bridge World
> Interactive social spaces, customizable rooms, avatars, movement, proximity voice, events, shared activities, world persistence, authoritative multiplayer synchronization, reconnect recovery and safe community controls.
> Preserve all previously approved world districts, customization options and social mechanics.
> Bridge Play
> Complete all ten previously approved games and their native, web and multiplayer integrations.
> Include:
>
> * Matchmaking and invitations.
> * Rankings and achievements.
> * Tournaments.
> * Spectator support.
> * Controller support.
> * Reconnect and recovery.
> * Authoritative game state.
> * Shared Rust game logic where justified.
> * Game SDK.
> * Resource-efficient rendering.
> * Anti-cheat-compatible integrations.
>
> Do not maintain permanently duplicated game rules across clients and server.
> Bridge Workspace
> Documents, notes, tasks, Kanban boards, calendars, meetings, whiteboards, shared files, version history, collaboration and local-first synchronization.
> Bridge Knowledge
> Personal and community knowledge, saved messages, notes, tags, backlinks, search, knowledge graphs, permission-aware indexing and optional AI assistance.
> Bridge Intelligence
> Optional AI features with provider abstraction, user-supplied credentials, local models where appropriate, explicit consent, permission-aware context, transparent processing and privacy controls.
> Never send private content to external AI providers silently.
> Bridge Discover
> Communities, events, interests, creators, explainable recommendations, privacy controls, opt-out and abuse-resistant ranking.
> Bridge Automation
> Visual triggers, conditions, actions, branches, schedules, variables, templates, execution history, testing, pause controls and safe import/export.
> Enforce permissions, resource limits, loop protection and anti-spam controls.
> Bridge Spaces
> Customizable gaming, work, study, social, creator, streaming, focus and minimal workspaces.
> Support layouts, widgets, pinned locations, notification rules, themes, shortcuts, audio settings and performance profiles.
> Bridge Continuity
> Secure cross-device drafts, read positions, call handoff, meeting handoff, file transfer, game continuation and notification synchronization.
> Require trusted-device verification, revocation, replay protection and explicit consent.
> Bridge Studio
> Broadcasting, scenes, capture sources, camera, audio mixer, overlays, recording, clips, captions, stream health, adaptive quality, hardware encoding and creator controls.
> Respect consent, recording indicators and platform security boundaries.
> Bridge Connect
> Official imports and exports, external integrations, webhooks, calendars, documents, developer services, Matrix, ActivityPub and other justified interoperability standards.
> Use secure credentials, scoped authorization and revocation.
> Bridge Creator
> Visual tools for bots, games, worlds, rooms, themes, forms and dashboards.
> Include safe sandboxing, versioning, undo/redo, permission manifests, asset validation and marketplace preparation.
> Bridge Media
> Watch Together, shared listening, synchronized playback, playlists, queues, host transfer, bookmarks and media libraries.
> Respect licensing, copyright, provider restrictions and DRM boundaries.
> Bridge Identity and Presence
> Community-specific profiles, avatars, biographies, privacy controls, audience previews, custom presence states, expiration times and optional social activity matching.
> Bridge Digital Wellbeing
> Focus modes, quiet hours, notification summaries, priority contacts and optional local usage information.
> Avoid manipulative engagement mechanisms.
> Bridge Labs
> Stable, beta and experimental feature channels, dependency checks, safe migrations, rollback and kill switches.
> Experimental flags must never bypass security gates.
> 6. Native UI/UX and Appearance Studio
> Build a polished, original Bridge identity rather than a Discord clone.
> Complete all native screens and interactions:
>
> * Login and registration.
> * Community navigation.
> * Channel lists.
> * Direct messages.
> * Message composer.
> * Search and command palette.
> * Voice and video interfaces.
> * Notifications.
> * Profiles and account settings.
> * Roles and permissions.
> * Moderation.
> * Games and worlds.
> * Error, loading and empty states.
>
> Appearance Studio must support:
>
> * All previously approved themes.
> * Custom colors and contrast validation.
> * Multiple layouts.
> * Drag-and-drop panels.
> * Resizable and detachable panels where technically justified.
> * Message presentation styles.
> * Typography and font scaling.
> * Backgrounds and icons.
> * Reduced motion.
> * Appearance profiles.
> * Live preview.
> * Undo/redo.
> * Apply, cancel and reset.
> * Import/export with strict validation.
> * Safe recovery from broken configurations.
> * Optional cross-device synchronization.
>
> Keep simple defaults and advanced customization separate.
> No appearance configuration may hide security warnings, consent dialogs or emergency controls.
> 7. Modular architecture
> Keep the core lightweight.
> Optional modules must:
>
> * Initialize only when needed.
> * Release resources when inactive.
> * Support explicit lifecycle management.
> * Have measurable resource budgets.
> * Expose dependency and permission information.
> * Handle cancellation and failures safely.
> * Avoid uncontrolled background processing.
> * Support safe disabling and recovery.
> * Preserve data when disabled.
>
> Provide a module manager in Control Center.
> Use process isolation when justified by security or reliability. Do not introduce unnecessary microservices or unsafe native unloading.
> 8. Adaptive performance engine
> Preserve and improve the existing performance work.
> Targets:
>
> * Idle native RAM below 100 MB under a documented baseline.
> * Idle CPU below 0.5% under a documented measurement method.
> * Cold startup below one second.
> * Local search response below 50 ms under a defined workload.
> * Responsive frame presentation, targeting below 16 ms where applicable.
> * Smooth operation on computers with 4 GB RAM.
> * Adaptive refresh rates from 60 Hz through 120, 144, 165, 240, 360 and 480 Hz and higher when supported.
> * No unnecessary rendering while idle.
> * Efficient GPU and VRAM usage.
> * Hardware-accelerated media where supported.
> * Lazy loading and bounded caches.
>
> Implement automatic, performance, balanced, battery-saving and custom modes.
> Adapt to CPU, GPU, RAM, display, battery, thermal and network conditions without excessive polling or fingerprinting.
> Latest recorded Windows baseline:
>
> * RAM: 78 MB.
> * Private memory: 30 MB.
> * GPU memory: 39 MB.
> * Startup: 0.5 seconds.
> * Display: 144 Hz with 144 FPS.
> * Near-idle CPU when nothing moves.
>
> Preserve these results and reproduce them. They are one measured workload, not proof of universal performance.
> Test image-heavy channels, calls, games, long sessions, multiple monitors, low-memory devices and real GPUs on Windows, Linux and macOS.
> 9. Bridge Control Center
> Complete unified management of:
>
> * CPU and RAM.
> * GPU and VRAM.
> * FPS and frame times.
> * Network latency, throughput and packet loss.
> * Voice and video quality.
> * Battery and thermal conditions where available.
> * Running modules and background tasks.
> * Storage and cache usage.
> * Safe cleanup.
> * Trusted devices and active sessions.
> * Recent security activity.
> * Passkeys and authentication.
> * Encryption status.
> * Privacy preferences.
> * AI provider permissions.
> * Integrations and plugins.
> * Data export and deletion.
> * Backup and recovery.
>
> Measurements must be efficient, accurate and clearly distinguish system-wide usage from Bridge-specific usage.
> Do not collect unnecessary telemetry.
> 10. Security and end-to-end encryption
> Treat security as a mandatory foundation.
> Continue the existing MLS/OpenMLS implementation.
> Complete:
>
> * E2EE direct messages.
> * E2EE group conversations.
> * Encrypted attachments, images and voice messages.
> * Private channel encryption where approved.
> * Multi-device key management.
> * Device verification.
> * Key-change warnings.
> * Forward secrecy and post-compromise security.
> * Secure key rotation and revocation.
> * Encrypted backups and recovery.
> * Offline synchronization.
> * Web and mobile encryption support.
> * Real operating-system key stores.
> * Metadata minimization.
> * Protection against key substitution.
> * Explicit encryption indicators.
> * Fail-closed behavior.
>
> Never silently downgrade an encrypted conversation to plaintext.
> Do not introduce encryption backdoors for moderation, administration, search, AI or backups.
> Evaluate standardized post-quantum and hybrid cryptographic approaches where appropriate. Do not invent custom cryptography.
> Require independent security review before claiming production-grade E2EE.
> Also complete:
>
> * Passkeys and hardware security keys.
> * Dependency and supply-chain security.
> * Signed updates and installers.
> * Reproducible builds where practical.
> * Fuzzing and mutation testing.
> * Secure plugin permissions.
> * Abuse protection.
> * Session revocation.
> * Secure secret handling.
> * Privacy-safe logs.
> * Independent audit preparation.
>
> 11. MEDIA-11 and Controller Pass
> MEDIA-11
> Keep mediasoup 3.34.0.
> Do not weaken any existing acceptance thresholds.
> Current recorded evidence:
>
> * Two hosted test series with 20/20 successful cycles.
> * Audio cost measured with the mitigation enabled and disabled.
> * No measured audio cost from 300 kbit/s upward in the documented tests.
> * Remaining issue at 150 kbit/s.
> * Real network verification remains incomplete.
>
> MEDIA-11 must remain open until the remaining audio cost and real-network requirements are addressed and the owner approves closure.
> Controller Pass
> Preserve the existing secure implementation.
>
> * Keep it disabled by default.
> * Use encrypted input transport through the authorized media server.
> * No unauthorized direct fallback.
> * Explicit consent and trusted identity verification.
> * Restricted application scope.
> * Short-lived permissions.
> * Pause, revoke and emergency stop.
> * No lock-screen, privileged desktop or security-boundary bypass.
> * No anti-cheat circumvention.
> * Real-device and independent security verification before default enablement.
>
> 12. Reliability and recovery
> Complete:
>
> * Crash recovery.
> * Draft recovery.
> * Atomic storage.
> * Corruption detection.
> * Safe configuration rollback.
> * Full-disk handling.
> * Key-store failure handling.
> * Offline operation.
> * Idempotent message delivery.
> * Reconnect recovery.
> * Interrupted upload recovery.
> * Interrupted database migrations.
> * Database replication.
> * Point-in-time recovery.
> * Signed update rollback.
> * Fault isolation.
> * Power-loss recovery.
> * Disaster recovery procedures.
>
> Preserve damaged data for safe recovery when possible.
> Never silently lose messages, bypass durability or fall back to insecure storage.
> 13. Accessibility and internationalization
> Complete native and web accessibility.
> Include:
>
> * Full keyboard navigation.
> * Screen-reader support.
> * NVDA, VoiceOver and Orca verification.
> * Accessible focus management.
> * High contrast.
> * Scalable typography.
> * Reduced motion.
> * Captions.
> * Optional speech-to-text and text-to-speech.
> * Accessible notifications.
> * Dyslexia-friendly presentation.
> * One-handed and alternative input support.
> * Switch and eye-tracking compatibility where feasible.
> * Existing localization coverage.
> * RTL support where applicable.
>
> Target WCAG 2.2 AA where applicable and verify native platform accessibility independently.
> 14. Production readiness
> Complete all previously approved production-readiness requirements.
> Legal and privacy
> Prepare and maintain:
>
> * Privacy policy.
> * Terms of service.
> * Community guidelines.
> * Cookie policy.
> * Data retention policy.
> * Copyright and counter-notice procedures.
> * Consent management.
> * Data access, export and deletion.
> * Processor and international transfer documentation.
> * Security incident and breach procedures.
> * GDPR, KVKK, DSA and other applicable legal requirements.
>
> Legal documents remain drafts until reviewed by qualified professionals.
> Trust and safety
> Complete:
>
> * Child safety.
> * Age-appropriate defaults.
> * Unwanted contact protection.
> * Grooming prevention.
> * Blocking and reporting.
> * Anti-spam and anti-raid.
> * Harmful-link warnings.
> * Moderation accountability.
> * Appeals reviewed independently from the original decision.
> * Human review.
> * Privacy-preserving safety mechanisms.
>
> Do not weaken E2EE or introduce invasive surveillance.
> Administration
> Build a secure administration center for:
>
> * User and community management.
> * Service health.
> * Moderation.
> * Reports and appeals.
> * Abuse detection.
> * Incident management.
> * Storage and infrastructure.
> * Regional status.
> * Feature flags.
> * Release management.
> * Role-based access control.
> * Tamper-evident audit records.
>
> Administrators must not gain access to encrypted private content.
> Infrastructure
> Complete:
>
> * Independent public status page.
> * Incident records.
> * Planned maintenance.
> * DDoS protection preparation.
> * Distributed rate limiting.
> * Credential-stuffing protection.
> * Resource-exhaustion defenses.
> * Regional failover.
> * Replication.
> * Backup and disaster recovery.
> * Deployment and rollback procedures.
>
> Release preparation
> Define evidence-based entry and exit criteria for internal testing, alpha, closed beta, public beta, release candidates and stable releases.
> Complete:
>
> * Native installers.
> * Upgrade and repair.
> * Uninstall behavior.
> * Code signing.
> * Update integrity.
> * Platform-specific acceptance.
> * User testing.
> * Onboarding.
> * Consent-based diagnostics.
> * Support documentation.
>
> Do not publish releases or recruit external participants without authorization.
> 15. Economics, developer ecosystem and branding
> Maintain an adjustable cost model for:
>
> * 100 users.
> * 1,000 users.
> * 10,000 users.
> * 100,000 users.
> * 1,000,000 users.
>
> Include infrastructure, databases, storage, CDN, voice, video, TURN, SFU, backups, monitoring, security, optional AI and support.
> Clearly distinguish measurements from estimates.
> Preserve free essential communication, security, privacy and accessibility.
> Evaluate sustainable optional premium services without invasive advertising, personal-data sales or pay-to-win mechanisms.
> Complete:
>
> * Developer portal.
> * Rust and TypeScript SDKs.
> * Bot SDK.
> * Game SDK.
> * Plugin SDK.
> * Webhooks.
> * API versioning.
> * Permission scopes.
> * Developer examples.
> * Sandbox and signing.
> * Marketplace foundations.
>
> Prepare original branding proposals:
>
> * Logo variants.
> * Application icons.
> * Light, dark and monochrome assets.
> * Typography.
> * Color system.
> * Notification sounds.
> * Call sounds.
> * Startup sounds where appropriate.
> * Brand guidelines.
>
> Preserve the existing default identity until the owner approves changes.
> Complete help center, FAQ, troubleshooting, migration guides, self-hosting documentation, vulnerability disclosure and independent audit preparation.
> 16. Testing and acceptance rules
> Do not treat compilation as functional verification.
> Distinguish:
>
> * Not implemented.
> * Partial implementation.
> * Implemented.
> * Automated tests passed.
> * Live integration verified.
> * Real hardware verified.
> * Independent review completed.
> * Production acceptance.
> * Blocked by owner or external dependencies.
>
> Maintain existing test thresholds and quality gates.
>
> * No new warnings.
> * No new unjustified skipped tests.
> * No hiding failures.
> * No weakening coverage thresholds.
> * No deleting tests to obtain green CI.
> * No fabricated measurements.
> * No false completion claims.
> * No unsupported claims of superiority over competitors.
>
> Test Windows, Linux, macOS, Android, iOS, Chromium, Firefox and WebKit as applicable.
> Use real services, processes, hardware and network conditions when required.
> Infrastructure failures must be distinguished from product failures.
> 17. Current known checkpoint
> The last known development checkpoint on December 24, 2026 includes:
>
> * 23 commits during the day's development.
> * Latest known commit at 18:33 Türkiye time.
> * Latest Quality Gate successful.
> * Recent Rust/GPUI CI successful on its tested commit.
> * Native Windows startup crash fixed.
> * First real Windows GPU and 144 Hz performance measurement.
> * E2EE native messages, files, pictures and voice messages.
> * Individual session management.
> * Control Center measurements.
> * Database recovery and interrupted installation improvements.
> * Moderation appeals implemented in server, native and web clients.
> * Cost model prepared.
> * Legal drafts prepared.
> * Help documentation expanded.
> * MEDIA-11 audio-cost measurements and mitigation improvements.
> * Interrupted chunk-upload resource leak fixed.
>
> Reverify the latest repository state. Do not assume this checkpoint is still the newest.
> Do not repeat already completed implementation merely because it appears in this directive.
> 18. Execution priorities
> Continue in dependency-aware order.
> Priority 0:
>
> * Resolve current failing tests and regressions.
> * Security-critical gaps.
> * Data integrity.
> * E2EE.
> * Native platform stability.
> * Remaining MEDIA-11 issues.
>
> Priority 1:
>
> * Complete native parity.
> * Performance optimization.
> * Modular architecture.
> * Recovery and reliability.
> * Control Center.
> * Accessibility.
>
> Priority 2:
>
> * Complete unfinished P7–P10 requirements.
> * Bridge World and Play.
> * Workspace, Knowledge, Spaces and Continuity.
> * Automation, Studio, Creator, Connect and other product domains.
>
> Priority 3:
>
> * Production readiness.
> * Infrastructure and scale.
> * Developer ecosystem.
> * Branding.
> * Release acceptance.
>
> Work that is not blocked should continue without waiting for unrelated owner decisions.
> Implement actual functionality rather than repeatedly producing plans.
> Use substantial coherent development batches, focused regression tests during implementation and comprehensive acceptance gates at appropriate checkpoints.
> 19. Authorization boundaries
> Do not:
>
> * Merge into `main` without approval.
> * Force-push.
> * Delete unpreserved work.
> * Overwrite another agent's changes.
> * Purchase services.
> * Create paid infrastructure.
> * Publish applications or marketplace listings.
> * Change production credentials.
> * Perform unauthorized external load tests.
> * Enable security-sensitive experimental features by default.
> * Close owner-controlled acceptance requirements without approval.
>
> Continue all safe, authorized engineering work independently.
> 20. Continuous progress and computer-independent handoff
> Regularly commit and push verified, coherent development batches to `feat/p7-p10-continuation`.
> Keep the master roadmap, requirement matrix and development handoff synchronized with actual progress.
> For every significant batch, record:
>
> * Commit hash.
> * Completed requirements.
> * Files and components changed.
> * Tests executed.
> * CI links and outcomes.
> * Measured performance.
> * Known failures.
> * Remaining work.
> * External dependencies.
> * Owner decisions required.
> * Exact next development step.
>
> Ensure another computer or development agent can continue from GitHub without relying on this conversation's history.
> Preserve all prior requirements and do not silently remove unfinished items.
> Report progress in Turkish.
> Begin by inspecting the latest repository and active development state. Establish a safe continuation baseline, reconcile the roadmap and immediately continue actual implementation of the highest-priority unfinished work.
> Do not stop after producing a status report. Continue development until a genuine authorization, hardware, external dependency or safety blocker prevents further progress.

## 9. Continuation, macOS Validation and Remaining Implementation Gaps

> BRIDGE — CONTINUATION, MACOS VALIDATION AND REMAINING IMPLEMENTATION GAPS
> Continue the existing master development directive without restarting, narrowing or replacing the roadmap.
> Work exclusively on the current `feat/p7-p10-continuation` development branch in the clean `Bridge-continuation`repository.
> 1. Reaction Roles and Marketplace
> Do not remove the Reaction Roles or Marketplace tabs.
> Both features are part of Bridge's approved product scope. Complete their missing server-side functionality instead of removing the interfaces.
> Reaction Roles
> Implement:
>
> * Persistent reaction-to-role mappings.
> * Native and web configuration interfaces.
> * Automatic role assignment and removal.
> * Permission and role hierarchy enforcement.
> * Protection against privilege escalation.
> * Multiple-role and exclusive-role configurations.
> * Idempotent operations.
> * Rate limiting and abuse protection.
> * Audit records.
> * Real PostgreSQL integration tests.
> * Live end-to-end verification.
>
> Marketplace
> Complete the existing marketplace foundation:
>
> * Themes, plugins, bots, games and community templates.
> * Search, categories and filtering.
> * Package metadata and version management.
> * Compatibility checks.
> * Permission manifests.
> * Package integrity and signature verification.
> * Safe installation, updating and removal.
> * Publisher verification.
> * Reporting and moderation.
> * Malicious package revocation.
> * Sandboxed execution where applicable.
> * Native and web integration.
>
> Do not activate real payments, paid publishing or external commercial services without owner approval.
> Do not use placeholder endpoints or simulated success responses as completed functionality.
> 2. Administrator security and role separation
> Replace the overly broad administrator permission model with granular role-based access control.
> Implement appropriate separation between:
>
> * Platform owner.
> * Infrastructure administrator.
> * Security administrator.
> * Trust and safety administrator.
> * Moderator.
> * Support operator.
> * Read-only auditor.
> * Custom scoped roles.
>
> Enforce least privilege on the server, not only in the interface.
> Require fresh authentication and appropriate step-up verification for sensitive operations, including administrator appointment, permission escalation, account deletion and critical security configuration changes.
> Prevent self-escalation, unauthorized delegation and permission bypasses.
> Preserve existing E2EE guarantees. Administrators must never gain access to encrypted private content through their administrative roles.
> 3. Tamper-evident audit records
> Extend the existing keyed audit-log chain to community moderation and other relevant security-sensitive operations.
> Complete:
>
> * Modification detection.
> * Deletion detection.
> * Insertion and reordering detection.
> * External trusted checkpoints for detecting truncation of the newest records.
> * Secure key storage separate from the database.
> * Key rotation.
> * Verification tools.
> * Permission-controlled audit access.
> * Privacy-preserving retention.
> * Backup and recovery verification.
>
> Clearly document the limitations of tamper-evident logging. Do not claim that a keyed hash chain is tamper-proof.
> Verify the management panel in a running browser using real server responses.
> 4. Native macOS development
> Rust 1.100.1 installation has been approved and completed.
> Continue native Rust + GPUI development on this Mac.
> You are authorized to install necessary free development dependencies, including CMake and required build tools, from verified official sources.
> Do not install unnecessary software, purchase services, weaken operating-system security or overwrite existing user data.
> Complete:
>
> * Native ARM64 compilation.
> * Rust core and GPUI tests.
> * Real application startup.
> * Login and messaging.
> * Window rendering and resizing.
> * Metal/GPU acceleration verification.
> * Display refresh-rate detection.
> * Keyboard and mouse interaction.
> * macOS Keychain integration.
> * E2EE functionality.
> * Notifications.
> * Voice and video functionality.
> * Screen sharing with appropriate system permissions.
> * File transfers.
> * Games and shared game-core verification.
> * Appearance Studio.
> * Control Center.
> * Accessibility and VoiceOver.
> * Crash recovery.
> * Native application packaging.
>
> Measure actual performance on this Mac:
>
> * Cold and warm startup.
> * Idle RAM and CPU.
> * GPU and VRAM usage where measurable.
> * Frame presentation times.
> * Display refresh rate.
> * Image-heavy conversations.
> * Voice and video calls.
> * Games.
> * Extended usage.
> * Battery and thermal behavior where measurable.
>
> Compare against the documented Windows baseline using equivalent workloads and measurement methods.
> Preserve our existing targets: below 100 MB idle RAM, below 0.5% idle CPU, below one-second cold startup, efficient frame presentation and adaptive refresh rates up to 480 Hz and beyond where supported.
> Do not claim hardware support that has not been verified.
> 5. Cross-platform correctness
> Preserve the ARM64 and x86-64 deterministic game calculations.
> Verify that Rust, TypeScript and WebAssembly implementations remain consistent wherever shared deterministic behavior is required.
> Investigate remaining platform-specific test failures, including:
>
> * macOS BSD versus GNU tooling differences.
> * Linux-specific multi-node tests.
> * Node.js SQLite typing.
> * Intermittent group-message failures.
> * Memory exhaustion during large test suites.
>
> Do not weaken assertions or hide genuine failures.
> Distinguish environment limitations from product defects.
> Complete missing MinIO and pgvector integration verification using suitable isolated environments.
> 6. CI and regression verification
> Check the latest Quality Gate, Rust/GPUI and Self-host Evidence results.
> Investigate and fix genuine failures.
> The previous full server test suite was not rerun after the final three corrections. Complete comprehensive regression verification at the next appropriate batch checkpoint.
> Maintain existing coverage, security and acceptance thresholds.
> Keep MEDIA-11 open according to the existing owner decision.
> Preserve mediasoup 3.34.0 and continue investigating the remaining audio cost at 150 kbit/s and real-network verification.
> Keep Controller Pass disabled by default until its required physical and independent security verification is complete.
> 7. Preserve all development instructions
> Save the complete 20-section master continuation directive supplied in this conversation into `docs/MASTER-DIRECTIVES.md`, without summarizing away its requirements.
> Also preserve this supplementary directive.
> Maintain:
>
> * `docs/MASTER-ROADMAP.md`
> * `docs/MASTER-REQUIREMENTS-MATRIX.md`
> * `docs/MASTER-DIRECTIVES.md`
> * `docs/DEVELOPMENT-HANDOFF.md`
>
> The original seven historical directives are currently unavailable in their complete original form. Preserve this fact explicitly and retain every recoverable requirement from the existing project records.
> Do not invent missing historical instructions.
> Ensure future development does not depend on Claude's conversation history or the currently unavailable claude-mem plugin.
> 8. Continuous development
> Continue all unfinished requirements from the original P7–P10 scope and the master directive.
> Do not limit development to the issues listed in this supplementary instruction.
> Do not repeatedly stop to ask whether to implement already approved features. Continue authorized work independently.
> Use substantial, coherent development batches. Run focused tests during implementation and comprehensive acceptance tests at appropriate checkpoints.
> Regularly commit and push verified work to the active development branch.
> Do not merge into main, force-push, delete existing work, create competing development branches or purchase services without approval.
> Report actual implementation progress, code changes, test results, CI links, measurements, unresolved issues and next steps in Turkish.
> Begin by checking current CI results and continuing native macOS compilation. Complete the remaining administrator security, Reaction Roles, Marketplace and audit-log requirements in dependency-aware order.
> Continue actual development rather than stopping after another planning report.
