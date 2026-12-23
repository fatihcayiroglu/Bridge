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
| Friends, pins, saved, forums, polls, scheduled messages | partial | unit, CI, live | no | edit and delete a forum post; say when the server gives up on a scheduled message | — |
| Servers and channels: make, join, leave, rename, delete, topic, slow mode | full | unit, CI, live | no | — | — |
| Channel categories, order, age limit, sound quality | full | unit, live with two people | no | a changed sound quality counts from the next join; sound quality not measured | — |
| Server icon and banner | none | — | no | all | — |
| Roles and channel permissions | full | unit, CI, live | no | permissions of a whole role are still written as a number | — |
| Own profile, status, who may write | full | unit, CI, live | no | picture | — |
| Account security: password, second factor, sessions, sign out everywhere | none | — | no | all | — |
| Direct calls with sound | full | unit, CI, live (push-to-talk too), Chromium; through a TURN relay alone in a test | no | — | TURN server on another network |
| Direct calls with picture | Linux and Windows | unit, live with a virtual camera, Chromium both ways | no | macOS has no picture codec; Windows needs the `windows-vp8` feature | cameras |
| Calls in groups | full | unit, live with three people | no | — | people, devices |
| Making and managing a group: name, people, leaving, deleting | full | unit, live with three people | no | the picture (icon) of a group | — |
| System notifications: calls, messages, mentions | full | unit; Linux against a service on a private bus | no | — | desktops with a real notification service |
| Server events: plan, repeat, answer, invite, one date off, calendar file | full | unit, live with two people | no | cover picture and scheduled activity (chess, watching together) are shown only on the web | — |
| Stickers, soundboard | none | — | no | all | — |
| Voice messages | none | — | no | all | — |
| Stage channels | none | — | no | all | — |
| Bots and their commands | none | — | no | all | — |
| Themes, onboarding | none | — | no | all | — |
| Screen readers | partial | unit, CI | no | — | NVDA, Orca, VoiceOver |
| Signed installers and updates | full | unit, CI (unsigned) | no | — | certificates, signing key, feed address |

## Games and social world

| Requirement | Code | Tested | Physical | Open work | Blocked by |
|---|---|---|---|---|---|
| Ten games and the four districts, native and web | full | unit, CI, live | no | — | people |
| Shared Rust rules, identical to TypeScript | full | unit, CI | no | the server still runs the TypeScript rules | — |
| WebAssembly module in the web pages | partial | unit, CI | no | — | owner: `'wasm-unsafe-eval'` in the security header |
| Sixteen players in one match over the network | partial | unit; live with two | no | a live run with sixteen clients | — |
| Drawing on the graphics card | full | unit, CI (software card) | no | — | a real graphics card, a Mac |

## Controller Pass (off by default)

| Requirement | Code | Tested | Physical | Open work | Blocked by |
|---|---|---|---|---|---|
| Encrypted input through the media server, consent, revocation, emergency stop | full | unit, CI, live | no | — | independent review |
| Input on Windows and X11 | full | unit, CI | no | — | two people in a real game |
| Input on Wayland and macOS | none | — | no | the official routes: RemoteDesktop portal, `CGEventPost` with the Accessibility permission | a Wayland desktop, a Mac |

## Media

| Requirement | Code | Tested | Physical | Open work | Blocked by |
|---|---|---|---|---|---|
| MEDIA-11 (video stops for a receiver) | open defect | thresholds unchanged, not passing | no | root cause | — |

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
