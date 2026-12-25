# Closure register

Started 2026-12-23. One row per open requirement of the native client, the games and P7–P10. A row leaves
"Open work" only with evidence. The older registers stay the detailed source; this file says what is still to do.

- **Code**: `full`, `partial` or `none`.
- **Tested**: `unit` (unit, window or stub tests), `live` (run by hand on one machine against a real Bridge
  server), `CI` (runs there).
- **Physical**: tried by people or on real devices. No row has this yet.
- **Blocked by**: what nobody can do from this repository alone.

## Native desktop client (Rust/GPUI)

| Requirement | Code | Tested | Physical | Open work | Blocked by |
|---|---|---|---|---|---|
| Messages, threads, attachments, direct messages, search, moderation | full | unit, CI, live | no | — | people, devices |
| Friends, pins, saved, forums, polls, scheduled messages | full | unit, CI, live | no | — | — |
| Servers and channels: make, join, leave, rename, delete, topic, slow mode | full | unit, CI, live | no | — | — |
| Channel categories, order, age limit, sound quality | full | unit, live with two people | no | a changed sound quality counts from the next join; sound quality not measured | — |
| Server and group icons, own and server picture | full | unit, live | no | the banner of a server is not set or shown natively | — |
| Roles and channel permissions, by name | full | unit, CI, live | no | — | — |
| Own profile, picture, status, who may write | full | unit, CI, live | no | — | — |
| Account security: password, second factor, backup codes, sessions, sign out everywhere, deletion, session renewal | full | unit, CI, live (tokens of 12 s) | no | a passkey is named and removed, but not added or used to sign in; an account without a password changes its security on the web; e-mail change and passkey rename not tried live | — |
| Direct calls with sound | full | unit, CI, live (push-to-talk too), Chromium; through a TURN relay alone in a test | no | — | TURN server on another network |
| Direct calls with picture | Linux and Windows | unit, live with a virtual camera, Chromium both ways | no | macOS has no picture codec; Windows needs the `windows-vp8` feature | cameras |
| Calls in groups | full | unit, live with three people | no | — | people, devices |
| Making and managing a group: name, icon, people, leaving, deleting | full | unit, live with three people | no | — | — |
| System notifications: calls, messages, mentions | full | unit; Linux against a service on a private bus | no | — | desktops with a real notification service |
| Server events: plan, repeat, answer, invite, one date off, calendar file | full | unit, live with two people | no | cover picture and scheduled activity (chess, watching together) are shown only on the web | — |
| Stickers, soundboard | full | unit, CI, live | no | the server does not say whether `sticker` comes back from the history: not checked | — |
| Voice messages in channels | full | unit, CI, live | no | forums, groups and threads have no server route for them; Safari's own format not tried | real microphones |
| Stage channels | full | unit, CI, live with two people | no | the list of people shows the first 50 | — |
| Bots, their commands, the catalog, webhooks in and out | full | unit, CI, live | no | installing from the catalog, its search and rating, and the test delivery not tried live | — |
| Appearance Studio | `appearance.rs`, `theme.rs`, `ui/studio.rs` | unit and headless UI tests | client run under Xwayland, software rendering | see A3 in `../MASTER-ROADMAP.md` | physical desktops |
| Onboarding | none | — | no | the web has no onboarding screen either | — |
| Chosen devices, push to talk and loudness are kept | full | unit | no | — | — |
| Screen readers | partial | unit, CI | no | — | NVDA, Orca, VoiceOver |
| Signed installers and updates | full | unit, CI (unsigned) | no | — | certificates, signing key, feed address |

## Games and social world

| Requirement | Code | Tested | Physical | Open work | Blocked by |
|---|---|---|---|---|---|
| Ten games and the four districts, native and web | full | unit, CI, live | no | — | people |
| Shared Rust rules, identical to TypeScript | full | unit, CI | no | the server still runs the TypeScript rules | — |
| WebAssembly module in the web pages | partial | unit, CI | no | — | owner: `'wasm-unsafe-eval'` in the security header |
| Sixteen players in one match over the network | full | unit, live with sixteen clients on one machine: 6 of 6 with the processor overloaded on purpose, two of them rounds of 12–13 s, ten views a second, longest gap 181 ms (before the two fixes of 2026-12-24 below: 13 of 17, then 5 of 8, stopped to repair it) | no | sixteen people on sixteen machines | — |
| Drawing on the graphics card | full | unit, CI (software card) | no | — | a real graphics card, a Mac |

## Controller Pass (off by default)

| Requirement | Code | Tested | Physical | Open work | Blocked by |
|---|---|---|---|---|---|
| Encrypted input through the media server, consent, revocation, emergency stop | full | unit, CI, live | no | — | independent review |
| Input on Windows and X11 | full | unit, CI | no | — | two people in a real game |
| Input on Wayland (games that run through XWayland) | full | unit, live under sway | no | native Wayland games: only through the RemoteDesktop portal, which cannot say which window gets the input | a Wayland desktop |
| Input on macOS | full | unit; compiled for the target | no | — | a Mac with somebody at it |

## Media

| Requirement | Code | Tested | Physical | Open work | Blocked by |
|---|---|---|---|---|---|
| MEDIA-11 (video stops for a receiver) | full: cause found, `estimateRelease.ts` | thresholds unchanged; hosted lab 20 of 20 cycles both ways (`../MEDIASOUP_334_ADOPTION.md`) | no | cost for the sound on a bad link | kept open by the owner (2026-12-24); real networks |
| Voice in a server of several nodes, native client | full (`sfu:redirect`) | live with two servers | no | Controller Pass and the social world on a redirected room not tried | — |

## P7–P10

The rows of `REQUIREMENTS-MATRIX-P8-P10.md` that are not finished, by what they wait for.

| Waits for | Rows |
|---|---|
| Work that can go on | P8-03, P8-04, P8-07, P8-08, P8-11, P9-03, P9-05, P9-06, P10-02, P10-04, P10-06 |
| Owner decision (D6, D8, N1, N6, N7, N9) | P8-05, P8-06, P8-09, P8-10, P10-03, X-P9-B, X-P10-A, X-P10-D |
| Devices or a laboratory | P9-07, P9-08, P9-09 |
| Permission to take payments | P10-05 |
| A new dependency and a reason measured first | P8-01 |

P7 is open; its decisions D1, D2, D4–D13 and M7–M9 are in `docs/P7_OWNER_DECISION_REGISTER.md`.

## Defects found and fixed while closing rows

| Date | Defect | Fix |
|---|---|---|
| 2026-12-23 | Somebody who joined or made a server while connected got none of its live news until the next reconnection, in the web client too | `server/lib/serverRoom.ts` |
| 2026-12-23 | Another member never learned that a server was renamed or deleted | `server:changed`, `membership:revoked` |
| 2026-12-23 | A channel could not be put into a category anywhere: the server ignored `categoryId`, and the web's "add a channel here" button was connected to nothing | `Channels.arrangeChannelsAtomic`, `createChannelInCategory` |
| 2026-12-23 | After a category was deleted, a cached channel list still named it for up to 30 seconds | `lib/channelListCache.ts` |
| 2026-12-23 | In the native client any change to any channel threw away the answers of actions under way and closed the moderation panel | `AccessChange::touches_permissions` |
| 2026-12-23 | A removed member stayed in the group's call; who joined was not told who was there | `socket.data` is filled at connect (`server/socket/index.ts`) |
| 2026-12-23 | A live message without content (an event invitation) was lost in the native client | `rust/bridge-net/src/realtime.rs` |
| 2026-12-23 | Description, place and end of an event could not be removed again, on the web too: the old ones silently stayed | `serverEvents.ts`, `ServerEventsPanel.svelte` |
| 2026-12-23 | A connection was cut when its access token ran out, on the web too: a call ended after 15 minutes | `socketTokenLifetime.ts`, `socket-token-renewal.ts`, `bridge_net::session` |
| 2026-12-23 | Thirty people behind one address signed in at once: 24 were refused, and the whole server stood still for 2.7 s | `server/lib/passwordHash.ts` (worker threads); all thirty get in |
| 2026-12-23 | A scheduled message the server gave up on just never appeared | `scheduled:failed`, listed until taken away |
| 2026-12-23 | Who joined or left a group was seen only after opening it again | `gdm:message` for the system message |
| 2026-12-23 | Every vote made every open client read all polls again | at most once in two seconds |
| 2026-12-23 | An icon could be cut into half a character | `server/lib/shortIcon.ts` |
| 2026-12-23 | Many people moving at once in one world: whoever asked for the lock again and again could wait past its limit | callers of one process queue in order (`redisAdapter.ts`); coming and going wait up to 10 s |
| 2026-12-23 | A match ran on the time of day: set back, it stood still for everybody; set forward, everybody lost the seat. A person could not walk either | `game-host.ts` uses a steady clock; `social-world.ts` |
| 2026-12-23 | A step the server could not take left the avatar on the way for good | `app/src/world/mod.rs` |
| 2026-12-23 | A read on a connection the server had just closed failed, and a list that did not come was never asked for again | `bridge_net::rest` (one resend of a read), `state/access.rs` |
| 2026-12-23 | Sixteen players ended a round of Last One Standing in 2–3 s | the floor grows with the players: 6–11 s |
| 2026-12-24 | "Reply" opened the thread while the composer still wrote to the channel | opening a thread aims the composer at it; what is sent before it is there waits (`messaging/inbox.rs`) |
| 2026-12-24 | A click on a notification marked it read and led nowhere; a failure to mark it was not said | `ui/notices.rs` |
| 2026-12-24 | `/izle` and the `w` key replaced all watched words with the ones just typed | words are added, changed and removed one by one |
| 2026-12-24 | A click on a system notification right after it was shown was lost, or a gone one was replaced (Linux) | `shell/src/notify.rs` |
| 2026-12-24 | On X11 a new window could stay empty until something happened to it | vendored GPUI, `x11/client.rs` |
| 2026-12-24 | On X11 the refresh rate was that of the first screen in the list | the same file; tried with one screen only |
| 2026-12-24 | A round of Last One Standing stood still on every native screen ten seconds after the first fall: who fell went on falling, to heights the client refuses to draw, and it refused every further view. The clock, blamed before, was not it | `lastone.ts`, `lastone.rs`: the fall ends out of sight |
| 2026-12-24 | A round of Last One Standing could end without a winner when the last ones fell in the same step | they share it |
| 2026-12-24 | Without a graphics card the window was drawn again at full speed for a second after every input | the setting Automatic behaves like Balanced there: 105 s of processor time became 29 s for the same work |
| 2026-12-24 | The sign-in form did not say which server gets the password, nor that the line is open | `forms.rs`, `which_server` |
| 2026-12-24 | Every picture stayed in memory for good, four times over and in full size: twenty photos took 2.4 GB | `app/src/pictures.rs`: the size shown, within a budget, two decoded at a time: 363 MB at most |
| 2026-12-24 | A small SVG sent by anybody could ask for any amount of memory | vendored GPUI, `svg_renderer.rs`; huge pictures of other kinds are refused by `pictures.rs` |
| 2026-12-24 | Every background picture ever tried stayed on the disk for good | the Control Center shows the copies no look has and deletes them when asked (`app/src/storage.rs`) |
| 2026-12-24 | A damaged draft database, a full disk or a missing key store kept every channel message from being sent, with no way out | `app/src/ui/keeping.rs`, `app/src/kept.rs`; `rust/bridge-core/src/device.rs`, `repair`: the marks of erased accounts move along, or no record does |
| 2026-12-24 | Records written under a lost key kept the send queue shut for good | `store.rs`, `unreadable` and `drop_unreadable`, only after a repair, which leaves a copy |
| 2026-12-24 | A damaged settings file was overwritten at the next change; the avatar was not written atomically | `kept::settings` puts it aside as `.broken` |
| 2026-12-24 | With a full disk the window placement was written twice a second | `desktop.rs`, `ASK_AGAIN` |
| 2026-12-24 | `migrate-postgres up` next to a starting server, or run twice, failed: it took no lock | `db/postgres/schemaLock.ts` |
| 2026-12-24 | After a server was killed, the next one changed the schema while PostgreSQL still worked on a statement of the dead one | all of it runs on the session that has the lock (`db/postgres/index.ts`) |
| 2026-12-24 | 19 migrations and 34 of their way back committed before they were recorded: cut off there, a rolled back migration stayed "applied" for good | `withoutOwnTransaction` (`versionedMigrations.ts`) |
| 2026-12-24 | On 64-bit ARM the TypeScript rules of pool, kart racing and Last One Standing gave another match than on x86 and in the Rust core | `activities/games/trig.ts` |
| 2026-12-25 | The log tab of the web administration panel failed as soon as there was one entry: it read `level`, which the server never sends; its test had made-up rows | real columns, test with the server's rows (`client/js/admin/AdminPanel.svelte`) |
| 2026-12-25 | Making the first administrator, adding and removing a federation peer left nothing in the administration log | all three are logged |
| 2026-12-25 | The tab “Reaction Rol” of the same panel had no server behind it: built, with rules in the web and native clients | `reaction-roles.pgtest.ts`, `live_messaging` (`reaction_roles`), see `DEVELOPMENT-HANDOFF.md` |
| 2026-12-25 | On PostgreSQL the deletion of a message was not atomic and left unread counts as they were: the transaction of the database module was looked for in the wrong place | `deleteMessageCascade.test.ts` |
| 2026-12-25 | **Open.** The tab “Marketplace” calls `/api/admin/marketplace`, which is in `openapi.yaml` but not on the server | to be built, directive 9 |
| 2026-12-25 | Making somebody an administrator, taking that away and renewing the federation key asked for no fresh proof of identity | `admin.role.change`, `admin.federation.key` (`server/lib/stepUp.ts`) |
| 2026-12-25 | The last administrator could be removed, and the installation then had none | refused (`refuseOwnerChange`), under one lock over all nodes |
| 2026-12-25 | macOS: the core sidecar took a peer that had just closed its end for a failure, because `setsockopt` answers `EINVAL` there | `rust/bridge-core-sidecar/src/lib.rs` |
