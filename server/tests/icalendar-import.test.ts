// Events read from an iCalendar file (D10-19-06): times in UTC, in a named zone and floating, whole days, durations,
// the repetitions Bridge has, and every event left out with its reason; nothing of attendees or alarms.
import { readCalendar, readDuration, unfold, unescapeText, zonedToUtc, IMPORT_MAX_EVENTS } from '../lib/icalendarImport';

const NOW = Date.UTC(2026, 11, 1);
const cal = (...events: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR'].join('\r\n');
const ev = (...lines: string[]) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');

describe('reading a calendar file', () => {
  it('reads the title, description, place and times, with escapes and folded lines', () => {
    const { events, skipped } = readCalendar(cal(ev('UID:a@x', 'SUMMARY:Game night\\, again', 'DESCRIPTION:Bring snacks\\;\\nand dice', ' too', 'LOCATION:Room 1',
      'DTSTART:20261230T180000Z', 'DTEND:20261230T210000Z', 'ATTENDEE;CN=Ada:mailto:ada@example.com', 'ORGANIZER:mailto:x@example.com')), 'UTC', NOW);
    expect(skipped).toEqual([]);
    expect(events).toEqual([{ uid: 'a@x', title: 'Game night, again', description: 'Bring snacks;\nand dicetoo', location: 'Room 1',
      startsAt: new Date('2026-12-30T18:00:00Z'), endsAt: new Date('2026-12-30T21:00:00Z'), recurrence: null }]);
    expect(JSON.stringify(events)).not.toMatch(/ada@example|mailto/);
  });

  it('reads a time in its own zone, a floating time in the zone given, and a whole day', () => {
    const { events } = readCalendar(cal(
      ev('SUMMARY:Istanbul', 'DTSTART;TZID=Europe/Istanbul:20261230T190000'),
      ev('SUMMARY:Floating', 'DTSTART:20261230T190000', 'DURATION:PT1H30M'),
      ev('SUMMARY:Day', 'DTSTART;VALUE=DATE:20261231'),
      ev('SUMMARY:New York summer', 'DTSTART;TZID="America/New_York":20270701T120000'),
    ), 'Asia/Tokyo', NOW);
    expect(events.map((e) => [e.title, e.startsAt.toISOString(), e.endsAt?.toISOString() ?? null])).toEqual([
      ['Istanbul', '2026-12-30T16:00:00.000Z', null],
      ['Floating', '2026-12-30T10:00:00.000Z', '2026-12-30T11:30:00.000Z'],
      ['Day', '2026-12-30T15:00:00.000Z', '2026-12-31T15:00:00.000Z'],
      ['New York summer', '2027-07-01T16:00:00.000Z', null],
    ]);
  });

  it('keeps a repetition Bridge has, and leaves out each event it cannot hold, with why', () => {
    const { events, skipped } = readCalendar(cal(
      ev('SUMMARY:Weekly', 'DTSTART:20261101T180000Z', 'RRULE:FREQ=WEEKLY;COUNT=10;INTERVAL=1'),
      ev('SUMMARY:Forever', 'DTSTART:20261230T180000Z', 'RRULE:FREQ=WEEKLY'),
      ev('SUMMARY:Mondays', 'DTSTART:20261230T180000Z', 'RRULE:FREQ=WEEKLY;COUNT=5;BYDAY=MO'),
      ev('SUMMARY:Yearly', 'DTSTART:20261230T180000Z', 'RRULE:FREQ=YEARLY;COUNT=3'),
      ev('DTSTART:20261230T180000Z'),
      ev('SUMMARY:No start'),
      ev('SUMMARY:Bad zone', 'DTSTART;TZID=Mars/Olympus:20261230T180000'),
      ev('SUMMARY:Bad time', 'DTSTART:20261330T180000Z'),
      ev('SUMMARY:Bad end', 'DTSTART:20261230T180000Z', 'DTEND:soon'),
      ev('SUMMARY:Bad duration', 'DTSTART:20261230T180000Z', 'DURATION:-PT1H'),
      ev('SUMMARY:Past', 'DTSTART:20261101T180000Z', 'DTEND:20261101T190000Z'),
      ev('SUMMARY:Cancelled', 'STATUS:CANCELLED', 'DTSTART:20261230T180000Z'),
      ev('SUMMARY:Moved one', 'RECURRENCE-ID:20261230T180000Z', 'DTSTART:20261231T180000Z'),
      ev('SUMMARY:Backwards', 'DTSTART:20261230T180000Z', 'DTEND:20261230T170000Z'),
    ), 'UTC', NOW);
    expect(events.map((e) => [e.title, e.recurrence, e.endsAt])).toEqual([['Weekly', { freq: 'weekly', count: 10 }, null], ['Backwards', null, null]]);
    expect(skipped.map((s) => [s.title, s.reason])).toEqual([
      ['Forever', 'RECURRENCE_UNSUPPORTED'], ['Mondays', 'RECURRENCE_UNSUPPORTED'], ['Yearly', 'RECURRENCE_UNSUPPORTED'],
      [null, 'NO_TITLE'], ['No start', 'NO_START'], ['Bad zone', 'TIMEZONE_UNKNOWN'], ['Bad time', 'NO_START'],
      ['Bad end', 'END_INVALID'], ['Bad duration', 'END_INVALID'], ['Past', 'IN_THE_PAST'], ['Cancelled', 'CANCELLED'], ['Moved one', 'CHANGED_OCCURRENCE'],
    ]);
  });

  it('reads nothing of an alarm inside an event, and at most fifty events', () => {
    const { events } = readCalendar(cal(ev('SUMMARY:Outer', 'DTSTART:20261230T180000Z', 'BEGIN:VALARM', 'DESCRIPTION:Ring!', 'SUMMARY:Alarm', 'END:VALARM')), 'UTC', NOW);
    expect(events[0]).toMatchObject({ title: 'Outer', description: null });
    const many = readCalendar(cal(...Array.from({ length: IMPORT_MAX_EVENTS + 3 }, (_, i) => ev(`SUMMARY:E${i}`, 'DTSTART:20261230T180000Z'))), 'UTC', NOW);
    expect(many.events).toHaveLength(IMPORT_MAX_EVENTS);
    expect(many.skipped.map((s) => s.reason)).toEqual(['TOO_MANY', 'TOO_MANY', 'TOO_MANY']);
  });

  it('cuts what is too long, drops control characters, and skips lines that are not properties', () => {
    const { events } = readCalendar(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', `SUMMARY:${'x'.repeat(150)}`, `LOCATION:${'y'.repeat(300)}`, 'not a property',
      'DESCRIPTION:a\u0001b', 'X-QUOTED;X-P="a:b":value', 'DTSTART:20261230T180000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\n'), 'UTC', NOW);
    expect(events[0]!.title).toHaveLength(100);
    expect(events[0]!.location).toHaveLength(200);
    expect(events[0]!.description).toBe('ab');
  });

  it('its parts: unfolding, unescaping, durations and zones', () => {
    expect(unfold('A:1\r\n B\n\tC\rD:2\n\n')).toEqual(['A:1BC', 'D:2']);
    expect(unescapeText('a\\,b\\;c\\\\d\\Ne')).toBe('a,b;c\\d\ne');
    expect(readDuration('P1W2DT3H4M5S')).toBe((((9 * 24 + 3) * 60 + 4) * 60 + 5) * 1000);
    expect(readDuration('+PT15M')).toBe(15 * 60_000);
    for (const bad of ['P', 'PT', '-P1D', '1H', 'P1Y']) expect(readDuration(bad)).toBeNull();
    // RFC 5545 §3.3.5: a time that does not exist (the clock jumps) is read with the offset before the jump.
    expect(zonedToUtc(2026, 3, 29, 2, 30, 0, 'Europe/Berlin')?.toISOString()).toBe('2026-03-29T01:30:00.000Z');
    expect(zonedToUtc(2026, 3, 29, 3, 30, 0, 'Europe/Berlin')?.toISOString()).toBe('2026-03-29T01:30:00.000Z');
    expect(zonedToUtc(2026, 7, 1, 12, 0, 0, 'Europe/Berlin')?.toISOString()).toBe('2026-07-01T10:00:00.000Z');
    // The hour that happens twice: the first of the two.
    expect(zonedToUtc(2026, 10, 25, 2, 30, 0, 'Europe/Berlin')?.toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(zonedToUtc(2026, 1, 1, 0, 0, 0, 'Nowhere/Here')).toBeNull();
  });
});
