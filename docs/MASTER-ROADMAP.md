# Master roadmap

The one place where the owner's directives of 2026-12-24 meet what exists: the
master development directive, the redesign directive, Appearance Studio, advanced
differentiation, and modular architecture and resilience. Where they ask for the
same thing it is listed once. Detail and evidence stay in their own documents;
this page says what comes next and why.

Related: `p7-p10-offline/CLOSURE-REGISTER.md` (native client, games, media),
`p7-p10-offline/REQUIREMENTS-MATRIX-P8-P10.md` (P8–P10 rows),
`P7_CLOSURE_REGISTER.md`, `p7-p10-offline/ARCHITECTURE-DECISIONS-PENDING.md`
(open owner decisions), `ADR-0015-rust-gpui-desktop-target.md`.

## What does not change

- Rust and GPUI for the desktop. Electron gets security and compatibility fixes
  only, and goes only after GPUI is accepted on Windows, Linux and macOS.
- Node.js/TypeScript server, Svelte web client and Capacitor mobile apps stay
  unless a measurement argues for a change, written down in an ADR.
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
| A6 MEDIA-11 | live: 20 of 20 cycles on the hosted lab, both ways, thresholds unchanged | cost for the sound; real networks | kept open by the owner (2026-12-24) until both are measured |
| A7 Modules: what is not used is not started | partial (games and media start when opened) | one list of modules with switch, state and measured cost | A1 |

### B. Reliability and performance

| Row | State | Next | Needs |
|---|---|---|---|
| B1 Drawing at the refresh rate of the screen, modes, no drawing while idle | tested: nothing is drawn at rest; follows the screen the window is on; five modes, no cap unless asked for; measured in software only (`p7-p10-offline/NATIVE-UI-PERFORMANCE-20261224.md`) | measure on hardware | a real graphics card and fast screens |
| B2 Adaptive performance: budgets, pressure, battery | live on Linux, drawn in software: pictures are decoded two at a time to the size shown and kept within a budget; a busy processor stops movement and slows drawing (setting Automatic only); short memory lets go of pictures and channels out of sight; Appearance shows the load. Short memory was only made up in tests. Windows was compiled and not run, macOS neither; battery not run on a laptop | try on Windows, on a computer with 4 GB and on a laptop; ready-made profiles | B1, A7 |
| B3 Control Center: performance, security, privacy, storage | live on Linux: one screen says whether the way to the server is encrypted, that messages are not end-to-end encrypted, the second factor and the address, who may write, notices, the load, and what is kept on the computer; copies of background pictures that no look has can be deleted. Windows was compiled and not run | list and end single sessions (needs a server route: today all of them end together); try on Windows | B2 |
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
| C7 Knowledge: notes, tags, links, from message to note | partial (saved messages) | local notes first | — |
| C8 Media together | partial (watching together, soundboard) | queue and handing over the host | rights for each source |
| C9 Workspace: documents, tasks, calendar, whiteboard | partial (events, drawing) | ADR on merging edits, then notes and tasks | C7 |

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

## Rules for what is imported

Themes, layouts, profiles, automations and packs are data. They are read by a
versioned schema with limits on size and count, never run code, never name files
outside themselves and never cause a network request. What cannot be read leaves
the last good settings in place. No setting can hide a security warning, a
consent question, the emergency stop of Controller Pass, or the way back to the
settings.
