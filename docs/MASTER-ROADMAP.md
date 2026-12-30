# Master roadmap

The one place where the owner's directives of 2026-12-24 meet what exists: the
master development directive, the redesign directive, Appearance Studio, advanced
differentiation, modular architecture and resilience, the remaining security,
reliability and performance gaps, and production readiness. Where they ask for the
same thing it is listed once. Detail and evidence stay in their own documents;
this page says what comes next and why.

Requirements by name: [`MASTER-REQUIREMENTS-MATRIX.md`](MASTER-REQUIREMENTS-MATRIX.md). The directives themselves:
[`MASTER-DIRECTIVES.md`](MASTER-DIRECTIVES.md). Where the work stands: [`DEVELOPMENT-HANDOFF.md`](DEVELOPMENT-HANDOFF.md).

Related: `p7-p10-offline/CLOSURE-REGISTER.md` (native client, games, media),
`p7-p10-offline/REQUIREMENTS-MATRIX-P8-P10.md` (P8–P10 rows),
`P7_CLOSURE_REGISTER.md`, `p7-p10-offline/ARCHITECTURE-DECISIONS-PENDING.md`
(open owner decisions), `ADR-0015-rust-gpui-desktop-target.md`.

## What does not change

- Rust and GPUI for the desktop. Electron gets security and compatibility fixes
  only, and goes only after GPUI is accepted on Windows, Linux and macOS.
- Node.js/TypeScript server and Svelte web client stay
  unless a measurement argues for a change, written down in an ADR.
- Phones: native apps in Kotlin/Compose and Swift/SwiftUI on the shared Rust core
  ([ADR-0018](ADR-0018-native-mobile-clients.md), owner, 2026-12-27). The Capacitor
  apps stay until those pass parity and real devices.
- mediasoup 3.34.0. MEDIA-11 keeps its thresholds.
- Controller Pass is off by default until people have tried it on real devices
  and somebody independent has reviewed it. Its input travels encrypted through
  the media server; there is no direct fallback.
- One branch, `feat/p7-p10-continuation`. No merge into `main`, paid service,
  payment, marketplace publishing or new account without the owner.
- Product domains are names for parts of one program, not separate programs,
  repositories or services.
- Private content goes to no AI provider without the person's consent, and never
  silently.
- No completion percentages and no claim to be better than another product
  without a comparison somebody else can repeat.

## States

A row carries the highest state that has evidence; "compiles" is not a state.

| State | Means |
|---|---|
| none | nothing usable |
| partial | some of it works; the row says what is missing |
| implemented | all of it can be used |
| tested | automatic tests cover it |
| live | tried between real processes on one machine |
| physical | tried by people on real devices |
| reviewed | reviewed by somebody independent |
| ready | everything above that applies, and operated |
| blocked | waits for something outside this repository |

Nothing in this project is `physical`, `reviewed` or `ready` yet.

## Order of work

Priorities guide; work that can go on does not wait for work that is blocked.

### A. Foundation

| Row | State | Next | Needs |
|---|---|---|---|
| A1 Redesign of the native shell: rail, sidebar, header, menus, palette, messages, composer | tested, pictures looked at | — | — |
| A2 Redesign of the remaining screens: sign-in, voice room, activities, world, games, members, search, notifications, profile, security, bots, roles, moderation | tested, pictures looked at | cover pictures of events and the banner of a server (web only today) | A1 |
| A3 Appearance Studio | tested; used by hand in the real client under Xwayland only: nine themes and the system's, 22 own colours with contrast checks, eight layouts, parts moved by drag or button, six message styles, fonts, pictures, icons, profiles with rules, trial with undo, import and export, recovery | code font, letter spacing (GPUI 0.2.2 has none), live blur behind panels, split view, separate windows, icon packs, rules by power or display, sync between devices; a physical Windows, Mac and Linux desktop | A1 |
| A4 Native parity with the web | partial | closure register | — |
| A5 P8–P10 rows that can go on | partial | requirements matrix | owner for some |
| A6 MEDIA-11 | live: 20 of 20 cycles on the hosted lab, both ways, twice, thresholds unchanged; cost for the sound measured: none found from 300 kbit/s up, one remains at 150 kbit/s | the cost at 150 kbit/s; real networks | kept open by the owner (2026-12-24) |
| A7 Modules: what is not used is not started | partial (games and media start when opened) | one list of modules with switch, state and measured cost | A1 |
| A8 Native Android and iOS apps | started | what is there and what is missing, row by row: [`mobile/NATIVE-PARITY.md`](mobile/NATIVE-PARITY.md) | real devices, push credentials |
| A9 One core for game rules and physics | partial (rules in Rust with golden vectors; the server runs TypeScript) | [directive 47](MASTER-DIRECTIVES.md): review, Rapier where it helps, phones | A8 |

### B. Reliability and performance

| Row | State | Next | Needs |
|---|---|---|---|
| B1 Drawing at the refresh rate of the screen, modes, no drawing while idle | tested: nothing is drawn at rest; follows the screen the window is on; five modes, no cap unless asked for; measured in software only (`p7-p10-offline/NATIVE-UI-PERFORMANCE-20261224.md`) | measure on hardware | a real graphics card and fast screens |
| B2 Adaptive performance: budgets, pressure, battery | live on Linux, drawn in software: pictures are decoded two at a time to the size shown and kept within a budget; a busy processor stops movement and slows drawing (setting Automatic only); short memory lets go of pictures and channels out of sight; Appearance shows the load. Short memory was only made up in tests. Windows was compiled and not run, macOS neither; battery not run on a laptop | try on Windows, on a computer with 4 GB and on a laptop; ready-made profiles | B1, A7 |
| B3 Control Center: performance, security, privacy, storage | live on Linux: one screen says whether the way to the server is encrypted, that messages are not end-to-end encrypted, the second factor and the address, who may write, notices, the load, and what is kept on the computer; copies of background pictures that no look has can be deleted. Windows was compiled and not run | measurements (F3); try on Windows | B2 |
| B4 Resilience: safe start, last good settings, crash recovery, database check | live on Linux, with faults made on purpose: a damaged draft database, a full disk, no key store, and a client killed before the server answered. The person is told why nothing is kept and repairs, tries again, or goes on without saving; nothing is sent without durability unless they choose so. The repair takes over what can be read and keeps the damaged file; settings that make no sense are put aside; the place of the last internal error is noted on this computer, without its words. The damaged-database, full-disk and killed-client runs used a fixed test key, because the lab has no key store. Windows was compiled and not run | try with a real key store, on Windows and macOS; loss of power; the server's own database | — |
| B5 Network: modes, metered links, priorities | partial (reconnect, resend, dedupe, simulcast) | network modes | — |
| B6 Accessibility: keys, screen readers, captions, contrast | partial | own key bindings; captions | devices |
| B7 One permission model for modules, automations and plugins | partial (bot scopes, plugin capabilities) | shared list of capabilities | — |

### C. What makes Bridge different

| Row | State | Next | Needs |
|---|---|---|---|
| C1 Spaces | none | a profile of A3 with pinned places, notification rules and panels | A3, A7 |
| C2 Automation | none | local triggers, conditions, actions; limits, loop guard, history | A3, B7 |
| C3 Presence: more states, end times, who sees them | partial | server fields, then clients | — |
| C4 Identity: a profile per community, who sees what | partial (server member profile) | visibility rules and preview | — |
| C5 Wellbeing: quiet hours, summaries, priority people | partial (notification settings) | quiet hours and exceptions | — |
| C6 Continuity: drafts, read positions, moving a call | partial (read positions) | drafts across devices; device trust ADR | device trust review |
| C7 Knowledge: notes, tags, links, from message to note | partial: pages of a channel with links to one another and earlier versions, in every client ([ADR-0017](ADR-0017-shared-pages-and-merging.md)); no personal notes, tags or backlinks | local notes first | — |
| C8 Media together | partial (watching together, soundboard) | queue and handing over the host | rights for each source |
| C9 Workspace: documents, tasks, calendar, whiteboard | partial (events, drawing, pages and tasks of a channel) | ADR on merging edits, then notes and tasks | C7 |

### D. Creators and other systems

| Row | State | Next | Needs |
|---|---|---|---|
| D1 Studio: scenes, mixer, recording, clips | none | mixer and local recording with consent shown | B2 |
| D2 Connect: imports, integrations, Matrix, ActivityPub | partial (portable communities, webhooks, federation) | list of connections and revocation | accounts at the services |
| D3 Creator: visual editors for bots, worlds, games | none | bots first, on existing scopes | C2, B7 |
| D4 Labs: channels and switches for experiments | none | flags that never open a security gate | A7 |
| D5 Intelligence: own provider, local models | partial (server AI routes, policy) | consent and context shown natively | owner for hosted models |

### E. Ecosystem and scale

| Row | State | Next | Needs |
|---|---|---|---|
| E1 SDK, WASM plugins, marketplace foundations | partial | signing and permission manifests | owner decisions |
| E2 Load tests 1 k → 1 M | partial (one machine) | larger steps | paid machines: owner |
| E3 Usability with people, comparison with other products | none | tasks and method written down | people |

### F. Security gaps that come before optional features

| Row | State | Next | Needs |
|---|---|---|---|
| F1 End-to-end encryption of direct and group messages, attachments, private channels | live on Linux between native clients over a real server and PostgreSQL: messages, files, pictures, voice messages, several devices, sign-out, groups; nothing readable in database or log. MLS through OpenMLS ([ADR-0016](ADR-0016-end-to-end-encryption-mls.md)) | web and phone clients; real key stores of Windows, macOS, GNOME; private channels need a decision | independent review before it is called ready |
| F2 Sessions one by one, recent security activity | live on Linux, native and web (web in tests only), tested against a real PostgreSQL: a token names its session and counts only while that session is open, asked at every request; ending one ends its API, media, live connection and pushes | trusted devices tested against a real PostgreSQL on web and desktop (migration 145): the owner marks a session as their own device after a fresh proof, every open session is told, and a mark changes no rule of signing in; tying a marked device to its encryption keys waits for F1 on web and phones | — |
| F3 Control Center measurements: processor, graphics, frames, network, modules | tested, live (Linux, software drawing) | processor and memory of the program itself, time per picture, answer time of the server, with graphs of two minutes; graphics card and its memory where the system tells; lost sound packets in a voice channel; battery; which parts run; messages waiting. Measured only while the page is open, neither kept nor sent. "Show folder" was tried against a portal that succeeds, one that fails and one where the person cancels: after a failure it now opens the folder the ordinary way | how many bytes go over the network is not measured, and no processor time per part; graphics memory only on Linux with a real card and on Windows, seen on neither; macOS says nothing about it |
| F4 Memory of the native client below 100 MB | physical on one Windows laptop, one text channel open: 78 MB, 30 of it private, and 39 MB on the graphics card; window in 0.5 s, 144 pictures a second on its 144 Hz screen, next to no processor while nothing moves ([figures](p7-p10-offline/NATIVE-UI-PERFORMANCE-20261224.md)). The program could not start on Windows before this day | the same with channels full of pictures, in a call and after hours; a computer with 4 GB | Linux and macOS on a real card: hardware |
| F5 Recovery of the server's database, interrupted migrations and updates | live on one machine: killed database and server, first installation killed at three points (a real bug found and fixed), a rotten page, back to a moment, and an upgrade from the previous release killed inside the first, a middle and the last new migration, by a dead server and by a dead database (`scripts/selfhost`, scenarios `crash migrate upgradecut corrupt pitr`; three more defects found and fixed) | the same under Docker Compose | a real power cut: hardware |

### G. Production readiness

Said by the owner on 2026-12-24. Legal texts are drafts until a lawyer has read them;
nothing is published, bought, paid for or promised to anybody without the owner.

| Row | State | Next | Needs |
|---|---|---|---|
| G1 Privacy law: access, export, deletion, retention, consent | partial: export and access requests, erasure policy for every table, retention jobs, incident runbook; drafts and data inventory in `docs/legal/`, not checked by a lawyer | an end for the moderation log; a question about age | lawyer (GDPR, KVKK, DSA) |
| G2 Copyright notices and disputes | partial: draft procedure (`docs/legal/COPYRIGHT-NOTICES.draft.md`) | notice, counter-notice, repeat rules, on the report queue | lawyer |
| G3 Child safety | partial: who may write, blocking, reports, automod, join-burst protection | defaults by age group, unwanted contact, link warnings; no surveillance and no way around encryption | owner: age policy; lawyer |
| G4 Appeals against moderation | live: a ban, a timeout or a kick is appealed and decided in the native client against a real server (`tests/live_appeals.rs`); table, routes, erasure and retention tested on PostgreSQL; web screens tested and seen in a browser | an appeal against the operators themselves | owner: 30 days, one appeal each, reviewers, 90 days of keeping (N5) |
| G5 Administration centre | partial: statistics, users, federation, broadcast, logs on the web; administration log sealed row by row and checked from the web panel; roles with capabilities instead of one `isAdmin` | health, storage, incidents, reports across communities, emergency switches | — |
| G6 Status and incidents | partial: health routes, uptime rules, incident runbook | status page that lives apart from the server, incident records, planned maintenance | a second host: owner |
| G7 Abuse and overload | partial: shared rate limits, login lock, proof-of-work captcha, upload and connection limits, load and fault scripts for our own lab | credential-stuffing test, attachment scanning in operation | provider for volumetric attacks: owner |
| G8 Replication, point-in-time recovery, regions | point-in-time recovery: scripts, off by default, tried on one machine (`docs/BACKUP-RESTORE.md` §7); replication and regions: none | replication tried between two local instances | second host: owner |
| G9 Release stages | partial (`BETA-PLAN.md`, `ops/RELEASE_AND_ROLLBACK.md`) | entry and exit of all seven stages, for the native client too | people; owner for each release |
| G10 Onboarding, feedback, crash reports by consent | partial: first steps on the web, client error reports without personal data | native crash report the person reads before sending | — |
| G11 Cost model, 100 to 1,000,000 people | implemented, tested: `scripts/cost-model`, `docs/COST-MODEL.md`; mostly guesses, marked as such | load test close to the limit instead of three guesses | owner for prices |
| G12 Developer portal, SDKs, examples that compile | partial: OpenAPI, bot SDK, game SDK, webhooks, plugins | Rust SDK, versioning and compatibility policy, examples in CI | owner decisions for signing and the marketplace |
| G13 Brand | partial: name, colour, one icon, sounds of the native client | logo variants, sounds, guidelines, as proposals; the present look stays the default | owner's choice |
| G14 Help and support | partial: deployment and self-hosting guides, security reporting, questions, troubleshooting and known limits (`docs/HELP.md`) | migration guides, help inside the client | — |
| G15 Independent audit and bug bounty | none | scope and rules prepared | owner, money |

Essential privacy, security and accessibility never cost money. Administration never
reads encrypted content.

## Rules for what is imported

Themes, layouts, profiles, automations and packs are data. They are read by a
versioned schema with limits on size and count, never run code, never name files
outside themselves and never cause a network request. What cannot be read leaves
the last good settings in place. No setting can hide a security warning, a
consent question, the emergency stop of Controller Pass, or the way back to the
settings.
