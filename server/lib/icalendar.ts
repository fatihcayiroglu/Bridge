/**
 * X-P10-C — iCalendar (RFC 5545) export of a single community event, so members can put it in their own calendar.
 *
 * Only what a member can already see on the event page is exported: title, description, place, times, status.
 * No attendee list, no creator identity, no internal URLs. Output is deterministic for a given `now`.
 */

import { occurrenceStart, rowRecurrence, rowSkips, rrule } from './eventRecurrence';

export interface CalendarEventInput {
  id: string;
  title: string;
  description?: string | null;
  location?: string | null;
  starts_at: Date | string;
  ends_at?: Date | string | null;
  status?: string | null;
  updated_at?: Date | string | null;
  recurrence_freq?: string | null;
  recurrence_count?: number | string | null;
  recurrence_skips?: number[] | null;
}

/** RFC 5545 §3.3.11 TEXT escaping: backslash, semicolon, comma and line breaks. */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
    // Other control characters are not allowed in TEXT values.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

/** RFC 5545 §3.1: lines longer than 75 octets are folded (CRLF + one space), never inside a UTF-8 character. */
export function foldLine(line: string): string {
  const out: string[] = [];
  let current = '';
  let octets = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, 'utf8');
    const limit = out.length === 0 ? 75 : 74; // continuation lines start with a space
    if (octets + size > limit) {
      out.push(current);
      current = '';
      octets = 0;
    }
    current += ch;
    octets += size;
  }
  out.push(current);
  return out.join('\r\n ');
}

/** UTC basic format, e.g. 20261124T183000Z. */
export function utcStamp(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new RangeError('invalid date');
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function recurrenceLines(event: CalendarEventInput): string[] {
  const rec = rowRecurrence(event);
  if (!rec) return [];
  const start = new Date(event.starts_at);
  const skips = rowSkips(event, rec);
  const at = (n: number) => utcStamp(occurrenceStart(start, rec.freq, n));
  if (rec.freq !== 'monthly') {
    // Cancelled occurrences (migration 101) are excluded from the rule, DTSTART included (RFC 5545 §3.8.5.1).
    return [`RRULE:${rrule({ freq: rec.freq, count: rec.count })}`, ...(skips.length ? [`EXDATE:${skips.map(at).join(',')}`] : [])];
  }
  // RFC 5545's monthly rule skips missing month days. Export Bridge's clamped dates explicitly; cancelled ones are
  // simply not listed, and a cancelled first occurrence is excluded from DTSTART.
  const dates = Array.from({ length: rec.count - 1 }, (_, i) => i + 1).filter((n) => !skips.includes(n)).map(at);
  return [...(dates.length ? [`RDATE:${dates.join(',')}`] : []), ...(skips.includes(0) ? [`EXDATE:${at(0)}`] : [])];
}

function veventLines(event: CalendarEventInput, host: string, now: Date): string[] {
  return [
    'BEGIN:VEVENT',
    `UID:${escapeText(event.id)}@${host}`,
    `DTSTAMP:${utcStamp(now)}`,
    `DTSTART:${utcStamp(event.starts_at)}`,
    ...(event.ends_at ? [`DTEND:${utcStamp(event.ends_at)}`] : []),
    ...recurrenceLines(event),
    ...(event.updated_at ? [`LAST-MODIFIED:${utcStamp(event.updated_at)}`] : []),
    `SUMMARY:${escapeText(event.title)}`,
    ...(event.description ? [`DESCRIPTION:${escapeText(event.description)}`] : []),
    ...(event.location ? [`LOCATION:${escapeText(event.location)}`] : []),
    `STATUS:${event.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
  ];
}

const safeHost = (host: string): string => (/^[a-z0-9.-]{1,253}$/i.test(host) ? host : 'bridge.invalid');

export function eventToICalendar(event: CalendarEventInput, opts: { host: string; now: Date }): string {
  return eventsToICalendar([event], opts);
}

/**
 * D10-11-05: several events in one calendar, as a person's own calendar across their communities is downloaded. The
 * same fields as one event; `name` becomes the calendar's name in the app that opens it.
 */
export function eventsToICalendar(events: readonly CalendarEventInput[], opts: { host: string; now: Date; name?: string }): string {
  const host = safeHost(opts.host);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Bridge//Community Events//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...(opts.name ? [`X-WR-CALNAME:${escapeText(opts.name)}`] : []),
    ...events.flatMap((event) => veventLines(event, host, opts.now)),
    'END:VCALENDAR',
  ];
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

/** Host part for UIDs: the instance's public host, never a request header (which a client controls). */
export function calendarHost(env: NodeJS.ProcessEnv = process.env): string {
  for (const raw of [env.INSTANCE_URL, env.BASE_URL]) {
    try { if (raw) return new URL(raw).hostname; } catch { /* next */ }
  }
  return 'bridge.invalid';
}
