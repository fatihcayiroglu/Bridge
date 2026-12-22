# Scheduled voice-channel activities (X-P10-C, migration 105)

Status: implemented and focused-verified; browser acceptance is pending the next integration freeze.
Owner: workstream B. Last updated 3 December 2026.

## What a user can do

- A community manager creates or edits an event and chooses a voice channel of that community, then an activity: **Chess** or **Draw Together**.
- The event card shows the activity. Its button reads **Join activity**.
- Pressing it opens the voice channel through the normal authorized navigation. Once the client is in that voice room, the activity starts, or the client joins the session already running there.

## Rules

| Rule | Where it is enforced |
|---|---|
| An event with an activity must be in a voice channel of the same community. | Server: `POST`/`PATCH /api/servers/:sid/events[/:eid]` (`400 ACTIVITY_NEEDS_VOICE_CHANNEL`) |
| New schedules accept only `chess` and `draw-together`. | Server: `lib/scheduledActivities.ts` `SCHEDULABLE_ACTIVITY_IDS` (`400 ACTIVITY_NOT_AVAILABLE`). Client: the picker offers only these. |
| Stored values are `watch-together`, `chess` and `draw-together`. | Migration 105 CHECK `server_events_activity_valid` (unchanged) |
| A stored `watch-together` event can still be edited, moved between voice channels or cleared. | Server: only *setting* an activity is limited. Client: a stored Watch Together value stays selectable as the current value. |
| The client starts an activity only in the requested channel, once connected to voice, after the server reports no running session, within 60 s of the click, and at most once. | `client/js/core/ActivityHostPanel.svelte` (`requestScheduledActivity`) |
| A running session (any kind), a channel change, or an active local session cancels the start. | Same |
| The activity named on the button comes from a fresh read of the event, not the card. | `client/js/core/ServerEventsPanel.svelte` `openLinkedChannel` |

## Watch Together: why it cannot be scheduled

The Watch Together sync backend (`wt:*`) exists on the server, but the client never mounts it. `ActivityHostPanel` mounts only chess and draw-together. Mounting Watch Together needs a CSP `frame-src` exception for the video provider's embed (YouTube), and that is an **owner decision**: a provider and licensing question (see also P10-04, X-P10-G).

Until then, an event advertised as Watch Together would be an event nobody can join. On 3 December 2026 the conservative product choice was made: the API refuses new Watch Together schedules and the client does not offer it. No data changes, and migration 105 stays as verified on frozen candidate k. Re-enabling it after the owner decides means four steps:

1. Add `watch-together` to `ActivityHostPanel` `MOUNTABLE`, with its page.
2. Add it to `SCHEDULABLE_ACTIVITY_IDS`.
3. Add it to the client's `HOST_ACTIVITIES`.
4. Update the tests that pin those lists.

## Evidence

| Change | RED | GREEN | Static checks |
|---|---|---|---|
| Form picker | `claude-b-event-activity-picker-RED-20261202.log` | `…-GREEN-20261202.log` | `…-static-20261202.log` |
| Start from the button | `claude-b-scheduled-activity-start-RED-20261202.log` | `…-GREEN-20261202.log` | `…-static-20261203.log` |
| Watch Together not schedulable | `claude-b-watch-together-not-schedulable-RED-20261203.log` | `…-GREEN-20261203.log` | `…-static-20261203.log` |
| Browser spec | type check and project listing: `claude-b-scheduled-activity-e2e-static-20261203.log` | not run yet | |

All logs are in `.evren-handoff/codex-20261122/continuation/evren-takeover/`. The live PostgreSQL gate for migration 105 is `event105-live-frozen-20261202k.log`.

## Browser acceptance (next integration freeze)

```
cd e2e
npx playwright test --project=voice-media tests/scheduled-activity.voice-media.spec.ts
```

The spec runs in the `voice-media` project (fake media device, real WebRTC) and needs the `media1`/`media2` fixtures from `global.setup.ts`. It checks:

- The API refuses Watch Together and accepts a chess event.
- The events panel's **Join activity** opens the voice channel and mounts the chess iframe.
- A second member already in that voice room sees exactly one chess session that includes the user who clicked.
