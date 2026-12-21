# X-P10-C calendar export — Capacitor native blocker (2026-12-20)

Status: **Web/Electron implemented; Capacitor native persistence BLOCKED and not
verifiable on this host.** P10 remains not accepted.

## What exists

Server (`server/routes/serverEvents.ts`, ICS route around line 366):

- `GET /api/servers/:sid/events/:eid/ics` requires membership and the same
  channel-visibility check as event detail. An invisible event returns 404 (not
  403) so existence is not leaked.
- Returns `text/calendar; charset=utf-8`,
  `Content-Disposition: attachment; filename="event.ics"`,
  `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.
- Body comes from `eventToICalendar(event, { host: calendarHost(), now: new
  Date() })` in `server/lib/icalendar.ts`: RFC 5545 text escaping and 75-octet
  UTF-8-safe folding, UID host from configuration, no request data in the UID,
  no attendees/creator, RRULE for recurring series and EXDATE for cancelled
  occurrences.
- Focused suites: `server/tests/server-events-ics.test.ts`,
  `server-events-recurrence.test.ts`, `server-events-occurrence-skips.test.ts`
  and `server-events-route-guards.test.ts`.

Client (`client/js/core/ServerEventsPanel.svelte`):

- `downloadCalendar(event)` fetches the authenticated ICS URL with
  `cache: 'no-store'`, checks `response.ok`, wraps the text in a
  `Blob` of type `text/calendar`, creates an object URL and clicks an anchor
  with `download="event.ics"`.
- This is the existing web/Electron download path; the component does not
  import Capacitor. The button is `event-add-to-calendar`, with the
  `event_add_to_calendar` / ARIA labels shipped for all 10 locales.

## Why Capacitor is blocked

- `mobile/package.json` includes `@capacitor/share` but **not**
  `@capacitor/filesystem`; `mobile/capacitor.config.ts` configures no filesystem
  plugin, and there is no native export/save path in the client.
- In a native WebView the current anchor+blob flow depends on the platform and
  WebView download behavior. It may show a system download sheet or do nothing;
  it cannot be claimed to write to device storage or hand the file to the
  device calendar app. This host has no Xcode, Android SDK/device or working
  WSL/GPU environment, so the native behavior is unverified.
- Adding `@capacitor/filesystem` (or another native plugin) without a build/test
  environment would introduce an unverifiable dependency and lockfile change.
  It was intentionally not done. The already-installed `@capacitor/share` could
  support a share-sheet flow later, but sharing is not a persistence or
  calendar-import guarantee and is not implemented here.

## What would close it

1. Add a native export path (for example `@capacitor/filesystem` write to a
   user-selected/documents directory, plus `Capacitor.getPlatform()` branching;
   keep the web/Electron blob path). Handle permissions, errors, filenames and
   cleanup.
2. Add device QA: export recurring and single events; verify UTF-8, escaping,
   folding, RRULE/EXDATE, cancelled occurrences, time zones/DST, large
   descriptions, and that attendees/creator are absent; open the file in the
   device calendar app.
3. Add build/CI on macOS and Android, update the matrix and this note with
   device evidence.

## Acceptance

Web/Electron: implementation plus focused suites (matrix row X-P10-C). Native:
**open**. Do not mark X-P10-C accepted until the native path is built and
exercised on device.
