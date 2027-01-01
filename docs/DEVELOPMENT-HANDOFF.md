# Development handoff

For whoever goes on from GitHub alone, on any computer. Newest batch first; keep the last few, older ones are in
the history. What is to be done: [`MASTER-ROADMAP.md`](MASTER-ROADMAP.md) and [`MASTER-REQUIREMENTS-MATRIX.md`](MASTER-REQUIREMENTS-MATRIX.md).

## Rules in short

One branch, `feat/p7-p10-continuation`. No merge into `main`, no force-push, nothing bought or published, no
security-sensitive switch on by default without the owner. Before you start: `git fetch`, look at the last push and at
running CI, and do not work next to somebody else. Local copies of November (`claude/p7-integration-wayland`,
`1c24c53a`) are out of date and are not to be merged.

**Claim before you build.** Sessions do not see each other; on 2026-12-26 two of them built signing in by QR code at the same time. So, before the first line of code:

```bash
node scripts/claim-work.js
node scripts/claim-work.js take D28-01-09 --by mac --what "Several accounts"
node scripts/claim-work.js done D28-01-09 --by mac
```

The claim is pushed at once ([`requirements/CLAIMS.tsv`](requirements/CLAIMS.tsv)); one that is refused means that somebody else has it: take something else. It ends by itself after
24 hours (`--hours`, 72 at most). Work that is only on one computer is seen by nobody: push it at the end of each batch.

A claim commit says `[skip ci]`, so it starts no CI run. **The owner's order of 2026-12-28 for PR #770:** two sessions
build at the same time, so neither merges until both are done with everything they can build. Until then, push
batches of code to `backup/p7-p10-continuation` (no PR, its pushes run no CI) or, on this branch, with `[skip ci]` in
the head commit; claims go here as usual. Once both are done, the work is put together here, the whole CI matrix runs on
that head, every failure is fixed, and only then is it merged, after which CI on `main` is checked. A session that is
done with all it can build writes one dated line under **Sessions done** here, with its name and last commit.

**Sessions done:**
- duet, 2026-12-28 19:55Z, last code commit `93655e0e`: done with what it set out to build in this round; whole
  server suite (16,115) and web suite (7,697, branches 90.02 %) pass here except the sqlite record backend suite, which
  needs Node 24 as CI has. Rows it looked at and left: a person's yes to AI and a preview of what is sent
  (D10-13-05, -07, -10: they change every AI route), whiteboards that are kept (D10-11-07), clips (D10-18-15); the
  rest of the partial rows need a device, an outside server, the owner, or are the other session's claims.
- **The owner's order of 2026-12-28 19:35Z:** duet has stopped and holds nothing. The other session (cloud) owns
  Bridge alone from now on: it finishes what is left, runs the whole CI matrix on one head and merges PR #770 only
  after that is verified, without waiting for its claims to run out. What duet left is in the line above and in
  the PR comment of 19:25Z on the three failed checks of `cb30f72b`.
- **The owner's correction of 2026-12-28 19:46Z, which replaces the order above:** duet is the one and only Bridge
  session from now on. It resumes from `6e43139e`, finishes the remaining rows, runs the whole CI matrix and merges
  PR #770 only after that. **Any other session that reads this: stop, push nothing more, and hand your work over by
  writing it here.** Its four open claims (native phones, the game core, the Rust bot SDK, encryption on the phones)
  were taken out of `requirements/CLAIMS.tsv` by this order; duet looks at what of them is on the branch and goes on
  from there, without waiting for them to run out.

## Start on a new computer

```bash
git clone --branch feat/p7-p10-continuation https://github.com/fatihcayiroglu/Bridge.git
```

Node 24.20 (22.19 at least), PostgreSQL 16 or 18, Redis; Rust stable for `rust/` and `prototypes/gpui-client`. Then `npm ci`, and
`npm ci && npm run build` in `server/`. `npm run build` at the top rewrites three tracked files (`client/index.dist.html`,
`client/marketplace.dist.html`, `client/sw.js`): do not commit them by accident.

On macOS: `MN_PG_BIN=/opt/homebrew/opt/postgresql@18/bin` for `scripts/selfhost`. Five tests need `npm ci` in
`electron/`; tests that use a second loopback address fail there and pass in CI.
The whole server suite in one process runs out of memory with 8 GB: `npx jest --maxWorkers=2 --workerIdleMemoryLimit=1200MB`.

## Batch of 2027-01-01 (codex): PR #774 failing-gate remediation

- At `1ba8ccef`, PR #774 had 8 completed workflows, 5 failing. All 16,288 server unit tests passed, but the branch gate was 89.78% (required 90%).
- Applied the exact rustfmt hunks in the Rust / GPUI runner logs across nine files, without changing the format check.
- The GPUI keyboard poll test expected ASCII `2-10` but the Turkish accessibility string had changed to an en dash. It now checks the actual localized validation alert, still requiring no vote/create command to be sent for invalid input.
- The Android shell test now executes the packaged inline theme bootstrap for all six themes (including contrast), system preferences and invalid saved values, instead of matching an obsolete five-item source literal.
- Native iOS warnings-as-errors: immutable socket address length is bound with `let`; the address alone remains mutable for the pointer API.
- The Self-host Compose artifact showed Cargo unable to load `bridge-voice/Cargo.toml` through the phone workspace. Copy the voice crate and its workspace manifest into the existing WASM build stage; runtime image unchanged.
- Added unit coverage for game-course permission gating, strict parsing, tenant scope, version conflicts, audit behavior and transactional persistence/error paths; the real PostgreSQL integration suite stays unchanged. The CI artifact showed 142 branches across the two files had zero unit coverage.
- Local evidence: 33 route and 12 repository cases executed using the fetched production source with test-only in-memory dependencies and a local Express harness; six saved themes and four fallback/system cases executed in Node. The complete Jest, Rust, Xcode and Docker gates are NOT claimed locally; the PR CI must verify these. No coverage thresholds, feature security rules, or workflows were changed.

## Batch of 2027-01-01 (antigravity): iOS ReplayKit, GPU video/HDR10, local background effects, desktop cue volume, and CI readiness

- **iOS ReplayKit screen sharing** (`native-mobile/ios/BridgeBroadcast/`, `native-mobile/ios/Shared/ScreenBroadcastProtocol.swift`,
  `native-mobile/ios/Bridge/Sources/ScreenShare.swift`, `VideoCall.swift`, `Session.swift`, `project.yml`): Broadcast Upload Extension
  (`com.bridge.app.next.broadcast`) encoding H.264 Baseline via VideoToolbox and streaming length-prefixed Annex B frames over an App Group
  (`group.com.bridge.app.next`) Unix domain socket to the call-bound `ScreenShare` handle in `bridge-mobile`, failing closed when no call is armed
  and revoking on call leave/end/sign-out. XCTest coverage added for sizing, framing, socket IPC, keyframe control, and stop revocation (macOS
  simulator build/test runs in CI).
- **Android screen sharing & Rust media verification**: fixed `missing_debug_implementations` and `clippy::redundant-closure` on `ScreenShare`
  in `rust/bridge-mobile/src/video.rs`; verified `cargo clippy --locked -p bridge-mobile --tests --examples -- -D warnings` and live two-phone
  tests against a real PostgreSQL + Redis + mediasoup 3.34.0 server (camera + screen share, Parkour Party community course, spatial voice).
- **GPU video pipeline, shared textures & HDR10** (D13-05-07, D13-05-10, D17-02-04; `prototypes/gpui-arcade/gpu3d/src/video_pipeline.rs`):
  `SharedTextureHandle` + bounded LRU `SharedTexturePool`, WGSL I420/NV12 to RGBA8 shaders (BT.601/709/2020 limited & full range) with CPU
  reference fallback, and `HdrCapabilities` + ST.2084 PQ EOTF/OETF + BT.2020→BT.709 gamut map + ACES HDR10-to-SDR tone-mapping (GPU & CPU parity
  verified in `bridge-gpu3d` tests, clippy clean).
- **Local background blur & virtual background** (D16-06-09; `prototypes/gpui-client/bridge-voice/src/video/background.rs`): optional,
  off-by-default, 100% local `BackgroundProcessor` with separable box blur, solid virtual color, custom virtual image, per-frame timing
  telemetry, and automatic budget-guard fallback to `Off`.
- **Desktop cue volume control** (`prototypes/gpui-client/app/src/cues.rs`, `ui/notices.rs`): accessible `- / volume% / +` controls in
  Notifications settings persisted to `cues.json`.
- **CI & regression fixes**: `prototypes/gpui-client/app/src/i18n/catalog.rs` (update `CATALOG` array length `2097` → `2100` for the 3
  `PhoneScreen*` entries added in `cd72602b`), `server/routes/gameCourses.ts` (`requireServerManager` recognized by static tenant-isolation inventory),
  `server/tests/social-world-games.test.ts` (pass community `course` setup via `parseSetup` for Mini Golf & Parkour Party replays),
  `client/js/core/server-settings/tabs/ParkourCourses.svelte` (avoid ES2022 `.at(-1)` for `svelte-check` browser target),
  `client/tests/golf-courses-tab.test.ts` (wait for post-save `busy` reload to clear before next edit).
- **Register (`REGISTER.tsv`)**: moved D13-05-07, D13-05-10, D16-06-09, D17-02-04 (`none` → `tested`), D10-05-45/46 & D10-19-16/17
  (`implemented` → `tested` after 56/56 Matrix/IRC tests), and D10-20-03 & D10-07-12 (`none` → `partial` with world room & course editor evidence).

## Batch of 2026-12-28, late (duet): typing together, dashboards, Studio, shortcuts, media budgets

- **Typing together in channel pages** (D10-11-11, D10-12-11, D10-11-01; [ADR-0020](ADR-0020-pages-typed-together.md),
  migration 140): an RGA in runs (`server/lib/pageCrdt.ts`, mirrored in `client/js/core/workspace/page-crdt.ts`, kept
  equal by `client/tests/page-crdt-mirror.test.ts`), ordered by the server one change at a time under the page's lock,
  the rules of the channel on every batch, a log of at most 400 changes by session (never by person), a whole-page save
  followed by the shared text. `live-page.ts` sends in batches and puts waiting changes back on a reloaded text.
  119's rollback drops 140's tables first.
- **Pages without a connection** (D10-11-10, -13 still partial): the list and the pages read here before, kept
  encrypted (`local-first/page-cache.ts`), shown with when they were read; gone on a refusal, with the channel and with
  the account.
- **Dashboards of a community** (D10-20-07, migration 141): MANAGE_SERVER, up to ten, tiles of the stats, a channel's
  tasks and notes; figures read when looked at, with the rights of whoever looks. Community settings > Dashboards.
- **Studio** (D10-18-02, -07, -11 to -14, -16): scenes, overlays, a mixer with filters, recording (also multitrack) and
  trimming, sent as the screen share. **Shortcuts and controls** (D29-09-03/05/06, D12-05-12, D13-03-12, D10-34-16,
  D10-07-09): own keys, back and forward, the tour again, picture in picture, search among many in a call, one-handed.
- **Desktop**: who writes the pictures, Bridge, the chip or the processor (D15-05-10); quiet hours (D10-23-02).
- **Media budgets** (D13-11-28): `p7-p10-offline/MEDIA-RESOURCE-BUDGETS.md` and `media-budgets.json`, checked by
  `server/tests/media-budgets-contract.test.ts` against the code and the measurements. Received audio is 72 kbit/s a
  person with its headers, not 64.
- **Whole suites here**: server 16,115 tests with coverage (lines 96.4 %, branches 90.2 %); four contract failures
  from today's tables fixed in `40e9bd1c`.

## Batch of 2026-12-28, evening (cloud, the Duet that took over): status page, incidents, event and creator discovery

- **Status and incidents** (D10-39-01, -06…-09, migration 137, `server/lib/incidents.ts`, `server/routes/status.ts`):
  `GET /api/status` gives four parts (messaging, voice and video, files and media, signing in) in one of four states, from
  the node's own checks and from open incidents; `/api/status/incidents.atom` is the feed. Staff with `incidents.manage`
  open an incident in Admin > Incidents, update it by stage and write its postmortem. People who ask in Settings >
  Notifications get a notice at the top of the app. `scripts/status-page/build.mjs` builds a static page apart from the
  service (`docs/STATUS-PAGE.md`; where it is hosted is the operator's).
- **Event discovery** (D10-14-02, `GET /api/discover/events`, `server/lib/eventDiscovery.ts`): the next occurrences in 60 days
  of events in listed communities with members, where the viewer is not banned, only for the whole community or for a
  channel everyone may see; never the place, picture, channel, organiser or attendees. Discover > Events.
- **Creator discovery** (D10-14-03, migration 138, `server/lib/creatorDiscovery.ts`): nobody is listed until they turn it on
  (Settings > profile faces); only the creator facet while everyone may see it, never a teen, never across a block; staff
  with `content.remove` take a listing out (`PUT /api/admin/users/:id/creator-hold`, in the admin log). Discover > Creators.
- **Sound profiles** (D15-04-11, `client/js/core/voice/audio-profiles.ts`, Settings > Devices): speaking, gaming, music or
  own settings; own settings send exactly as before.
- **Developers** (D10-40-01, -13): `/developers` is made from the API description (`server/lib/developerPortal.ts`);
  `npm run sandbox` runs the production build on its own database, Redis and files with made-up data (`scripts/sandbox`).
- **A person's own AI key** (D10-13-03, migration 139, `server/lib/personalAiKey.ts`): off unless the operator sets
  `BRIDGE_AI_PERSONAL_KEYS=1` (owner's call); sealed with a key derived from `AP_ENCRYPTION_KEY`, keeping one needs the
  step-up `ai.key`; only a person's own summaries, translations and suggested replies use it, never moderation.
- **Bridge World and the ten games on the phones** (D47-01-09): the client side of the world and its games is one crate,
  `rust/bridge-play` (moved from the desktop's `world/`, with its tests; since 2026-12-31 the desktop uses it too, and its `world/` keeps only what its window adds: selection, map, controls, results and voices by distance),
  used by `rust/bridge-mobile/src/play.rs`, which also draws the picture with `bridge-soft3d`. Screens:
  `WorldScreen.kt`, `WorldViews.swift`. Two phones play a round against a real server in `live_server.rs`; the native
  job's test server opens its world (`SOCIAL_WORLD_ENABLED`, test only). The games' lines in ten languages are written
  by `native-mobile/tools/strings.mjs` into `rust/bridge-play/src/hud_texts.rs`.
- **Rust SDK for bots** (D10-40-02, `rust/bridge-bot`): `Bot` for the REST calls (commands, replies; waits out 429 up to
  three times), `events::connect` for commands and button presses over the socket, `webhook::Verifier` for signed
  webhooks (vectors computed by `server/lib/webhookSignature.ts`). `examples/dice.rs`; a live test against a real server
  runs in the native job. The developer portal shows it beside the JavaScript example.
- **Asking the pages** (D10-13-12, `POST /api/servers/:sid/workspace/ask`, `server/lib/knowledgeAsk.ts`): the five pages that
  fit best in channels the person may read go to the AI provider as numbered data and the answer names them; without AI,
  with AI off for the community or with a failing provider the same pages come back. Pages > Ask the pages.
- **The room of a voice channel's world** (D10-09-03, D10-20-04, migration 142, `server/lib/social-world/room-decor.ts`,
  `rust/bridge-game-core/src/room.rs`): whoever may manage the channel picks the square's look and up to 24 things
  (channel menu > World room, web). The server refuses a thing outside, on a spawn place, on a prop or another thing,
  and any room that shuts a place in (flood fill on a quarter-metre grid); a change reaches the world at once and moves
  whoever stands there. Phones and desktop draw it with the shared core (`world::scene_in`, `Room::step`/`route`).
  Off with the world.
- **Defects found and fixed**: erasing an account failed when a column with a foreign key to users was anonymized with the
  tombstone id (feedback, tournaments, workflows, Labs switches): such a column now becomes NULL. The media pool never
  exported `getWorkerStats`, so a node with `REQUIRE_SFU` was never ready. Staff announcements were never shown in the web app.

## Batch of 2026-12-28, afternoon (cloud): continuity, profiles, Watch Together, Builder, Connect, Media, accessibility

- **Continuity** (D10-17, migration 133): carry a conversation, a message, a link, a call, a game or clipboard text to
  another of one's own devices; clipboard text only when the person turned it on.
- **Verified links** (D10-22-11/12, migration 134, `server/lib/linkVerification.ts`): a page shows it is the person's by a
  `rel="me"` link back or their code; read once through the outbound guard; shown on the profile and to other servers.
- **Watch Together queue and hand-over** (D10-21-09/12): anyone watching queues (10 each, 50 in all); the host moves,
  plays next and hands control to another watcher. Desktop client and server.
- **Builder** (D10-20-01/06): a command bot made from workflow blocks (`here` channel), and forms of a channel
  (migration 135, `routes/channelForms.ts`, Channel pages > Forms) with results and CSV.
- **Connect** (D10-19-03/06/07): events from an iCalendar file (`server/lib/icalendarImport.ts`, events panel), channel pages
  to and from Markdown (`client/js/core/workspace/page-files.ts`), and friends found in a contacts file, read on the device
  only (`client/js/core/friends/contact-import.ts`). Live links to outside accounts (Google, Microsoft, GitHub and so on)
  need applications and accounts there: owner.
- **Media library** (D10-21-04/05/06/08, migration 136): Settings > Media keeps playlists and albums (links only), a
  playlist can be shared to a channel (Channel pages > Playlists), and a play history of Watch Together is kept only when
  turned on. `routes/mediaLibrary.ts`, `routes/channelPlaylists.ts`.
- **Accessibility**: colour-blind palettes (D29-02-06, `client/css/modules/colour-vision.css`, Settings > Appearance), status
  shapes in the member list, and read aloud on the device (D10-34-11, `client/js/core/messages/read-aloud.ts`).
- **The iOS live test** (`native-mobile.yml`, SessionTests testAgainstARealServer) fails from b8f36d8 on. Probes of single
  commits: 6f15948, 936735c and a12e361 pass; b8f36d8 and every later one fail. The test server stops answering about ten
  minutes into the Xcode build (pool connection timeouts, then no log lines); the same order of steps signs in at once here.

## Batch of 2026-12-28, midday (cloud): presence, Labs, Workspace and Knowledge (D10-22, D10-24, D10-11, D10-12)

- **Status words, intent and timed status** (D10-22-14/15/16): migration 129, `server/lib/presenceIntent.ts`,
  `server/jobs/statusExpiry.ts`; Settings > Profile.
- **Bridge Labs** (D10-24): `server/lib/labs/` (catalogue, evaluation, HMAC-signed switches with history and rollback),
  `routes/labs.ts`, migration 130, Settings > Labs and Admin > Labs (`labs.manage`). The only experiment, end-to-end encrypted
  messages, stays locked behind the operator switch `BRIDGE_E2EE_ENABLED` and is not turned on.
- **Bundle budget**: total raised to 4,500 KB by the owner (2026-12-28 09:23Z); the first-download limit is unchanged.
- **Workspace and Knowledge**: migration 131 (task columns, page tags and links, personal notes with versions);
  `routes/workspace.ts` (search and files across the readable channels of a community), `routes/notes.ts`; the workflow action
  `add_task`. Client: tags, backlinks, link map (`client/js/core/workspace/LinkGraph.svelte`), board and files in channel pages;
  personal notes (`client/js/core/workspace/NotesPanel.svelte`, command palette "My notes").
- Still open here: live co-editing and CRDT (D10-11-01/10/11/13, D10-12-11; see ADR-0017).

## Batch of 2026-12-28, morning (cloud): workflows and spaces (D10-15, D10-16)

- **Workflows of a community** (D10-15, `server/lib/automation/`, `routes/automation.ts`, migration 127,
  Settings > Workflows in community settings): triggers, conditions, branches, variables, delays, schedules,
  templates, history, test runs, pause, import/export, versions. Every step runs with its maker's rights at the time
  it runs; limits on runs, starts, sends and repeated text; five failures in a row pause it. No OS commands or
  network access by design (D10-15-22).
- **Bridge Spaces** (D10-16, `client/js/core/spaces/`, Settings > Spaces, the space bar under the channel list):
  nine kinds with presets; each holds its theme, layout, parts shown, sounds, quiet hours, status, performance
  profile, shortcuts, widgets, pinned places and manual workflows. Turning one on sets the app's own settings through
  their owners and keeps what was there; leaving gives it back. A device can change layout, performance and volume
  for itself. Keeping spaces the same on every device is opt-in: `users."savedSpaces"` (migration 128,
  `routes/accountSpaces.ts`, `/api/account/spaces`, socket `account:spaces`), merged per space by time with
  removals kept. Open: drag-and-drop, resizing and snapping of a layout exist only in the desktop prototype.
- Size: most of what a module adds is its texts in ten languages. The Turkish table no longer ships a text that
  every call already writes out as its fallback (`givenByCalls` in `scripts/i18n-short-keys.js`, used only for
  `tr.ts` by `scripts/i18n-compact.js`): `t()` gives that same text, so nothing a Turkish reader sees changes; the
  other nine tables stay whole. 53 KB less; the build is about 3,560 KB of the owner's 3,800 KB.
- **Digital wellbeing** (D10-23, `client/js/core/wellbeing/`, Settings > Notifications > Digital wellbeing), all on
  the device: priority contacts (friends whose direct messages, mentions and direct calls come through do not disturb
  and quiet hours, in the app and in pushes: the service worker keeps the list, mention pushes now carry
  `fromUserIds`); a summary once a quiet time ends (counts and names, never message text); usage minutes per day
  (off by default, deleted when turned off); break reminders (off by default, wait during a call).
- Spaces and wellbeing load after the first paint; `space-view.ts` puts back what a space hides before it. The first
  download is about 1,128 KB of 1,200 KB, so new boot-time code should stay lazy.
- The workflow runtime's system messages used a colour that `release-integrity` forbids; they now use Bridge's own.
- The Android emulator job failed once on 6f15948 (FontsProvider still connected) and passed on rerun unchanged.

## Batch of 2026-12-28 (cloud): the bundle budget kept at 3,500 KB (owner)

- The owner kept the 3,500 KB total budget (2026-12-28). The build was 93.5 KB over after the texts of the
  approved features in ten languages. Two changes with no feature removed: written-out scaled font sizes use the
  `--text-*` tokens (15 KB), and `scripts/css-dedupe.js` keeps one copy of a component rule that esbuild wrote into
  both `app-*.css` and a chunk's CSS (130 KB of 456 KB). Every page links every component CSS file and the last
  copy stays, so the cascade is unchanged. Total now about 3,463 KB.
- Later the same day the owner raised the total budget to 3,800 KB (his choice over requiring 2023 browsers), so
  that the screens of the D10 modules fit with their texts in ten languages. Browser targets are unchanged.
- `requireVoiceTarget` (renamed) lets `scripts/tenant-isolation-inventory.mjs` see the voice moderation checks.
- The two iOS simulator jobs failed once on 18c6e7c (database timeouts on the macOS runner, a WebDriver reset) and
  passed on rerun with no change.
- At 09:23Z the owner raised the total budget again, to 4,500 KB, after Labs left 15 KB and the measurement showed the
  language tables already compacted and no package bundled twice. First-download (1,200 KB) and CSS (250 KB) budgets stay.

## Batch of 2026-12-27, late night (cloud): the owner's age policy, parental controls and regions

- **Age policy** (owner, 2026-12-27; `server/lib/ageAssurance.ts`, migration 123): 13 and over, raised by
  `BRIDGE_MIN_AGE` where a jurisdiction asks more. Sign-up asks a date of birth and keeps only the day of becoming
  an adult. Teens: friends-only direct messages, no friend suggestions, no adult (nsfw) channels, no first contact
  from adults or accounts of unknown age (refusals look like a block). Older accounts declare once
  (`/api/account/age`, `client/js/core/AgePrompt.svelte`). `self_declared` is never verified age.
- **Parental controls** (`server/lib/guardians.ts`, `routes/guardian.ts`, migration 124): a teen asks an adult
  (two at most); the guardian's two locks hold on the server until 18; the guardian sees those two settings only.
  A real PostgreSQL run found that simultaneous asks passed the limit: the teen's row is now locked before counting.
- **Regions** (`docs/MULTI-REGION.md`): `DATABASE_URLS`, `db/postgres/primaryFinder.ts` (highest timeline wins,
  old primaries fenced), `GET /api/health/regions`, `db/region-failover.ts`, `scripts/regionlab` (29 checks,
  CI `region-evidence.yml`). A physical second region is an external blocker (D10-39-02/17/18 `physical`).
- Local PostgreSQL 16 here: migration chain, rollback gate and SQL check pass; the pg suite passes file by file but
  not in one run with Redis on this machine (13 files fail only after others; CI is the judge).
- Tested here: server suite 15648, all pass but `game-engine` (needs the wasm build CI makes).

## Batch of 2026-12-27, night (cloud, the Duet that took over): two red phone jobs, and Bridge's sounds (directive 42)

- **Red at `98df8003`, repaired in `3cd206d`**: Android lint (Typos) refused "signed in in a moment" in `pair_allowed`
  (catalogue, web `en.ts` and the generated phone texts now say "signed in shortly"); the iOS job asked for ten Swift
  tests and there were nine, the tenth is a real one about the refusals of letting a device in.
- **Sounds, web** (`client/js/core/cues/`): `cue-tones.ts` (the notes; made from tones when played, no recording, so
  nothing to license), `cue-policy.ts` (what sounds, kept in `bridge_cues_v1` on the device), `cue-player.ts`
  (Web Audio after the first touch; a line on the screen and an `aria-live` line for screen readers, each on while
  the sound is off; vibration), `cue-wiring.ts` (which events). Settings › Notifications › Sounds. Rings come from the
  call panels (`bridge:cue-ring`, `bridge:cue-ring-stop`), so a call refused as busy never rings; others joining the
  voice channel come from `webrtc-sfu.ts` as `bridge:voice-peer`. Do not disturb and quiet hours of the device
  silence them; the conversation on screen makes none.
- **Sounds, desktop** (`app/src/cues.rs`): the same notes (a test reads `cue-tones.ts`), the same rules, played as
  `bridge-cue:<kind>` through the soundboard's player, said through a live status node (`a11y::CUE_STATUS`); kept
  in `cues.json`; on and off, and heard once, in the notification settings. The window loop asks `take_cues` every
  250 ms. No volume control on the desktop yet (60 %).
- **Phones**: the core says when a sound is due (`Changed::Cue`, `bridge-mobile/src/cues.rs`) and makes it
  (`cue_sound`); the phones play it on the notification stream. Sounds are on by default: the owner's decision of
  2026-12-27 (D10-42-17).
- Tested here: web 7213 of 7215 (the two others need `node:sqlite` of Node 24 and `npm ci` in `electron/`, as before),
  type checks, svelte-check, ESLint, i18n gates; desktop library 521 tests and Clippy.

## Batch of 2026-12-27, evening (cloud): the native phones on the shared core (directive 45, ADR-0018)

Built on the Mac session's `rust/bridge-mobile`; nothing of the Capacitor clients is touched or removed.

- **`rust/bridge-mobile`**: `uniffi.toml` (Kotlin `com.bridge.core`, Swift module `BridgeCore`, C module
  `BridgeCoreFFI`); `tests/live_server.rs` against a real server (`BRIDGE_DEV_URL`; sign-in kept and rotated, stolen
  cookie refused, offline message sent once, second step with an app's code); `examples/dev_account.rs` makes a fresh
  account with a server and a channel for the phones' own live tests.
- **Texts and colours generated**: `native-mobile/strings.map` names the catalogue entries a phone uses;
  `tools/strings.mjs` writes Android `values-*/strings.xml` and iOS `*.lproj/Localizable.strings` for the ten languages
  from `i18n/catalog.rs` (new `Phone*` entries there); `tools/colours.mjs` writes `Palette.kt` and `Palette.swift` from
  `theme.rs` (light, dark, midnight, aurora, amoled). Both have `--check`; never edit their output.
- **Android** (`native-mobile/android`, Kotlin 2.1, Compose, AGP 8.7, minSdk 26, `com.bridge.app.next`): `:core` is the
  generated Kotlin bindings plus `Session` (one state for every screen) with JVM tests, the live one against the server;
  `:app` has sign-in, second step, servers, channels, direct messages, a conversation (older pages, write, reply, edit,
  delete, react, copy, sending again or discarding what failed), appearance and sign-out. The sign-in is kept in an
  AES-256-GCM key of the Android Keystore; no backup, no cleartext except to the emulator's host in debug.
  `scripts/android-core.sh` builds the core for four ABIs with cargo-ndk into `jniLibs` (ignored by git).
- **iOS** (`native-mobile/ios`, Swift 6, SwiftUI, iOS 17, XcodeGen `project.yml`): the same screens and `Session`; the
  sign-in in the Keychain with `AfterFirstUnlockThisDeviceOnly`, not synchronised. `scripts/ios-core.sh` builds
  `Core/BridgeCoreFFI.xcframework` and `Core/BridgeCore.swift` (ignored by git); XCTest with the live test.
- **CI**: `.github/workflows/native-mobile.yml`, every job against a real server with a fresh account; a skipped live
  test fails the job.
- **Not done yet** (docs/mobile/NATIVE-PARITY.md): push, links, camera, attachments upload, voice and video, passkeys,
  QR pairing, sign-up, forgotten password, threads and the rest of A7-A16. Nothing is `run` or `accepted`: an emulator
  journey and a real phone are still to come. Google's Maven is closed to the cloud computer, so the Android app is
  compiled only by CI.

## Handover of 2026-12-27 (Apple M2): this session stops, Duet goes on

The owner gave everything that is left to Duet (directive 45). The session on the Mac has pushed all it had, holds no claim
and starts nothing more. Nothing was merged into `main`.

### What came with this push

| Commit | What | State |
|---|---|---|
| `9fac5444` | One look on every device, when a person asks for it (migration 122); register rows D10-29 to D10-37 assessed | tested |
| `9fca782c` | Federation lab: a new key of an installation asks for a fresh proof (F-PEER-06, F-PEER-08) | repairs what is red at `d47f8c3e`; to be seen in CI |
| `83da01b9` | Language and Theme on the sign-in screen are shown at once (now directive 49) | tested, Chromium and WebKit |
| `29081aef` | Enter sends again on Android keyboards; nothing lies under the status bar | repairs M01, N01, F01, N03 of the Android journeys; passed on a local API 34 emulator except N03, which was not seen |
| `ee77e7d9`, `c901c93e` | Live captions on the web, measured and repaired (directive 48): [LIVE-CAPTIONS-VALIDATION.md](p7-p10-offline/LIVE-CAPTIONS-VALIDATION.md) | tested |
| `84c5690c` | ADR-0018, [NATIVE-PARITY.md](mobile/NATIVE-PARITY.md), directives 46 to 48 | documents |
| `aba3cf23` | `rust/bridge-net` for phones, one order of messages for native clients; **checkpoint** of `rust/bridge-mobile` | see below |
| `ad99a282` | Merge with the three commits of the cloud session. Two directives had the number 45: the published one keeps it, the other is 49 | register checked |

Checked on the Mac on this code: web 7212 of 7213 tests, the one failure (raw colours) repaired and its file run again; statements
95.7 %, branches 90.17 %; bundle 92, 98 and 87 % of its budgets; the whole voice and media suite in the browser 37 of 37; `bridge-net`
48 + 10 + 20 tests; `bridge-mobile` 10; desktop client 511 + 81; Clippy without a warning for the three. After the merge
only the register was checked again, because the merge brought documents and one limit of the test server.

### CI

- `d47f8c3e`, the last head that was finished: Quality Gate, Rust/GPUI, iOS, desktop on three systems, abuse lab, self-hosting and
  step-up **green**. **Red**: Mobile Android (M01, N01, F01, N03) and Federation + AI (F-PEER-06, 152 of 153 passed). Repairs are in this push, not yet proven.
- `2a02570d`, the head of the cloud session, was still running; this push replaces its runs. **The head of this push has no result yet.** Read it first.
- To look at in it: Firefox (`cross-browser-*`; Firefox does not start on this Mac), `live-captions.spec.ts` for the first time on Linux,
  Android journeys P03, P04, V02, P07 (they failed on the Mac: FD01 for the Google fonts, the others probably for the address of the media server).
- "Dependabot Auto Merge" ends with `startup_failure` at every push; not looked into.

### Native phones (directive 46, [ADR-0018](ADR-0018-native-mobile-clients.md)): decided, hardly begun

Kotlin with Compose and Swift with SwiftUI on `rust/bridge-mobile`, bindings made by UniFFI 0.33. The Capacitor apps stay until every row
of NATIVE-PARITY.md is met and real devices have been accepted. Identifier until then: `com.bridge.app.next`.

- **There**: `bridge-net` goes on with a kept refresh cookie and hands each new one to its keeper (`kept.rs`); `timeline.rs`, also used by the desktop.
  In `bridge-mobile`: address, names of errors, a conversation (`talk.rs`), and `bridge.rs` (sign in, second step, resume, sign out, live
  connection with renewal, servers, channels, direct messages, sending, waiting without a connection, editing, reactions).
- **Not there**: `bridge.rs` compiles but **has never talked to a server** and has no test of its own; no test that a lost answer is not written twice; no bindings
  were generated; no build for Android or iOS; no app, no CI job; no row of the parity table is met. Encrypted conversations answer `Sealed`, never plain text.
- **Next**: a live test (sign in, second step, resume, offline and back), then `rustup target add` for four Android and two iOS targets, `cargo-ndk`,
  `native-mobile/android` and `native-mobile/ios`, texts from `i18n/catalog.rs` and colours from `theme.rs` generated.
- Android builds need JDK 21. For notices use the existing `POST /api/push/register`; the server knows a phone by `BridgeMobile` in the user agent.

### Games and physics (directive 47): nothing of it is done

- **As it is**: `rust/bridge-game-core` has the rules and movement of all ten games and the world, without dependencies; `bridge-game-wasm` is a thin door to it.
  The **server decides with the TypeScript rules** (`client/staging/bridge-core/activities`, copied by `tools/sync-server.mjs`); the Rust ones are kept equal by golden vectors
  (`gen-rust-vectors.mjs`, `tests/parity.rs`). Clients only draw and foresee.
- **There is no Rapier anywhere.** Physics is written by hand in each game. Whether Rapier helps is open: it has to give the same result on
  every processor (`enhanced-determinism`), in WebAssembly and on the server, and the vectors have to stay equal or be changed on purpose.
- **To decide with an ADR (0019)**: the server running the Rust core as WebAssembly, so that there is one set of rules. Only after parity tests, and with TypeScript left in place until then.
- Drawing with `wgpu` and by processor stays as it is (`bridge-gpu3d`, `examples/measure.rs`).

### Media: open

- **MEDIA-11 stays open**, only the owner closes it. 20 of 20 cycles passed twice with thresholds unchanged. From 300 kbit/s up no cost for the sound was found;
  **at 150 kbit/s one remains** ([MEDIA_RELIABILITY.md](MEDIA_RELIABILITY.md)). Real networks are not measured. mediasoup stays at 3.34.0.
- **Live captions**: Turkish 66 % wrong words (21 % of the characters), English 22 %, Japanese and Chinese not useful. That is the small model; the next larger one is a
  decision of the owner. Accents, battery, slow phones, and the real model in Firefox and Safari are not measured. The desktop client has no captions.
  **Every server has to run `node scripts/fetch-transcription-assets.mjs`** after this push, or captions and transcripts are not offered.

### Known defects and gaps

- "Several people pair at the same time" hung once in Firefox; not explained.
- The desktop window waits while macOS asks for a key of the key store.
- The desktop client lacks administration of the platform, forwarding and moderation of voice; several accounts with passkeys, and SSO with a real company, are open.
- Nothing speaks text aloud (D10-34-11); no choice for dyslexia, colour vision or one hand (14 to 16); only the server archive and the web build are reproducible, not the installers (D10-30-35).
- World and games: rooms that people furnish, a match that outlives its node, environments made by communities, 16 real people at once.
- Never tried by hand: a real gamepad, Touch ID, Windows Hello and security keys, screen readers with people, Windows and Linux, telephones, graphics cards other than the M2.

### What is left

The register counts it: `node scripts/requirements-register.js`. Every row has now been compared with the code: 0 unchecked,
145 not there, 871 partial, 314 implemented, 1056 tested, 421 live, 80 needing physical devices, 41 blocked, 10 waiting for
the owner, 727 rules, 25 context. Most rows still "not there" are D10 ecosystem modules (spaces, automation editor, creator
studio, knowledge graphs, feature channels and the like); D32, D33, D37 and D40 froze the feature scope, so they wait for the
owner to lift the freeze rather than being built unasked. Most partial rows need real hardware or are umbrellas whose parts
are other rows.

Built in the last package (local commits, then one push): moderators mute someone for everyone or remove them from a call
(server, SFU and desktop); the desktop control center names each picture stream's codec and whether a chip writes it; desktop
messages show bold, slanted, underlined, struck and code marks as the web does; a full disk is answered 507 before an upload
is written (`DISK_MIN_FREE_MB`); the web client warns before an odd link opens.

- **D10-43 (feedback and measurements):** one redactor (`server/lib/redact.ts`) now covers client error reports and
  in-app feedback (`/api/feedback`, migration 125, `feedback.read` for support, card in Settings → Privacy with the
  diagnostics shown before sending). Benchmark results record their hardware and workload and are compared only on
  equal terms (`scripts/bench/`). Usability sessions with people and competitor measurements wait on the owner
  (`docs/USABILITY-RESEARCH.md`).
- **D10-44 (release and support):** release stages with entry and exit criteria (`docs/RELEASE-STAGES.md`,
  `scripts/release/stage-gate.mjs`); every stage after internal testing waits on the owner. Support answers on
  feedback (migration 126), a Help page in Settings, `/.well-known/security.txt`, `scripts/selfhost/bridgectl.sh`
  for upgrade, repair and uninstall, and `docs/AUDIT-PREPARATION.md`. Signed installers wait on the owner's
  certificates.
- **D10-45 (cross-platform acceptance):** `docs/acceptance/platform-matrix.json` says, for 22 capabilities on 11
  platforms, what was shown and by which CI job; `scripts/acceptance/platform-matrix.mjs` fails a cell that rests
  only on a build and keeps `PLATFORM-MATRIX.md` current. 84 cells need real devices or people, 46 could be
  automated next (listed in the table).
Waiting for the owner: closing MEDIA-11, switching on the world and Controller Pass, the larger caption model, payments, `'wasm-unsafe-eval'`, encrypted private channels, read
receipts (M9), a second host (N7), YouTube frames.

## Batch of 2026-12-27, seventh (Apple M2): results, matchmaking, invitations and tournaments of the ten games (directive 40 part 3)

All of it needs `SOCIAL_WORLD_ENABLED=true`, which stays off until the owner accepts the world.

- `209c7b08`, `34f23944`: the server keeps how each round ended (migration 120); rankings of a community, one's own record and achievements, in the world panel and the Games panel.
- `f73e9f04`: looking for others who want the same game. The two are named to each other and go to a voice channel only when they accept.
- `78fec2db`: tournaments (migration 121, `serverTournaments.ts`, `bracket.ts`) and inviting one member. A pairing is decided only by a round the server ran, in which exactly those two played and one won; nobody can write a result.
- Found on the way: the task that looks for players was not waited for at the end of a session, so the connection was now and then not closed cleanly (two live tests failed in about one of three runs; eight runs in a row pass since).
- A map of the world: a click, or a button for each district and game, and the avatar walks there around the props (`world::route`). The live tests of the games walk this way.
- Gamepads (`world/pad.rs`, `gilrs`): read only while the world is open, used only while the window is in front, never kept or sent. Building on Linux needs `libudev-dev`. Nobody has tried it with a real gamepad.
- Watching a match (`world:game-watch`): from the portal, without a seat; the players see how many look on. The picture goes with one player after the other. A game that is `secret` (hide-and-seek) cannot be watched.
- `aa600e1d`, **defect in the browser**: the Enter that chooses a word in Japanese, Korean or Chinese sent the half message. `composition-guard.ts` stops every key that belongs to the choice, for the whole page.
- Keys and gamepad buttons are chosen in the world panel (`world/controls.rs`, kept in `controls.json`). A key that is taken trades places; arrows, digits, stick and cross always work, so nobody locks themselves out.
- Detail of the 3D picture is a choice of the appearance (`worldDetail`), shown only where the server has the world. With reduced motion nobody hops or sways.
- `cargo run --release -p bridge-gpu3d --example measure` compares card and processor. Apple M2: 0.6 ms against 8.1 ms for the world with 16 people at 720x405.
- The rollback gate of `aa600e1d` was red: 121 points to the table of 120, so 120 cannot be undone alone. Declared in `rollback-classification.json`; the ordered chain is lossless. **Run `verify-migration-rollback.js --ordered` for every new migration.**
- Voice by distance in the world (`WorldUi::voices`, `VoiceControls::set_places`): the ring to the speaker holds both ears now; the numbers are those of `proximity-audio.ts`. A choice, off at first, kept in `sound.json`.
- Parts of the desktop can be switched off (`parts.rs`, page Modules of the control center, `parts.json`): gate a new entry with `panel_on`/`part_on`. After a change of the game rules run `tools/sync-server.mjs`; it also compiles the modules the web pages load.
- One look on every device (`social/shared_look.rs`, `server/routes/accountLook.ts`, migration 122): off until asked for; of two devices at once the first in the account counts, the other's look stays as a profile. Picture and speed settings never leave a computer.
- Open in the world and the games: rooms people furnish, a match that outlives its node. The register has them.

## Batch of 2026-12-27, sixth (Apple M2): the Appearance settings (directives 43, 44)

- **Defect**: Classic, Focus and Compact did nothing. Nobody applied the layout and nobody kept it. `core/layout-prefs.ts` does both, the
  first script of `index.html` sets it before anything is drawn, `css/modules/layout-modes.css` says what it means (from 769 px on).
- The pictures on the cards are the interface in small, in the real colours of their theme (`data-theme` on the picture).
- **Three looks**: chosen = accent border, ring and mark; mouse = ground only; keyboard = 3 px in the colour of the text with a gap. Before, the
  ring of the keyboard had the accent of the choice, and the mouse changed the border as well.
- Settings window: a title and a close button that stay, another page starts at its top, no strip of tabs that is scrolled sideways.
- `cross-browser-appearance.spec.ts`: works and outlives a new start; the three looks; sizes, themes and languages. Firefox runs in CI only.
- **Left over from directive 41, found by the gates now**: the pages and tasks were missing in the OpenAPI document and in the inventory
  of the checks of membership; both are filled. Run `test:release-integrity` after every new route.

## Batch of 2026-12-27, fifth (Apple M2): last checks of pages and tasks (directive 42)

- Below a page stands what is to be done with it (Save, Cancel, Edit, Delete), however long it is: `.pg-foot` in the browser,
  `footed()` in `social/page_view.rs` on the desktop.
- Desktop: `a11y::scroller(id)` names a part that scrolls, `a11y::reveal` brings into it what has just got the keyboard. Every panel
  made with `panel()` or `page()` has it.
- `app/tests/pages_ui.rs` is a program of its own because the language belongs to the whole process.
- Browser: a half typed task and a title that is being changed outlive the settings. `Ctrl+,` opens the settings (the palette had
  promised it); the palette no longer promises `Ctrl+Shift+T`, which browsers keep for themselves.

## Batch of 2026-12-27, fourth (Apple M2): notes, a wiki and tasks of a channel, in every client (directive 41)

- **What it is**: migration 119 (`channel_pages`, `channel_page_versions`, `channel_tasks`), `server/routes/channelPages.ts`, `ChannelPagesPanel.svelte` (web and phone),
  `social/pages.rs` and `social/page_view.rs` (desktop). How two people write at once, and why there is no CRDT: [ADR-0017](ADR-0017-shared-pages-and-merging.md).
- **A page that is being written stays on the device**, encrypted (`page-draft` in the local-first store of both clients), outlives a reload and a lost connection, and is
  sent by itself when the connection is back. It goes with the channel, with saving and with throwing it away. Tasks do not wait: they say that they were not sent.
- **Defects the tests found**: `apiFetch` answers 503 itself without a connection, so a page was "refused" instead of kept; an open panel heard nothing of a permission that was
  taken away; a first save whose answer was lost was "title taken" the second time; what was typed during a save was thrown away; the desktop could not change the title or the day of a
  task; the tabs above a panel were cut off; a field was as narrow as its label; a long page did not go with the caret.
- **Tests**: `channel-pages.pgtest.ts` (13), `channel-pages-panel.test.ts` (19), `cross-browser-pages.spec.ts` (Chromium, WebKit, and Firefox in CI), two live tests of two desktop
  clients (`a_page_and_a_task_are_shared`, `a_page_waits_for_the_connection_and_is_gone_with_the_channel`).
- **A desktop build that is not signed the same way** makes macOS ask before it reads the key of an account that an earlier build made, and the window waits for the answer. For pictures of a new build take a new account.
- **Bundle**: the keys of the texts are written short in what is delivered (`scripts/i18n-short-keys.js`); the sources keep their names.
- Register: D10-14 to D10-24 and D41 assessed. Next: D10-25.

## Batch of 2026-12-27, third (Apple M2): the browser failures of CI on `290e7bde`, and the register up to D10-07

- **In the product**: the button that closes the search left the window at 320 px, the refresh button of the health tab was
  squeezed, and a plain `.btn` had the grey of the browser under white text (contrast 1.81) and was cut off.
- **In the tests**: `profile.spec.ts:80` still expected a long name to be cut, though the server has refused it on purpose since `5ad2ec98`;
  Playwright's Firefox never finishes `page.reload()` while a socket is open (`reloadPage` in `e2e/helpers/bridge.ts`), its `setOffline` does
  not reach the service worker, and a sound of 1.5 s was over before it could be muted.
- **Not explained**: "several people pair at the same time" hung once in Firefox. Its waits now end after 15 s and name the place.
- New: `administration-roles.spec.ts`, roles of the platform through the browser, the server and the database.
- Firefox does not start on this Mac: what concerns it is proven only by CI.
- **Commands of bots**: everybody who might use bots could call every command, also `/ban`, and the bot is not told who may. A command can now name the permission it asks for
  (`permission: 'BAN_MEMBERS'`, also in the bot SDK); the server neither delivers nor lists it to anybody else. A command without one works as before,
  so bots that are out there have to add it. `e2e/tests/bot-command-permission.spec.ts`.
- **Bots from before that** (migration 118, `bot_command_rules`): they go on working. Registering a command such as `ban` without a permission answers with `warnings`, which the SDK prints.
  Whoever manages a community asks for a permission of its own, per command, under Settings > Automation (web) or in the panel of bots (desktop); such a command is marked there until
  somebody does. Both count, the bot's and the community's, and it is asked where a command is delivered, listed, pressed and answered. A rule can only be taken away by somebody who has its permission. It is in the audit log.
- **The desktop client could fall silent**: `rust_socketio` 0.6.0 ended its reading task with a panic when a question drew the number of an older one nobody had answered. The crate is kept in
  `rust/vendor/` with that repaired (`rust/vendor/PATCHES.md`); `a_question_nobody_answered_does_not_end_the_connection` failed before.
- `npm ci` in a workspace folder such as `bot-sdk/` empties the `node_modules` of the top: run it at the top only.
- Register: D9 and D10-02 to D10-13 assessed. Next: D10-14.

## Batch of 2026-12-27, second (Apple M2): why CI was red, telephones with a notch, questions before removing (directive 38)

- **CI failed for causes of its own**: focusing the name field asked the server for passkeys each time, also where none was ever used; 20 in five minutes, then the address is shut out. It is asked only on a device that
  used a passkey (`webauthn-svelte.ts`), and not again before `Retry-After`. The test server allows more session renewals (`RL_REFRESH_MAX` in `scripts/e2e-server.js`): all tests come from one address. **The limits of production are as they were.**
- **The bundle was 67 KB over its budget.** Not raised: class names of components are short now (`scripts/svelte-scope.js`, two that meet stop the build) and texts that are the same in several places are kept once.
- **Notch and rounded corners**: `--safe-*` in `tokens.css`, used by every window that fills the screen. A browser at 400 % and the insets of a telephone are part of `cross-browser-surfaces.spec.ts`.
- **Asked before it is gone**: removing a friend (web) and deleting a scheduled message (web and desktop). The button that blocks somebody said "Deny" in English and "Verweigern" in German.
- **Who may change a community** is asked of the server itself: `community-authorization.pgtest.ts` takes every changing route from the real list of routes and calls it as an outsider and as a plain member; nothing may change.
  A new route is in it by itself, and needs a body in `BODIES` if it looks at the body first.
- **Ten texts were Turkish (or English) in every language** ("Raporla", "Elini indir", "CSV indir", "Voice Check" …): they stood next to a translated half of a condition, and the check knew Turkish words from a list only.
  It now finds every capitalised word that a condition chooses (`check-i18n-hardcoded.js`).
- **Every button of the server settings is pressed** by `server-administration-buttons.spec.ts` and has to do something. Found: buttons that could not be pressed and did not look like it, a guide in a repository that is not ours.
- **Checked**: Chromium, the whole suite with the settings of CI, 596 of 607; seven of the others need a second loopback address, which macOS does not have (CI has), four were repaired and pass. WebKit: pairing, narrow, passwords, soundboard.
- **Put right**: the register said since `7fa9d0ca` that the surface sweep ran in WebKit in tr, de and ja (D38-02-06). The only run on record had failed in all three. It has been run since: tr and de passed,
  ja stopped once because a reload took longer than 15 s on this computer and passed when run alone.
- **CI on `05c738c3`**: Rust/GPUI passed; the quality gate stopped at "Validate production SQL": the retention query was put together from pieces, which that check cannot read (since `7fa9d0ca`).
  It is one whole query now, and three queries that were skipped by the check are covered by it.
- **Native, answers**: "Reply" opened a thread and nothing could be answered with a quote. It does now, as on the web; the thread has its own entry in the menu. An answer that waits without a
  connection, or is tried again, still answers (`replyToId` in the outbox, which the format had already). The words of a message that is deleted stayed in the quotes of it until the next start: gone at once now,
  and an edit is followed. A file sent while answering does not carry the answer, as on the web. Live, two native clients: 5 of 5 (the scratch home must not hold `uzun.txt` from an earlier run).
- **Native, call of two**: what is hidden is not decoded any more; when it is shown again a whole picture is asked for.
- **Not checked**: Firefox here (CI), real telephones, native on Windows and Linux.
- **Pictures of others in the desktop client**: one that is hidden is no longer turned into colours (16 ms and 33 MB for each picture in 4K, measured on an M2; in a call of two the other side goes on sending), and a
  large screen in a small place is kept 400 points high (4K: 8 ms, 1 MB).
- **Passkeys**: what was decided about the second factor, old passkeys, how long events are kept and why no place is kept is in [`ADR-0005`](ADR-0005-webauthn-passkey.md).

## Batch of 2026-12-27 (Apple M2): the application-wide audit and the soundboard (directives 38, 39)

- **The soundboard stands on the message composer**, never over it or the navigation. Since long ago it was put into `.chat-area`, which no page of Bridge has (only the tests had made one up), and two older style sheets
  laid it on the lower edge by id. Now it is in `.main-content`, `--soundboard-composer` says how high the composer is, and a test refuses a second owner of its place.
- **It ends with what it belongs to**: leaving the call stops every sound and asks again what may be played; another server or signing out closes it. A star is changed one at a time, the keyboard stays on it.
  Collections that do not fit are announced by an arrow and a fading edge. In the desktop client: often used, server and Bridge collections, a search, locked sounds, one own sound at a time.
- **Privacy, portability, analytics, health, diagnostics**: readable sections, what an export holds and leaves out, days in the time zone of the person who looks (`server/lib/statsReport.ts`), "nothing happened" apart from
  "could not be read", no busiest day without activity, a measurement that failed is not a good one.
- **Dates, percentages and numbers** follow the language of Bridge, not of the system (`localeTag()`, `percent()`; native `i18n::number`, `i18n::percent`, `ui::date_of`).
- **Brand colour as text or behind white words** is `--brand-ink`; `--brand` alone is for lines and marks.
- **Checked**: `cross-browser-surfaces.spec.ts` opens every panel in ten languages, five themes and from 320×568 to 7680×4320, and asks for cut words, unreachable buttons, entities, foreign words and axe;
  `cross-browser-soundboard.spec.ts` works the soundboard against the server. Lists of sounds share the limit of searches (20 a minute): a test that opens many needs a person of its own.
- **Not checked**: Firefox here (CI), real telephones, screen readers with people, native on Windows and Linux. Pictures of 8K were not looked at, only measured.

## Batch of 2026-12-26, sixth (Apple M2): the marketplace finished in both clients (directives 36 part 1, 37 parts 1 and 2)

- **Opening a package** checks its signature at once; publisher, integrity, compatibility and permissions are four lines of their own; what is changed, stopped, unfit or could not be checked cannot be installed
  (browser and desktop). Previews come out of the signed file ([`MARKETPLACE.md`](MARKETPLACE.md)).
- **Secondary words** have 4.5:1 on all six surfaces of all five themes (they fell to 4.15), kept by `theme-contrast-aa.test.ts`. The band of an error was the full red with red words in it in nine panels: now a veil.
- **Changing something after many reloads** failed with "CSRF token missing": each reload asked for the token twice, and the server gives 20 in five minutes. It is asked for once now, and a refusal is said as what it is. The limit is as it was.
- **"Nothing installed"** was shown when the list could not be read. Now it says so.
- **Checked**: `cross-browser-packages.spec.ts`, 8 of 8 in Chromium and in WebKit: ten languages, five themes, nine sizes from 320×568 to 7680×4320, keys alone, no connection, a report that arrives, a changed file, a revocation. The desktop client by hand against a server, on macOS.
- **Not checked**: Firefox (CI), the desktop client on Windows and Linux, screen readers with people. Pictures of 8K were not looked at, only measured.
- **Next**: the other screens (directive 36 part 2), then what is left of P7 to P10.

## Batch of 2026-12-26, fifth (Apple M2): several accounts, no password, the settings of the security (directives 28 part 1, 35)

- **Several accounts in one browser** (`server/routes/accounts.ts`, `client/js/core/accounts.ts`): one is in use, the others wait with a renewal cookie of their own that no script can read.
  Changing starts the page over, so no store, socket or cache of one is there for the other. **A waiting account gets no push.** What is kept in plain text has the id of its owner in
  the key: use `ownKey()` (`account-storage.ts`) for anything new. History, drafts and queues are encrypted with the key of the account.
- **Without a password** (`POST /api/password/remove`, `/set`): both need a fresh proof. Decided in one transaction under a lock on the account (`AuthRepository.weigh`): a passkey that can open the
  account, and either a verified address or passkeys in **two different places**. Two on one device or in one password manager are one place (`passkeyKinds.ts` `waysIn`); passkeys from before
  they were kept as discoverable do not count. Deleting a passkey is refused when nothing would be left or the account would be less safe than before.
- **Sessions**: another password, none any more, one again, or a passkey deleted ends every other session at once; this one gets a new token. Two changes at the same time: one gets 409 `CHANGED_MEANWHILE`.
- **Strength of a password**: colour, four parts and words are one assessment at the same moment. The colour used to fade in after the width (a transition on everything). A password the server refused as
  leaked is weak from then on. A change of language no longer replaces the words.
- **What was said** goes when something else about the account changed (`settings/tabs/change.ts`), also when it changed on another device or by the link of a mail.
- **Mended on the way**: a draft written before the message before it was acknowledged was thrown away; recent searches were shared by all accounts of a browser; signing out of one account deleted the unsent voice
  messages and transcripts of the others; the service worker kept addresses with a query, such as the link of a reset mail; rows of sessions changed their height while the page opened, so that in Safari a
  press on the button below went beside it.
- **Native client**: shows an account without a password and the new words; removing and setting are done on the web, because it has no way to ask for a passkey yet.
- **Checked**, on the code as it is after both sessions' work came together: Jest 15494 with coverage (branches 90.40 %), PostgreSQL and Redis 642 passed, 14 skipped, migrations back and forth; web 7016 (branches 90.04 %);
  all type gates, lint, languages 3142 each, OpenAPI 431 paths, download budget; `accounts,pairing` with three servers 25 of 25; browser journeys of signing in 19 in Chromium and 18 in WebKit; native tests and Clippy.
- **Not checked**: Firefox (CI), real fingerprint readers and security keys (Chromium's virtual ones only), phones in the hand, screen readers with people.
## Batch of 2026-12-26, fourth (cloud, Linux): coverage of the web client

- **Why**: the Quality Gate run of `45ccedeb` stopped at the web client: branches 88.72 % with a floor of 90 (the server passed). The floor stays where it is.
- **What**: behaviour tests, no code changed: the panel of a publisher and the marketplace window (templates, filters, pages, what is mine, every refusal), the
  staff view of the marketplace, platform roles and reaction roles in the admin panel, the bot check of signing in (`auth-captcha.ts`), the offline navigation cache,
  Web Push settings, notification preferences with watch words, appeals, 2FA for accounts without a password, IndexedDB failures, deep links of the native and the
  desktop app, native push, and the settings window that cannot be fetched. Nothing of D28-01 (claimed by `mac`) was touched.
- **Checked**: `npm run test:svelte:coverage` as CI runs it (type gates included): 412 files, 6985 tests, all passed; branches 90.10 % in both sets (all source and production-reachable).
- **Not done here**: the server tests of the cloud session for the same gap were dropped, because `29f4302f` closed it already.

## Batch of 2026-12-26, third (Apple M2 and cloud): signing in with another device (directives 28 part 1, 32, 33, 34)

- **Two implementations became one.** Two sessions had built the same thing. Kept: `/api/pair`, because allowing asks for the password again, the answer is bound to the request
  that was looked at, another network is warned about, the native client has it, and it was tried with three server processes. Taken over from `/api/device-link`: the code belongs to the first
  session that opens it, the new device sees that it was read, reading with the camera in the web client, the whole link can be pasted, one minute (not two) to fetch
  the session, a session without a name cannot allow anything, the descriptions in OpenAPI. Not taken over: its ten-character codes (eight letters under these limits are enough,
  RFC 8628), its address `/link-device` (`/#pair=CODE` does the same). `/api/device-link` is gone and must not come back; it is in the history at `21e5c71b`.

- **How it works** (`server/lib/devicePairing.ts`, `routes/pairing.ts`): the new device shows a code as squares and letters, for 120 seconds. A device that is
  signed in looks it up, sees which program on which system asks and whether it is in another network, and allows or refuses it; allowing needs the password again
  (`device.pair`). The new device then fetches a **session of its own**: no token goes from one device to the other. Used once; bound to the request that
  was looked at; a new code ends the one before; Redis gone means refused. No address is kept or shown.
- **Known limit**: if the one answer that carries the session is lost, the new device says "expired" and the unused session stays in the list, where it can be ended.
- **Languages mixed up** (`client/js/core/i18n/index.ts`): two languages chosen quickly, or one chosen while the first still loaded, put the table that came last under the
  other language. The last choice now counts, and language and texts change together. The native client kept errors as words; they are now messages
  (`i18n::Said`) and follow the language.
- **Themes** (`theme-store.ts`): buttons and cards faded for 200 ms from the theme before, in WebKit starting late; pictures showed AMOLED as light. All at once now.
- **Sizes**: 320 px to 8K, lying and standing. `--large-window` lets the lone cards grow on very large windows. The question before a device is let in: warning in a
  box of its own, both answers of one size, refusing has the focus. In Safari the Tab key left such windows; `focusTrap.ts` brings it back.
- **Checked**: `cross-browser-pairing.spec.ts` in Chromium and WebKit: ten languages, six themes and 18 sizes in full (1080 each) for what is cut, lies on something, is out of
  view, has the wrong colour or is in another language; painted pixels; axe; six pages at once in different languages. 360 of 360 pictures of the code read by a
  QR reader. `PAIR_SHOTS=folder` keeps the pictures. `scripts/multinode` scenario `pairing` 18 of 18. Two native clients against the lab server.
- **Not checked**: Firefox (does not start on this Mac, runs in CI), cameras and keyboards of real phones, screen readers with people, Windows and Linux.
- **From the cloud session, kept as it was**: the settings and their tabs load when they are first opened (`settings-modal-svelte.ts`), which brought the first download under its budget;
  three test files put right for the strict type check; the release contracts look where the code is now.
- **Coverage of the server**: branches were 88.42 % with a floor of 90, because the marketplace, roles and sealed logs were tested only against PostgreSQL. Now also tested without
  it (`marketplace-routes`, `marketplace-repository`, `platform-role-repository`, `sealed-logs`, `ratelimit-error-paths`). No floor was moved.
- **Checked after the two became one**: Jest 15445 with coverage (statements 95.2, branches 90.42, functions 94.06, lines 96.8), PostgreSQL and Redis 641 passed, 14 skipped, migrations back and
  forth; web 6888; all type gates, lint, translations, OpenAPI, download budget (94 %); `pairing` with three servers 18 of 18; Chromium and WebKit 6 of 6 each; native tests and Clippy, two native
  clients against the lab. `test:release-integrity`: 5 of 326 need `npm ci` in `electron/`, which this Mac does not have; they run in CI.

## Batch of 2026-12-26, second (Apple M2): profile and presence (directive 30)

- **One place for being seen** (`server/lib/presenceChoice.ts`): settings, the status event, connecting and leaving go through it, one after the other for each
  account. Closed on the way: somebody appearing offline was shown online for a moment when signing in, after changing the other setting and in lists that
  read Redis; leaving and coming back at once could end as "offline"; the web client took the words of the status away with each choice.
- **Every device follows** (`me:changed`, also the first thing a new connection hears): web `own-changes.ts`, native `AppState::own_changed`. What is being typed
  stays, and is told that the name changed elsewhere. Hiding no longer cuts the connection, and so no longer a call.
- **"Do not disturb"** now also holds back pushes of messages and mentions. Reminders set for oneself still come.
- **Names**: one rule, three clients. `server/tests/fixtures/display-names.json` holds the server and the native client to it, a web test compares every
  character of the basic plane. A name that is empty or longer than 32 is refused with a code, not cut without a word.
- **Page** (web and native): save only when something valid changed, saving, saved and refused said at the button, choices told apart by shape and check mark,
  arrow keys. The web client asks before something typed is lost (closing, another page, Escape, signing out, closing the tab). The native client
  keeps it when the page is left and offers to take it back; it does not outlive quitting the program.
- **Checked**: `scripts/multinode` scenario `presence`, 14 of 14 with three server processes, PostgreSQL, Redis (now also runs on macOS); `cross-browser-profile`
  4 of 4 in Chromium and WebKit; Jest 15309 (4 old expectations put right and run again), PostgreSQL and Redis 641 passed, 14 skipped, migrations back and forth;
  web 6845; native 462 unit, 72 window and all other tests, Clippy clean.
- The database suites depended on the order of the run before (tables missing on an empty database): `tests/pg-integration/sequencer.cjs`.
- **Measured** (three rounds, lab): first picture 1843 ms right after the build, then 171 and 177 ms; at rest 0.13, 0.13, 0.10 % of a core.
  126 to 129 MB of memory, over the goal of 100 MB: 56 MB of it was the four samples of every pixel for smooth curves. They now stay in the tile
  memory of the chip (`vendor/gpui`, Metal): **63 to 65 MB**; the page with the most curves is the same, byte for byte.
- **Leaked passwords** (`server/lib/leakedPassword.ts`, `LEAKED_PASSWORD_RANGE_URL`, off by default): new passwords found in a published list are refused, whoever signs in with
  one is told once. Five signs of the digest leave the server, nothing else. Asked the real list once: right both times, 311 ms for two.
- **Not checked**: Firefox (CI), a real push on a phone, screen readers with people, Windows and Linux.
- **Next**: directive 28 (pairing by QR code, several accounts).

## Batch of 2026-12-26 (Apple M2): signing in, sessions, waiting times, phones and narrow windows

Directives 22 to 24, 26, 27 and 31; 25, 28 and 29 are filed and open. Rows `D22-...` to `D31-...` of the register say what is checked.

- **Signing in** (web `auth-screen.ts`, `auth-wait.ts`; native `ui/sign_in.rs`): password rules after length and common words, Caps Lock, show and hide,
  asking for a mail again, passkeys, second step. A refusal shows how long it lasts, from the server's `Retry-After`; the button is held until then.
- **Limits** (`lib/loginGuard.ts`, `lib/captcha.ts`): tries are counted **before** the password is compared, together for all servers through Redis. By
  address, by name (20 in 15 min) and for the second step by account (10 in 15 min, `TWO_FACTOR_ACCOUNT_MAX_FAILURES`). A known device is not held by what
  strangers try. Redis gone: refused, not let through. All waiting answers, also of the step-up check, say the time that is really left.
- **Account** (migrations 116, 117): a new recovery address counts once its link was opened; the TOTP secret is kept sealed; history of 90 days, device
  digests of 30 days; no place is guessed. Ending a session ends its tokens, sockets and push registrations; the race against renewing was tried 40 times, 0 lived on.
- **Messages** (`toast-place.ts`, `dialog-room.ts`): they stand above the message box, the bars and the keyboard, measured from `visualViewport`. The
  conversation leaves room for a warning that waits. **Every** dialog ends above the keyboard and the message by one rule (`[data-foot-room]`), no rule of its own needed.
  A warning is not pushed out by other messages, not doubled, and no longer drawn under old panels (`--layer-toast` 9000).
- **Narrow**: header tools go into the menu below 861 px, controls of 40 to 44 px for fingers, the empty conversation in the middle, no tip after a touch.
- **Checked**: Jest 15263 (one contract test did not know the new `userId` and `client` of a reused token; it now asks for them; only that file was run again), PostgreSQL and Redis 14 skipped, 641 passed, 655 total, migrations back and forth; web 6808 tests, `svelte-check` 0; native 458 and `bridge-net` 66 tests, Clippy clean; Chromium and WebKit against the
  lab: `cross-browser-account` 5, `cross-browser-narrow` 4. No password or token in 2265 lines of the lab's log.
- **Not checked**: Firefox (does not run without a window on this Mac, so CI); a real keyboard and safe areas of a phone (iOS simulator needs the owner's
  consent in the app, none came); Android; Touch ID, Windows Hello and security keys by hand; screen readers with people; enlarged text on phones.
- **Known**: `eslint` in `client` has one old error (`no-eval` in `draw-together-page-remote-strokes.test.ts`). The browser packages need `RL_GLOBAL_MAX`
  as `scripts/e2e-server.js` sets it (200 in production, unchanged). With it `cross-browser-journeys` passes 6 of 6 in both engines, `cross-browser-product`
  14 of 15 in Chromium and 13 of 15 in WebKit: the picture test needs `auth-state.json` of the project's own set-up, and WebKit on macOS skips buttons with Tab. Both: CI.
- **Next**: directive 30 (profile and presence), then 28 (leaked passwords without telling them, pairing by QR code, several accounts), 29, media, games.

## Batch of 2026-12-25, last (Apple M2): directive 16, a share that can be changed, paused and seen

- **Directive 16** is in `MASTER-DIRECTIVES.md`, its items are `D16-...` in the register. **Directive 17** (up to 8K and 240 pictures a
  second, the windows around it) came while this was written: `D17-...`, nothing of it checked yet.
- **One stream, changing sources** (`app/src/media/relay.rs`): in a room a new source, size, rate or profile takes the place of the old one behind
  the same producer. Pausing lets go of the capture and sends a dark still once a second. `spawn_video_sender` asks the source for its rate with every
  picture, makes a new encoder when it changed, and stamps the stream with the time between the pictures.
- **What is shared** is in the voice card: name, real size, pictures a second, Mbit/s, and change, pause, stop.
- **Window for choosing**: as many cards as fit, kind of source, scroll bars, settings in two columns where there is room, an area with corners, moving
  and pixels, "highest quality" and "custom".
- **Watching** (`ui/watch.rs`, `layout.rs`): several kept large, order by dragging, a border towards the messages, who speaks becomes large but not at
  every word, screens or cameras first, fill for cameras, undo and reset.
- **Measured** on this Mac through the lab SFU, by a second client: about 15/s of 15, after changing the profile while sharing 55.6/s of 60, after pause and
  going on 56.2 to 57.4/s, all under one producer. Tests: 698 passed, none failed.
- A share that ends by itself is told with its name (rooms).
- **Not tried**: pausing on Windows and Linux (not compiled here), dragging by hand, a second monitor. In calls between two a change still opens a new source
  and there is no pause.
- **Next**: directive 17, then sound (D16-03, D15-04).

## Batch of 2026-12-25, late evening (Apple M2): six ways to watch, what nobody sees is not sent, figures of the media

- **Ways to watch** (`ui/watch.rs`): grid, focus, theater, floating, small, full screen (`secondary-shift-f`, Escape). All but full screen are
  part of the look (`Pick::WATCH`), with dials for room, space and corners. In full screen the warnings, the call and the voice card stay.
- **People in a voice room**: menu on the row or the picture: keep large, hide the picture, volume from 0 to 200 % (`VoiceControls::set_volumes`,
  kept in `sound.json` by user id). Nothing of it reaches the others. Moderation of a voice room does not exist on the server yet.
- **Not sent**: `sfu:pause-consumer` (new, pictures only, sound is refused); `VideoTiles::want` → `VoiceSession::want_video`. In calls between
  two a hidden picture is decoded and thrown away.
- **Figures** (Control Center, "Connection"): size, pictures a second, rate, loss, jitter, decoding, round trip; read only while it is open.
  The round trip was always empty: nobody read the reports about the sound one sends. Reading them is new.
- The microphone is in the voice card wherever the sidebar is not.
- **Seen** with a test pattern in a lab on one Mac (`docs/visual/2026-12-25/dark-watch-*.png`). **Not seen**: the window above all others, a second
  screen, following who speaks, a sender with several sizes, real cameras and networks.
- **Next**: capture on macOS (D13-04), measurements with 1 to 16 pictures (D13-11), then the marketplace in the native client.

## Batch of 2026-12-25, evening (Apple M2): modules, Control Center, people in voice rooms, video on macOS

- **Directive 13** (voice, video, screen sharing) is in `MASTER-DIRECTIVES.md`, rows `D13-…`.
- **Modules** (`ui/modules.rs`): list on `secondary-j`, favourites on the rail, last used, own order, saved in the look.
- **Control Center** (`ui/center.rs`, `ui/vitals.rs`): pages, what needs attention, heat (macOS), name and memory of the graphics card.
- **Voice rooms**: who is in the channel, who speaks (from the sound that arrives), who is muted. The native client now tells the
  others when it mutes (it never did), and the server tells who enters who is muted (`sfu:joined`, `existingPeers`).
- **Video on macOS**: feature `macos-vp8`, `scripts/macos-vp8.sh cargo build …` with `brew install libvpx`; linked statically. Receiving works;
  **camera and screen of a Mac cannot be sent yet** (needs AVFoundation and ScreenCaptureKit). Not in a CI build yet.
- **Server**: names of categories stay as they were written (`routes/categories.ts`); `routes/servers/channels.ts` still writes the old
  `category` field in capitals.
- **Pictures of a voice room**: `scripts/look-fixture.mjs … --stay`, then `voice_company URL FILE SECONDS`. The server takes ten connections
  from one address.
- **Next**: the six ways to watch (D13-02), controls for people (D13-03), no decoding of what nobody sees (D13-06), statistics
  (D13-07), capture on macOS (D13-04), measurements with 1 to 16 pictures (D13-11); then the marketplace in the native client.

## Batch of 2026-12-25, later that night (Apple M2): directives 11 and 12, the look of the native client

- **Directives 11 and 12** are in `MASTER-DIRECTIVES.md`, word for word, with rows `D11-…` and `D12-…` in the register.
- **New usual look**: one scale of sizes (`kit.rs`), quieter focus line, header with groups that moves what does not fit into the menu,
  community tiles that open into their panel, reply previews that lead to the message, two-toned faces. The look from before is the
  layout "original" of the Appearance Studio, held by the test `the_look_from_before_can_be_had_again_to_the_pixel`.
- **Findings, pictures before and after, measurements**: `visual/README.md`. Pictures: feature `shots`, `scripts/look-fixture.mjs`.
- **Next**: navigation by modules (D12-04), voice and Control Center (D12-05, D12-06), marketplace in the native client, then all
  themes, layouts and languages in pictures (D12-07). Open: grouping of members by role, outline of the web composer, answers sent as
  replies from the native client, "SESLI" (the server writes category names in capitals without regard to the language).

## Batch of 2026-12-25, night (Apple M2): directive 10 and the server of the marketplace

- **Directive 10** is in `MASTER-DIRECTIVES.md`, word for word. Each sentence and entry of the directives 9 and 10 has a name and a row in
  `requirements/REGISTER.tsv`; `node scripts/requirements-register.js` checks it and counts the states. Most rows are
  `unchecked`: compare them with the program section by section and write down what you find, never by guessing.
- **Marketplace, server** (migration 115, `MARKETPLACE.md`): signed packages, publishers with proof of their key, review by somebody else, installation with
  consent, plugins that run for one community only, revocation, reports, administration with the right `marketplace.moderate`. The old
  paths that the web panel asks for (`GET /api/admin/marketplace` and others) never existed; the panel has to be moved to the new ones.

## Batch of 2026-12-25, evening (Apple M2): the logs of the communities are sealed

- `audit_logs` is a chain for each community (migration 114). Everything that writes there goes through `insertSealedAudit` in
  `server/db/repositories/sealedAudit.ts`; several records in one transaction are written one after the other, never with `Promise.all`.
- `AUDIT_LOG_HEADS_FILE` keeps the seals outside the database, `AUDIT_LOG_RETENTION_DAYS` lets old rows go with a sealed cut, and
  `node dist/db/verify-logs.js` checks all logs, also of a restored backup. What it cannot see is in `CONFIGURATION.md`.
- Button in the log of the web client, the administration panel (all communities at once) and the native client.
- **Repaired on the way:** what the server recorded about its own secrets (`vault.ts`) had no community, broke `NOT NULL` and was lost
  without a word. It is kept now, in a log of its own (`serverId` is empty).

## Batch of 2026-12-25, second half (Apple M2): roles by reaction

- **Reaction Roles are built**, in the server, the web client, the administration panel and the native client. Migration 113
  (`exclusive`, `byPlatform`). The decision is one pure function, `settle` in `server/lib/reactionRoles.ts`; it is
  applied in one transaction under a lock on the member's row, for the socket and for `POST /messages/:id/react`.
  - A rule may only give a role without rights over others (`openToAll`); this is looked at again when somebody reacts, so
    a role that got such rights later is not given any more. The maker needs the right to manage roles and stand above the role.
  - A first role takes the place of the default rights. One that would take away seeing, reading or reacting is not given; the
    panels say “needs another role”.
  - Per member 20 changes in a minute. Every rule and every role given or taken is in `audit_logs`.
  - The administration panel needs the new right `reaction_roles.manage` to change, `servers.read` to look.
  - In the native client a rule starts in the menu of a message; the list is in the panel of the roles.
- **Repaired on the way:** `lib/deleteMessageCascade.ts` never saw the transaction of the database module, so on PostgreSQL the
  deletion of a message was not atomic and unread counts were not reduced.
- `prototypes/gpui-client/devserver/up-macos.sh` starts a disposable server on a Mac for the `live_*` tests.

| Check (macOS, M2) | Result |
| --- | --- |
| Server suite | 15 155 of 15 158; the three were contracts over this batch, repaired, 361 of 361 in the rerun of the related files. The whole suite was not run again |
| Web suite | 6 720 of 6 720 |
| Migrations down and up, in order | passed |
| `reaction-roles.pgtest.ts` on real PostgreSQL | 11 of 11 |
| Native client: clippy without warnings, unit, state and interface tests | 608 of 608 |
| Live, two native clients against a real server: `live_messaging`, `live_appeals`, `live_sealed`, `live_sign_in`, `live_outbox`, `live_outbox_transport` | passed. `live_messaging` 4 of 5 at first: this computer is fast enough to pass the 20 readings of events a minute that an account has. The limit is unchanged; `up-macos.sh` raises it for the lab |
| `live_calls`, `live_games`, `live_world`, `live_chess`, `live_draw_watch`, `live_nodes` | **not run on macOS**: they need a virtual sound device (there is a fixture for PipeWire only) or two nodes |
| Release integrity | 308 passed, 5 failed: `electron/node_modules` is not installed here |

Then, on the same computer, the native client ran on macOS for the first time (numbers at the end of
`p7-p10-offline/NATIVE-UI-PERFORMANCE-20261224.md`). `bundle.sh` made a `Bridge.app`; its launcher installed the version and started
it. Repaired: a data folder with a long path kept the program from starting on macOS (an address of a socket has 103 bytes there);
the data folder is now in `~/Library/Application Support`; a missing `global-hotkeys.json` is no longer reported as unreadable.
The window was not operated with mouse, keyboard or VoiceOver: control of the screen was not granted in this session.

CI at `0558fef1`: Rust / GPUI and Self-host Evidence green. Quality Gate: 15 158 of 15 158 tests, red because
`messages-edit.ts` had 86.04 % of its lines covered and needs 87; tests of its refusals added, 90.69 % now.

CI at `f4a7d93e`: Rust / GPUI and Self-host Evidence green, the Quality Gate red. Two causes, both from that push and repaired
here: a contract that still asked for the old administrator check, and an untyped test helper.

## Batch of 2026-12-25 (same Apple M2)

The administration log shows when it was changed (G5, MR-14A-12). Every row is sealed with a key together with the one before
it (`server/lib/logSeal.ts`, migration 111); `GET /api/admin/logs/verify` and a button in the web panel say whether it
still is what was written. What it cannot see is in `CONFIGURATION.md`: the newest rows cut off without a head kept
elsewhere, and somebody who has the key. Put `AUDIT_LOG_KEY` where the database is not. The moderation log of communities
(`audit_logs`) was sealed in a later batch. Three defects found on the way are in `p7-p10-offline/CLOSURE-REGISTER.md`.

| Check (macOS, PostgreSQL 18.6) | Result |
|---|---|
| Sealed log on real PostgreSQL: 40 writes at once, changed, removed, reordered, cut off, renewed key | 15 of 15 |
| `test:pg` | 570 passed, 14 skipped (no MinIO, no pgvector here) |
| Rollback gate, `--ordered`, 111 migrations | passed |
| Whole server suite | 15 135 of 15 138. Two failures were the new columns missing from the list of `pgCollection.ts`, one a test being edited during the run; repaired and run again with their neighbours, 386 of 386. The whole suite was not run again |
| `scripts/selfhost`, `upgrade`, `migrate`, `upgradecut`, from `main` `308ff891` (107 → 111 migrations) | 45 PASS, 0 FAIL |
| Panel tests, Svelte and client type checks, translations (10 languages), OpenAPI | passed |

Not done: nobody has looked at the panel in a running browser; no measurement of the check on a very long log.

**Roles (G5, MR-14A-11).** `isAdmin` is the owner of the installation; everybody else gets roles made of rights (`server/lib/platformRoles.ts`,
migration 112, `server/routes/admin/roles.ts`, how to use them in `CONFIGURATION.md`). Every route that asked for `isAdmin` now asks for one
right. Changes need a fresh proof of identity, which closes the old gap of `PATCH /api/admin/users/:id`. The web panel has a tab for
roles and shows only what the person may do; the command palette offers the panel to everybody with a role.

| Check (macOS, PostgreSQL 18.6) | Result |
|---|---|
| `test:pg` from an empty database | 577 of 578, 14 skipped. The one failure ran while the computer slept (lid closed): its suite alone, awake, 28 of 28. Three suites needed tables that another suite had made before them; they now make them |
| Server suites touched by the change | 110 suites, 2202 of 2203; the one failure was the port defect below, its suite then 3 × 92 of 92. The whole suite was not run |
| Rollback gate, `--ordered`, 112 migrations | passed |
| Panel and command palette tests, type checks, lint, translations (10 languages), OpenAPI | passed |

**Why tests failed now and then on macOS.** `listen(0)` on all addresses may get a port there that another process already has on 127.0.0.1,
and requests then go to that one: a test spoke to the server of another suite. Tests now listen on 127.0.0.1
(`server/tests/helpers/loopbackOnly.js`). It fits the unexplained failure of `gdm-rest-security`, which was not seen again, so this is not proven.

The Quality Gate of `8651dc56` was red because of a test that looked for the text of a line the same commit had changed; repaired.
The Rust tests of `rust/` pass on macOS after one repair in the sidecar. The native client builds and starts there: first frame after
4–6 ms, 87–97 MB, no processor time at rest, not signed in; build it with `--features gpui/runtime_shaders` where Xcode's Metal tools are missing.

## Batch of 2026-12-24, night (first on an Apple M2)

Base `83c97551`, found unchanged on GitHub 4.5 hours after its push, its Quality Gate green, nothing running.

| Commit | What | Requirements |
|---|---|---|
| `e7ef6b1f` | An upgrade that is cut off or started twice: schema lock for the command too, everything on the session of the lock, a migration and its record in one transaction; scenario `upgradecut` | MR-12, F5 |
| `029559be` | The rules of the games give the same result on ARM as on x86 | MR-5P |
| `677b4cc5` | Test of two renewals of backup codes at once no longer depends on the speed of the computer | MR-10S |

Seen on this computer (macOS, Node 25.8, PostgreSQL 18.6):

| Check | Result |
|---|---|
| `scripts/selfhost`, all scenarios, previous release `main` `308ff891` (107 → 110 migrations) | 106 PASS, 0 FAIL. Before the fixes `upgradecut` had 2 FAIL of 17 |
| Rollback gate, `--ordered`, 110 migrations | passed |
| `test:pg` with PostgreSQL and Redis | 555 passed, 14 skipped (no MinIO, no pgvector here) |
| Server suite | 15 128 of 15 133; four failures were the ARM defect, fixed after this run. The fifth, `gdm-rest-security` “a block involving someone else changes nothing”, failed once and passed 9 times alone: not explained then, see 2026-12-25 |
| Games, server and web copy | 106 of 106 (with the 2FA file), 65 of 65; vectors come out of the generator on ARM without a changed byte |
| Type checks and lint of the server | clean |

Not done: the Rust tests and the native client were not built here (no Rust on this computer). Nothing of this batch was
tried under Docker Compose.

CI at `0eb351bf`: Rust / GPUI and Self-host Evidence green. The Quality Gate had four of five jobs green, its unit tests still running, when the
batch above was ready. After a push dispatch `Bridge Quality Gate`, `Bridge Self-host Evidence` and
`Rust / GPUI` by hand, a push does not start them.

## Next

1. Result of the Quality Gate at the head of the branch; repair what is red.
2. **Native client on macOS**: build it, start it on the M2, measure memory, processor, start and frames as in
   `p7-p10-offline/NATIVE-UI-PERFORMANCE-20261224.md` (F4, B1, B2), the real key store of macOS (F1, B4), VoiceOver (B6).
   Started and measured at rest on 2026-12-25; use of the window, frames, key store and VoiceOver are left.
3. End-to-end encryption in the web client: `rust/bridge-e2ee` as WebAssembly (F1). Needs the owner's answer on
   `'wasm-unsafe-eval'` in the security header, and a place for keys in a browser, which has no key store: an ADR first.
4. Administrator roles in the native client.
5. The tab “Marketplace” of the web administration panel has no server behind it. To be built (directive 9, section 1).
   `validate:openapi` does not notice such entries: it compares totals only.
6. `gdm-rest-security`, once failed without a reason: probably explained, see the batch of 2026-12-25. If it comes back, the test shows the body of the answer.

## Waits for the owner

MEDIA-11 stays open (sound at 150 kbit/s, real networks). P7: D1, D2, D4–D13, M7–M9. Appeals: N5. Age policy (G3), a lawyer (G1, G2), a second
host (G8, G6), certificates and signing keys (G9), independent review of encryption and Controller Pass. The original
texts of directives 1–7 (`MASTER-DIRECTIVES.md`).

## Capture on macOS (2026-12-25)

- Directives 14 and 15 are in `MASTER-DIRECTIVES.md`; their items are `D14-...` and `D15-...` in the register.
- `bridge-voice/src/video/macos.{m,rs}` (feature `macos-vp8`), offered by `app/src/media/mod.rs`: screens and windows (ScreenCaptureKit, loaded when needed, so Bridge still starts on macOS 12.0; capture needs 12.3) and cameras (AVFoundation).
- Permission: the screen is asked for only when somebody chooses "screen or window", the camera when it is started. A refusal is said with the place in the system settings.
- Measured on this Mac (Apple silicon, 27.3, with other programs running), `examples/macos_capture_probe` in release:

| Source | Size | Pictures/s | Encoding VP8, each | kbit/s |
|---|---|---|---|---|
| Screen | 1660x1080 | 14.7 of 15 | 9.5 ms | 992 |
| Window | 840x584 | 13.7 of 15 | 4.3 ms | 92 |
| FaceTime camera | 960x540 | 30.0 of 30 | 6.2 ms | 1482 |

- From the app through the lab SFU to a second client (`voice_company`, which now counts what it gets): screen 1660x1080 at up to 13.2/s; camera at 30/s (then still 1920x1080; the size was corrected afterwards and measured with the probe only).
- A shared window that is closed ends the capture by itself.
- **Not tried**: a second monitor, unplugging a monitor or camera, sleep, a refusal seen on the screen, camera and screen together, two computers, macOS older than 27.
- The window for choosing (`app/src/ui/share.rs`, pictures in `app/src/media/previews.rs`): tabs, search, small pictures, the chosen one as it moves, a part of a screen, size and frames, what stays out. How somebody shares is kept in `sound.json`. A new share takes the place of the old one after it has opened.
- Seen from the second client: screen 1660x1080 at 55.6/s of 60, then, without leaving, a window 1570x1080 at 56.4/s. Leaving Bridge out: an own window took 10.36 % of the picture, then 0.00 %.
- **Not tried**: leaving out notifications, the mirror and preview of a camera on the screen, the memory freed on closing. Windows and Linux were changed but not compiled here.
- The lab: after a build remove the old copy before copying, or macOS ends the program (exit 137).
- **Next**: sound (D15-04), codecs and hardware (D15-05, D15-06), the rest of directive 15, then P7 to P10.
