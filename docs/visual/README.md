# Pictures of the native client

Left is before, right is after. They are pictures of the running client (macOS, Metal, 2x), signed in to a lab server
with invented people (`prototypes/gpui-client/scripts/look-fixture.mjs`). Nothing in them is a mockup.

How they are made: a build with the feature `shots` (never on by default, not in a release; a test holds that) draws
the window into a picture of its own and walks through `BRIDGE_SHOT_STEPS`. See `app/src/ui/shots.rs`.

## 2026-12-26: profile and presence (directive 30)

`2026-12-26/profile-before-after.png` (web client, Chromium, wide and as narrow as a phone; before, after, before, after) and
`2026-12-26/profile-native.png` (native client, wide and narrow, only after).

## 2026-12-26: phones and narrow windows (directive 31, web client)

`2026-12-26/narrow-before-after.png`: before is `mob-before`, after is `mob-after`, taken by Playwright in Chromium and WebKit from the
running web client on a lab server. The keyboard in the first pair is imitated (its place is the empty lower part). Not a real phone.

## 2026-12-25: directives 11 and 12, first batch

`2026-12-25/`: community, members, composer, more, palette, dm, group (light); community, members, studio, center,
profile, voice, narrow, medium (dark). `original-preset.png` is the old look beside the preset "original" of today: the
measures and colours are the same, the reply preview and the shorter time are new in both.

### What directive 12, section 1 asked to look into

| Seen | What it was | Done |
|---|---|---|
| Pale, see-through overflow menu (light) | The picture was taken while the menu was fading in. At rest it is opaque | The pictures now wait; `light-more.png` |
| "Drafts and waiting messages cannot be written" | A real failure, not a test: the keychain did not give the key of the lab account to a newly built, unsigned program. It came and went between runs. Most likely, not proven: a keychain entry belongs to the program that made it | The warning stays. It now asks for the key of this very account and names the key store in place of the disk |
| Voice said "connecting" after a lost connection | It could not tell coming back from beginning | "Reconnecting" once the channel had been heard; test `voice_that_was_lost_comes_back_and_does_not_begin` |
| Composer: heavy focus outline | Full accent colour | A thinner tone of it; full in high contrast |
| Reply preview | Frame on all four sides | A bar at the left, name, one line of words, a press leads to the message |
| Message tools over the message above | Fixed distance of 14 px | They sit on the line of the name |
| Long text cut without "…" | GPUI kept the first measurement, made without a limit | Fixed in the vendored GPUI (`vendor/PATCHES.md`) |
| Magenta ground | From the script that lays pictures side by side, not from Bridge | Grey now |

### Measurements

Both versions in turn against the same server, four rounds each, 30 s at rest (Apple silicon, 8 GB; debug tools off):

| | Before | After |
|---|---|---|
| First frame | 278, 272, 332, 321 ms | 250, 341, 312, 234 ms |
| Memory (footprint) | 80, 78, 78, 81 MB | 81, 81, 78, 78 MB |
| Processor at rest, of one core | 0.10, 0.57, 0.57, 0.57 % | 0.13, 0.67, 0.57, 0.57 % |
| Frames at rest | 0, 0, 1, 0 | 0, 1, 0, 0 |

**Open:** the processor at rest is over the goal of 0.5 % in most rounds, before as well as after. The first start of a
new build takes 2.2 to 2.5 s, before as well as after; later ones about 0.3 s.

### Modules, Control Center, voice room (same evening)

- `dark-modules.png`: the list of all modules. Only those are in it that exist in the native client.
- `dark-center.png`, `dark-center-speed.png`: the Control Center. Processor and memory were missing on a full Mac of 8 GB: the
  library says no memory is free there, and the reading was thrown away. Fixed in `shell/src/load.rs`.
- `dark-voice.png`: a voice channel with three others (`bridge-voice/examples/voice_company.rs`). **The pictures are a test pattern**, made in
  another process, encoded as VP8, sent through the SFU of a lab on the same computer and decoded in the client. That shows the
  way through the program. It is no proof with real cameras, screens, networks or several computers.

### Ways to watch (late evening)

`dark-watch-*.png` (grid with the menu, focus, theater, small, floating, full screen, narrow window, menu of a person) and
`dark-media-figures.png`. The same test pattern as above, two pictures at 10 a second. Fixed on the way: pictures cut to the width of a
window that was measured too early, small ones at the left edge, corners that were not round, no microphone without the sidebar.
