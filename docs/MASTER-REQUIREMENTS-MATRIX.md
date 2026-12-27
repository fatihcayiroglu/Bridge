# Master requirements matrix

Every requirement of the owner's takeover directive ([`MASTER-DIRECTIVES.md`](MASTER-DIRECTIVES.md), no. 8) under a name
that does not change: `MR-` and the group, then the place in its list. Names are never used again for something
else; what is dropped keeps its row and says so.

- **States** are those of [`MASTER-ROADMAP.md`](MASTER-ROADMAP.md): none, partial, implemented, tested, live, physical, reviewed, ready, blocked.
  Nothing is `physical` (but F4 on one laptop), `reviewed` or `ready`.
- The state, the acceptance and the open work belong to the **group**; the rows it names hold the evidence, the
  dependencies and the detail. A single item has a state of its own only where one was checked. An item without one is
  **not thereby claimed to be done**.
- **Directives 9 and 10, sentence by sentence:** [`requirements/REGISTER.tsv`](requirements/REGISTER.tsv), one row for each, named
  `D` and the directive, the section, the place (`D10-08-13`). `scripts/requirements-register.js` checks that none is missing, changed
  or used twice, that the files a row names exist, and that nothing is called tested without a test. `unchecked` means
  that nobody has compared the row with the program since the register was made; it is not a state of the program. The
  column `group` leads to the row here that says when it is accepted, what it depends on, and what waits for the owner or for
  something outside. More than one requirement may lead to one group; none is merged into it.
- The original scope of P8 to P10 is known word for word: 26 frozen requirements and 28 expanded areas, rows `P8-01` … `P10-06` and
  `X-P8-A` … `X-P10-I` of `p7-p10-offline/REQUIREMENTS-MATRIX-P8-P10.md`. Not known are the texts of the directives 1 to 7.
- Older rows stay in force and are not repeated: `p7-p10-offline/REQUIREMENTS-MATRIX-P8-P10.md`, `P7_CLOSURE_REGISTER.md`,
  `p7-p10-offline/CLOSURE-REGISTER.md`.

## Groups

| Group | What | State | Rows and evidence | Accepted when | Open, and what it waits for |
|---|---|---|---|---|---|
| MR-3D | Architecture: desktop | partial | A1–A4, ADR-0015 | Native accepted by people on Windows, Linux and macOS; only then Electron goes | macOS has never been run by a person; acceptance on three systems |
| MR-3S | Architecture: server, web, mobile | in force | ADR-0014, ADR-0015 | A change of framework only with a measurement and an ADR | the server still runs the TypeScript game rules, not the Rust ones |
| MR-P7 | P7 Trust and social foundation | partial | P7_CLOSURE_REGISTER, F1, F2, G3, G4 | Every row of the closure register closed, owner decisions D1–D13 and M7–M9 taken | the owner decisions; the rows still open there |
| MR-P8 | P8 Next-generation communication | partial | P8-01 … P8-11, X-P8-A … J, A6 | The acceptance column of the P8 rows | P8-01 not started; P8-09 and P8-10 blocked; see the rows |
| MR-P9 | P9 Global scale and resilience | partial | P9-01 … P9-09, X-P9-A … I, F5, G8, E2 | The acceptance column of the P9 rows | second host, devices, cellular laboratory |
| MR-P10 | P10 Social ecosystem | partial | P10-01 … P10-06, X-P10-A … I | The acceptance column of the P10 rows | P10-03 not started; P10-05 needs permission to take payments |
| MR-5P | Bridge Play | live | CLOSURE-REGISTER “Games and social world”, P8-06 | Same result of a match in every client; played by people on several machines | people; server on the Rust rules; tournaments, controllers and rankings are not in the register: to be checked |
| MR-6U | Native screens | tested | A1, A2, A4 | Every screen used by a person on the three systems | event covers and server banner; physical desktops |
| MR-6A | Appearance Studio | tested | A3 | Used by hand on a physical Windows, Mac and Linux desktop | split view, separate windows, icon packs, sync between devices |
| MR-7 | Modular architecture | partial | A7, B7 | A list of modules with switch, state and measured cost; disabling keeps the data | module manager; shared list of permissions |
| MR-8 | Performance targets | partial | B1, B2, F4, NATIVE-UI-PERFORMANCE | The figure measured on Windows, Linux and macOS on a real card, method written down | one Windows laptop only; pictures, calls, long sessions, 4 GB not measured there |
| MR-9 | Bridge Control Center | live | B3, F3 | Each figure right against a second source, no cost while the page is closed | network throughput; graphics memory; trusted devices; export and backup in one place |
| MR-10E | End-to-end encryption | live | F1, ADR-0016 | Independent review of `rust/bridge-e2ee`, the courier and the routes | web and phone clients; real key stores; private channels need a decision |
| MR-10S | Security | partial | G7, G12, G15 | Each item with a test or a review | signing needs certificates; audit needs somebody independent |
| MR-11C | Controller Pass (off by default) | live | CLOSURE-REGISTER “Controller Pass” | Tried by two people in a real game, reviewed independently | people, devices, reviewer |
| MR-12 | Reliability and recovery | live | B4, F5, G8 | Every fault made on purpose, nothing lost | a real power cut; replication; the native update rolled back; Windows and macOS |
| MR-13 | Accessibility and languages | partial | B6, P9-09 | WCAG 2.2 AA on the web; NVDA, VoiceOver and Orca journeys written down | screen readers with people; captions; own key bindings |
| MR-14L | Legal and privacy | partial (drafts) | G1, G2 | Read by a lawyer | lawyer; age question |
| MR-14T | Trust and safety | partial | G3, G4, G7 | Defaults by age group tested; an appeal is never decided by who decided first | age policy decided 2026-12-27 and built (13+, teen defaults and contact limits tested; until then this column claimed tests that did not exist); grooming signals; link warnings; the answer of the owner on the rules for appeals (N5) |
| MR-14A | Administration centre | partial | G5 | Roles instead of one `isAdmin` | health, storage, incidents, roles |
| MR-14I | Infrastructure | partial | G6, G7, G8 | Tried between two hosts | second host and provider: owner |
| MR-14R | Release preparation | partial | G9, G10, F5 | Entry and exit of all seven stages with evidence | certificates; people; owner for each release |
| MR-15C | Cost model | tested | G11 | Prices confirmed by the owner | load test near the limit |
| MR-15D | Developer ecosystem | partial | E1, G12 | Examples compile in CI | Rust SDK, versioning policy; signing and marketplace need decisions |
| MR-15B | Branding proposals | partial | G13 | The owner chooses; the present look stays until then | logo variants, sounds, guidelines |
| MR-5W | Bridge World | live | CLOSURE-REGISTER “Games and social world” | the row it names | the row it names |
| MR-5S | Bridge Workspace | partial | C9 | the row it names | the row it names |
| MR-5K | Bridge Knowledge | partial | C7 | the row it names | the row it names |
| MR-5I | Bridge Intelligence | partial | D5 | the row it names | the row it names |
| MR-5V | Bridge Discover | partial | P10-01 | the row it names | the row it names |
| MR-5A | Bridge Automation | none | C2 | the row it names | the row it names |
| MR-5C | Bridge Spaces | none | C1 | the row it names | the row it names |
| MR-5H | Bridge Continuity | partial | C6 | the row it names | the row it names |
| MR-5T | Bridge Studio | none | D1 | the row it names | the row it names |
| MR-5N | Bridge Connect | partial | D2 | the row it names | the row it names |
| MR-5R | Bridge Creator | none | D3 | the row it names | the row it names |
| MR-5M | Bridge Media | partial | C8 | the row it names | the row it names |
| MR-5D | Bridge Identity and Presence | partial | C3, C4 | the row it names | the row it names |
| MR-5B | Bridge Digital Wellbeing | partial | C5 | the row it names | the row it names |
| MR-5L | Bridge Labs | none | D4 | the row it names | the row it names |
| MR-5O | Bridge Core | live | A4, CLOSURE-REGISTER “Native desktop client” | the row it names | the row it names |
| MR-11M | MEDIA-11 | live | A6, MEDIASOUP_334_ADOPTION | Thresholds unchanged, real networks, **closed by the owner only** | sound at 150 kbit/s; real networks |

## Items

### MR-3D Architecture: desktop

- **MR-3D-01** Rust + GPUI is the primary production desktop architecture
- **MR-3D-02** Do not develop new Electron features
- **MR-3D-03** Electron is only a temporary compatibility and rollback client
- **MR-3D-04** Remove Electron only after mandatory native acceptance on Windows, Linux and macOS
- **MR-3D-05** Avoid unnecessary WebViews, browser runtimes and duplicated implementations
- **MR-3D-06** Prefer native hardware acceleration and efficient Rust implementations

### MR-3S Architecture: server, web, mobile

- **MR-3S-01** Keep Node.js/TypeScript for the server, Svelte for the web and Capacitor for mobile unless measured evidence supports a superior alternative
- **MR-3S-02** Do not perform unnecessary framework migrations
- **MR-3S-03** Preserve existing APIs, data integrity and compatibility
- **MR-3S-04** Use shared Rust cores where appropriate
- **MR-3S-05** Use WebAssembly where it provides measurable portability or performance advantages
- **MR-3S-06** Keep game rules and protocol behavior consistent across platforms
- **MR-3S-07** Evaluate wgpu, Rapier and other technologies through benchmarks rather than assumptions

### MR-P7 P7 Trust and social foundation

- **MR-P7-01** Encrypted local-first storage
- **MR-P7-02** Offline messaging and synchronization
- **MR-P7-03** CRDT-based synchronization where appropriate
- **MR-P7-04** Secure account recovery
- **MR-P7-05** Portable identities and communities
- **MR-P7-06** Privacy-preserving data export and deletion
- **MR-P7-07** Anti-spam, anti-raid and abuse protection
- **MR-P7-08** Risk-adaptive security
- **MR-P7-09** Moderation and appeals
- **MR-P7-10** Metadata minimization
- **MR-P7-11** PostgreSQL scalability
- **MR-P7-12** Complete security and privacy acceptance

### MR-P8 P8 Next-generation communication

- **MR-P8-01** QUIC and WebTransport evaluation — not started (P8-01)
- **MR-P8-02** Transport abstraction and secure fallback
- **MR-P8-03** Network switching and connection migration
- **MR-P8-04** Voice and video calling
- **MR-P8-05** Group calls and SFU architecture
- **MR-P8-06** AV1, VP9, SVC and simulcast
- **MR-P8-07** Hardware encoding and decoding
- **MR-P8-08** Screen sharing and window capture
- **MR-P8-09** Multi-monitor support
- **MR-P8-10** Screen-sharing audio
- **MR-P8-11** Adaptive bitrate and resolution
- **MR-P8-12** Jitter, congestion and packet-loss recovery
- **MR-P8-13** Noise suppression and echo cancellation
- **MR-P8-14** Voice messages and waveforms
- **MR-P8-15** Optional privacy-preserving transcription
- **MR-P8-16** Proximity and positional voice
- **MR-P8-17** Game SDK and safe game overlays
- **MR-P8-18** WASM bot and plugin sandboxing
- **MR-P8-19** Secure resumable file transfers
- **MR-P8-20** Encrypted P2P file distribution where appropriate
- **MR-P8-21** Community relay architecture — blocked (P8-10)
- **MR-P8-22** Matrix and IRC interoperability
- **MR-P8-23** Native mobile and desktop feature parity

### MR-P9 P9 Global scale and resilience

- **MR-P9-01** Multi-node deployment
- **MR-P9-02** Regional routing and failover
- **MR-P9-03** Distributed session management
- **MR-P9-04** PostgreSQL and Redis optimization
- **MR-P9-05** Replication and partitioning where justified
- **MR-P9-06** Safe zero-downtime migrations
- **MR-P9-07** Fenced leases and reliable queues
- **MR-P9-08** Backpressure and circuit breakers
- **MR-P9-09** Backup and point-in-time recovery
- **MR-P9-10** Disaster recovery drills
- **MR-P9-11** Privacy-safe observability
- **MR-P9-12** Capacity and cost models
- **MR-P9-13** Sustained load and soak tests
- **MR-P9-14** Real Android and iOS verification
- **MR-P9-15** Cellular network testing — blocked (P9-08)
- **MR-P9-16** Accessibility testing on real platforms

### MR-P10 P10 Social ecosystem

- **MR-P10-01** Explainable community and event discovery
- **MR-P10-02** User-controlled social graph
- **MR-P10-03** Community Memory — not started (P10-03)
- **MR-P10-04** Permission-aware knowledge indexing
- **MR-P10-05** Optional AI-assisted features
- **MR-P10-06** Shared playlists and social listening
- **MR-P10-07** Creator tools
- **MR-P10-08** Community analytics
- **MR-P10-09** Moderation transparency and appeals
- **MR-P10-10** Public developer APIs
- **MR-P10-11** Interoperability and portability
- **MR-P10-12** Plugin and marketplace foundations — live in the browser (Chromium and WebKit) and in the desktop client on macOS ([`MARKETPLACE.md`](MARKETPLACE.md), migration 115); open: publishing in the desktop client, Windows and Linux

### MR-5P Bridge Play

- **MR-5P-01** Matchmaking and invitations
- **MR-5P-02** Rankings and achievements
- **MR-5P-03** Tournaments
- **MR-5P-04** Spectator support
- **MR-5P-05** Controller support
- **MR-5P-06** Reconnect and recovery
- **MR-5P-07** Authoritative game state
- **MR-5P-08** Shared Rust game logic where justified
- **MR-5P-09** Game SDK
- **MR-5P-10** Resource-efficient rendering
- **MR-5P-11** Anti-cheat-compatible integrations

### MR-6U Native screens

- **MR-6U-01** Login and registration
- **MR-6U-02** Community navigation
- **MR-6U-03** Channel lists
- **MR-6U-04** Direct messages
- **MR-6U-05** Message composer
- **MR-6U-06** Search and command palette
- **MR-6U-07** Voice and video interfaces
- **MR-6U-08** Notifications
- **MR-6U-09** Profiles and account settings
- **MR-6U-10** Roles and permissions
- **MR-6U-11** Moderation
- **MR-6U-12** Games and worlds
- **MR-6U-13** Error, loading and empty states

### MR-6A Appearance Studio

- **MR-6A-01** All previously approved themes
- **MR-6A-02** Custom colors and contrast validation
- **MR-6A-03** Multiple layouts
- **MR-6A-04** Drag-and-drop panels
- **MR-6A-05** Resizable and detachable panels where technically justified
- **MR-6A-06** Message presentation styles
- **MR-6A-07** Typography and font scaling
- **MR-6A-08** Backgrounds and icons
- **MR-6A-09** Reduced motion
- **MR-6A-10** Appearance profiles
- **MR-6A-11** Live preview
- **MR-6A-12** Undo/redo
- **MR-6A-13** Apply, cancel and reset
- **MR-6A-14** Import/export with strict validation
- **MR-6A-15** Safe recovery from broken configurations
- **MR-6A-16** Optional cross-device synchronization

### MR-7 Modular architecture

- **MR-7-01** Initialize only when needed
- **MR-7-02** Release resources when inactive
- **MR-7-03** Support explicit lifecycle management
- **MR-7-04** Have measurable resource budgets
- **MR-7-05** Expose dependency and permission information
- **MR-7-06** Handle cancellation and failures safely
- **MR-7-07** Avoid uncontrolled background processing
- **MR-7-08** Support safe disabling and recovery
- **MR-7-09** Preserve data when disabled

### MR-8 Performance targets

- **MR-8-01** Idle native RAM below 100 MB under a documented baseline
- **MR-8-02** Idle CPU below 0.5% under a documented measurement method
- **MR-8-03** Cold startup below one second
- **MR-8-04** Local search response below 50 ms under a defined workload
- **MR-8-05** Responsive frame presentation, targeting below 16 ms where applicable
- **MR-8-06** Smooth operation on computers with 4 GB RAM
- **MR-8-07** Adaptive refresh rates from 60 Hz through 120, 144, 165, 240, 360 and 480 Hz and higher when supported
- **MR-8-08** No unnecessary rendering while idle
- **MR-8-09** Efficient GPU and VRAM usage
- **MR-8-10** Hardware-accelerated media where supported
- **MR-8-11** Lazy loading and bounded caches

### MR-9 Bridge Control Center

- **MR-9-01** CPU and RAM
- **MR-9-02** GPU and VRAM
- **MR-9-03** FPS and frame times
- **MR-9-04** Network latency, throughput and packet loss
- **MR-9-05** Voice and video quality
- **MR-9-06** Battery and thermal conditions where available
- **MR-9-07** Running modules and background tasks
- **MR-9-08** Storage and cache usage
- **MR-9-09** Safe cleanup
- **MR-9-10** Trusted devices and active sessions
- **MR-9-11** Recent security activity
- **MR-9-12** Passkeys and authentication
- **MR-9-13** Encryption status
- **MR-9-14** Privacy preferences
- **MR-9-15** AI provider permissions
- **MR-9-16** Integrations and plugins
- **MR-9-17** Data export and deletion
- **MR-9-18** Backup and recovery

### MR-10E End-to-end encryption

- **MR-10E-01** E2EE direct messages
- **MR-10E-02** E2EE group conversations
- **MR-10E-03** Encrypted attachments, images and voice messages
- **MR-10E-04** Private channel encryption where approved
- **MR-10E-05** Multi-device key management
- **MR-10E-06** Device verification
- **MR-10E-07** Key-change warnings
- **MR-10E-08** Forward secrecy and post-compromise security
- **MR-10E-09** Secure key rotation and revocation
- **MR-10E-10** Encrypted backups and recovery
- **MR-10E-11** Offline synchronization
- **MR-10E-12** Web and mobile encryption support — none (F1)
- **MR-10E-13** Real operating-system key stores — none tried (F1)
- **MR-10E-14** Metadata minimization
- **MR-10E-15** Protection against key substitution
- **MR-10E-16** Explicit encryption indicators
- **MR-10E-17** Fail-closed behavior

### MR-10S Security

- **MR-10S-01** Passkeys and hardware security keys
- **MR-10S-02** Dependency and supply-chain security
- **MR-10S-03** Signed updates and installers
- **MR-10S-04** Reproducible builds where practical
- **MR-10S-05** Fuzzing and mutation testing
- **MR-10S-06** Secure plugin permissions — tested on the server: agreed to in each community, not more than that, only there; off by default
- **MR-10S-07** Abuse protection — tested for signing in: by address, name and account, over several servers, with Redis gone
- **MR-10S-08** Session revocation — tested: tokens, sockets, push registrations, race against renewing
- **MR-10S-09** Secure secret handling
- **MR-10S-10** Privacy-safe logs — no password or token found in the log of a lab run (2026-12-26)
- **MR-10S-11** Independent audit preparation

### MR-11C Controller Pass (off by default)

- **MR-11C-01** Keep it disabled by default
- **MR-11C-02** Use encrypted input transport through the authorized media server
- **MR-11C-03** No unauthorized direct fallback
- **MR-11C-04** Explicit consent and trusted identity verification
- **MR-11C-05** Restricted application scope
- **MR-11C-06** Short-lived permissions
- **MR-11C-07** Pause, revoke and emergency stop
- **MR-11C-08** No lock-screen, privileged desktop or security-boundary bypass
- **MR-11C-09** No anti-cheat circumvention
- **MR-11C-10** Real-device and independent security verification before default enablement

### MR-12 Reliability and recovery

- **MR-12-01** Crash recovery — live on Linux (B4), server and database (F5, scenario `crash`)
- **MR-12-02** Draft recovery
- **MR-12-03** Atomic storage
- **MR-12-04** Corruption detection — live (B4; scenario `corrupt`)
- **MR-12-05** Safe configuration rollback
- **MR-12-06** Full-disk handling — live on Linux (B4)
- **MR-12-07** Key-store failure handling — live on Linux (B4), no real key store yet
- **MR-12-08** Offline operation
- **MR-12-09** Idempotent message delivery
- **MR-12-10** Reconnect recovery
- **MR-12-11** Interrupted upload recovery — partial: resumable chunks (P8-09)
- **MR-12-12** Interrupted database migrations — live: `scripts/selfhost`, scenarios `migrate` and `upgradecut`
- **MR-12-13** Database replication — none (G8)
- **MR-12-14** Point-in-time recovery — live on one machine: scenario `pitr`
- **MR-12-15** Signed update rollback
- **MR-12-16** Fault isolation
- **MR-12-17** Power-loss recovery
- **MR-12-18** Disaster recovery procedures

### MR-13 Accessibility and languages

- **MR-13-01** Full keyboard navigation
- **MR-13-02** Screen-reader support
- **MR-13-03** NVDA, VoiceOver and Orca verification
- **MR-13-04** Accessible focus management
- **MR-13-05** High contrast
- **MR-13-06** Scalable typography
- **MR-13-07** Reduced motion
- **MR-13-08** Captions
- **MR-13-09** Optional speech-to-text and text-to-speech
- **MR-13-10** Accessible notifications — web: nothing to press lies under them, also with the keyboard open (imitated); real phones open
- **MR-13-11** Dyslexia-friendly presentation
- **MR-13-12** One-handed and alternative input support
- **MR-13-13** Switch and eye-tracking compatibility where feasible
- **MR-13-14** Existing localization coverage
- **MR-13-15** RTL support where applicable

### MR-14L Legal and privacy

- **MR-14L-01** Privacy policy
- **MR-14L-02** Terms of service
- **MR-14L-03** Community guidelines
- **MR-14L-04** Cookie policy
- **MR-14L-05** Data retention policy
- **MR-14L-06** Copyright and counter-notice procedures
- **MR-14L-07** Consent management
- **MR-14L-08** Data access, export and deletion
- **MR-14L-09** Processor and international transfer documentation
- **MR-14L-10** Security incident and breach procedures
- **MR-14L-11** GDPR, KVKK, DSA and other applicable legal requirements

### MR-14T Trust and safety

- **MR-14T-01** Child safety
- **MR-14T-02** Age-appropriate defaults
- **MR-14T-03** Unwanted contact protection
- **MR-14T-04** Grooming prevention
- **MR-14T-05** Blocking and reporting
- **MR-14T-06** Anti-spam and anti-raid
- **MR-14T-07** Harmful-link warnings
- **MR-14T-08** Moderation accountability
- **MR-14T-09** Appeals reviewed independently from the original decision — live (G4): whoever decided first cannot decide the appeal
- **MR-14T-10** Human review
- **MR-14T-11** Privacy-preserving safety mechanisms

### MR-14A Administration centre

- **MR-14A-01** User and community management
- **MR-14A-02** Service health
- **MR-14A-03** Moderation
- **MR-14A-04** Reports and appeals
- **MR-14A-05** Abuse detection
- **MR-14A-06** Incident management
- **MR-14A-07** Storage and infrastructure
- **MR-14A-08** Regional status
- **MR-14A-09** Feature flags
- **MR-14A-10** Release management
- **MR-14A-11** Role-based access control — implemented on the server and in the web panel: owner, six built-in roles, own roles, limits in time, rules against giving oneself more; verified on real PostgreSQL; not in the native client (G5)
- **MR-14A-12** Tamper-evident audit records — implemented: `admin_logs` and `audit_logs` (one chain for each community) sealed, heads kept outside the database, retention with sealed cuts, `verify-logs` for a shell, buttons in the web panel, the community settings and the native client; verified on real PostgreSQL; limits in `CONFIGURATION.md` (G5)

### MR-14I Infrastructure

- **MR-14I-01** Independent public status page
- **MR-14I-02** Incident records
- **MR-14I-03** Planned maintenance
- **MR-14I-04** DDoS protection preparation
- **MR-14I-05** Distributed rate limiting
- **MR-14I-06** Credential-stuffing protection
- **MR-14I-07** Resource-exhaustion defenses
- **MR-14I-08** Regional failover
- **MR-14I-09** Replication
- **MR-14I-10** Backup and disaster recovery
- **MR-14I-11** Deployment and rollback procedures

### MR-14R Release preparation

- **MR-14R-01** Native installers
- **MR-14R-02** Upgrade and repair
- **MR-14R-03** Uninstall behavior
- **MR-14R-04** Code signing
- **MR-14R-05** Update integrity
- **MR-14R-06** Platform-specific acceptance
- **MR-14R-07** User testing
- **MR-14R-08** Onboarding
- **MR-14R-09** Consent-based diagnostics
- **MR-14R-10** Support documentation

### MR-15C Cost model

- **MR-15C-01** 100 users
- **MR-15C-02** 1,000 users
- **MR-15C-03** 10,000 users
- **MR-15C-04** 100,000 users
- **MR-15C-05** 1,000,000 users

### MR-15D Developer ecosystem

- **MR-15D-01** Developer portal
- **MR-15D-02** Rust and TypeScript SDKs
- **MR-15D-03** Bot SDK
- **MR-15D-04** Game SDK
- **MR-15D-05** Plugin SDK
- **MR-15D-06** Webhooks
- **MR-15D-07** API versioning
- **MR-15D-08** Permission scopes
- **MR-15D-09** Developer examples
- **MR-15D-10** Sandbox and signing
- **MR-15D-11** Marketplace foundations — see MR-P10-12

### MR-15B Branding proposals

- **MR-15B-01** Logo variants
- **MR-15B-02** Application icons
- **MR-15B-03** Light, dark and monochrome assets
- **MR-15B-04** Typography
- **MR-15B-05** Color system
- **MR-15B-06** Notification sounds
- **MR-15B-07** Call sounds
- **MR-15B-08** Startup sounds where appropriate
- **MR-15B-09** Brand guidelines

### Product domains given as text

- **MR-5W** Bridge World: Interactive social spaces, customizable rooms, avatars, movement, proximity voice, events, shared activities, world persistence, authoritative multiplayer synchronization, reconnect recovery and safe community controls. Preserve all previously approved world districts, customization options and social mechanics.
- **MR-5S** Bridge Workspace: Documents, notes, tasks, Kanban boards, calendars, meetings, whiteboards, shared files, version history, collaboration and local-first synchronization.
- **MR-5K** Bridge Knowledge: Personal and community knowledge, saved messages, notes, tags, backlinks, search, knowledge graphs, permission-aware indexing and optional AI assistance.
- **MR-5I** Bridge Intelligence: Optional AI features with provider abstraction, user-supplied credentials, local models where appropriate, explicit consent, permission-aware context, transparent processing and privacy controls. Never send private content to external AI providers silently.
- **MR-5V** Bridge Discover: Communities, events, interests, creators, explainable recommendations, privacy controls, opt-out and abuse-resistant ranking.
- **MR-5A** Bridge Automation: Visual triggers, conditions, actions, branches, schedules, variables, templates, execution history, testing, pause controls and safe import/export. Enforce permissions, resource limits, loop protection and anti-spam controls.
- **MR-5C** Bridge Spaces: Customizable gaming, work, study, social, creator, streaming, focus and minimal workspaces. Support layouts, widgets, pinned locations, notification rules, themes, shortcuts, audio settings and performance profiles.
- **MR-5H** Bridge Continuity: Secure cross-device drafts, read positions, call handoff, meeting handoff, file transfer, game continuation and notification synchronization. Require trusted-device verification, revocation, replay protection and explicit consent.
- **MR-5T** Bridge Studio: Broadcasting, scenes, capture sources, camera, audio mixer, overlays, recording, clips, captions, stream health, adaptive quality, hardware encoding and creator controls. Respect consent, recording indicators and platform security boundaries.
- **MR-5N** Bridge Connect: Official imports and exports, external integrations, webhooks, calendars, documents, developer services, Matrix, ActivityPub and other justified interoperability standards. Use secure credentials, scoped authorization and revocation.
- **MR-5R** Bridge Creator: Visual tools for bots, games, worlds, rooms, themes, forms and dashboards. Include safe sandboxing, versioning, undo/redo, permission manifests, asset validation and marketplace preparation.
- **MR-5M** Bridge Media: Watch Together, shared listening, synchronized playback, playlists, queues, host transfer, bookmarks and media libraries. Respect licensing, copyright, provider restrictions and DRM boundaries.
- **MR-5D** Bridge Identity and Presence: Community-specific profiles, avatars, biographies, privacy controls, audience previews, custom presence states, expiration times and optional social activity matching.
- **MR-5B** Bridge Digital Wellbeing: Focus modes, quiet hours, notification summaries, priority contacts and optional local usage information. Avoid manipulative engagement mechanisms.
- **MR-5L** Bridge Labs: Stable, beta and experimental feature channels, dependency checks, safe migrations, rollback and kill switches. Experimental flags must never bypass security gates.
- **MR-5O** Bridge Core: Authentication, accounts, messaging, communities, channels, direct messages, group conversations, friends, forums, threads, polls, events, scheduled messages, notifications, search, permissions, moderation, file sharing, profiles and accessibility.
