// X-P10-H: privacy-safe aggregation rules (server/lib/privacySafeAnalytics.ts).
import {
  DEFAULT_MIN_GROUP, MAX_RETENTION_DAYS, aggregateDaily, assertNoIdentifiers, complementarySuppress, dayStart, expiredBefore,
  previousUtcWeek, publishDailyParticipation,
  type Cell, type EventRow,
} from '../lib/privacySafeAnalytics';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 24, 15, 30);          // 2026-11-24 15:30 UTC
const rows = (n: number, kind = 'message', at = NOW - 1000, prefix = 'u'): EventRow[] =>
  Array.from({ length: n }, (_, i) => ({ actor: `${prefix}${i}`, at, kind }));

it('publishes fixed completed UTC days with population bands and no sparse-cell detail', () => {
  const week = { start: Date.UTC(2026, 10, 16), end: Date.UTC(2026, 10, 23) };
  expect(previousUtcWeek(NOW)).toEqual(week);
  expect(previousUtcWeek(week.end)).toEqual(week);
  expect(previousUtcWeek(week.end + 7 * DAY - 1)).toEqual(week);
  const counts = new Map([[week.start, 4], [week.start + DAY, 5], [week.start + 2 * DAY, 9],
    [week.start + 3 * DAY, 10], [week.end, 99]]);
  expect(publishDailyParticipation(week.start, counts)).toEqual([
    { day: '2026-11-16', minimumPeople: null }, { day: '2026-11-17', minimumPeople: 5 },
    { day: '2026-11-18', minimumPeople: 5 }, { day: '2026-11-19', minimumPeople: 10 },
    { day: '2026-11-20', minimumPeople: null }, { day: '2026-11-21', minimumPeople: null },
    { day: '2026-11-22', minimumPeople: null },
  ]);
});

describe('dayStart', () => {
  it('floors to UTC midnight and rejects non-finite times', () => {
    expect(dayStart(NOW)).toBe(Date.UTC(2026, 10, 24));
    expect(dayStart(Date.UTC(2026, 10, 24))).toBe(Date.UTC(2026, 10, 24));
    expect(dayStart(Date.UTC(2026, 10, 24, 23, 59, 59, 999))).toBe(Date.UTC(2026, 10, 24));
    expect(() => dayStart(NaN)).toThrow(RangeError);
    expect(() => dayStart(Infinity)).toThrow(RangeError);
  });
});

describe('aggregateDaily — small-cell suppression', () => {
  it('reports a cell only when at least k DISTINCT people contributed', () => {
    const out = aggregateDaily(rows(5), NOW, 30);
    expect(out).toEqual([{ key: '2026-11-24|message', people: 5, events: 5, suppressed: false }]);
    const four = aggregateDaily(rows(4), NOW, 30);
    expect(four).toEqual([{ key: '2026-11-24|message', people: null, events: null, suppressed: true }]);
  });

  it('counts people, not events: one chatty person never reaches k', () => {
    const chatty: EventRow[] = Array.from({ length: 500 }, () => ({ actor: 'only-one', at: NOW - 5, kind: 'message' }));
    expect(aggregateDaily(chatty, NOW, 30)[0]).toMatchObject({ suppressed: true, people: null, events: null });
    const mixed = [...chatty, ...rows(4, 'message', NOW - 5, 'x')];
    expect(aggregateDaily(mixed, NOW, 30)[0]).toMatchObject({ suppressed: false, people: 5, events: 504 });
  });

  it('a withheld cell leaks neither its people nor its events', () => {
    const out = aggregateDaily(rows(2), NOW, 30);
    expect(JSON.stringify(out)).not.toMatch(/"people":\d|"events":\d/);
  });

  it('honours a custom k and refuses an unsafe one', () => {
    expect(aggregateDaily(rows(3), NOW, 30, 3)[0].suppressed).toBe(false);
    expect(aggregateDaily(rows(10), NOW, 30, 11)[0].suppressed).toBe(true);
    for (const k of [1, 0, -2, 2.5, NaN]) expect(() => aggregateDaily(rows(3), NOW, 30, k)).toThrow(RangeError);
    expect(DEFAULT_MIN_GROUP).toBeGreaterThanOrEqual(5);
  });

  it('splits by day and kind, sorted, and coarsens time to the day', () => {
    const data = [...rows(5, 'message', NOW), ...rows(5, 'message', NOW - DAY, 'a'), ...rows(5, 'voice_join', NOW, 'b')];
    const out = aggregateDaily(data, NOW, 30);
    expect(out.map((c) => c.key)).toEqual(['2026-11-23|message', '2026-11-24|message', '2026-11-24|voice_join']);
    // two events a minute apart on the same day are indistinguishable
    const same = aggregateDaily([...rows(5, 'message', NOW), ...rows(5, 'message', NOW - 60_000, 'z')], NOW, 30);
    expect(same).toHaveLength(1);
  });
});

describe('aggregateDaily — retention and input hygiene', () => {
  it('drops rows older than the retention window and rows from the future', () => {
    const old = rows(9, 'message', NOW - 40 * DAY);
    const future = rows(9, 'message', NOW + 2 * DAY, 'f');
    expect(aggregateDaily([...old, ...future], NOW, 30)).toEqual([]);
    const edge = rows(5, 'message', dayStart(NOW) - 29 * DAY);
    expect(aggregateDaily(edge, NOW, 30)).toHaveLength(1);
    expect(aggregateDaily(rows(5, 'message', dayStart(NOW) - 30 * DAY), NOW, 30)).toEqual([]);
  });

  it('ignores malformed rows instead of counting them', () => {
    const bad: EventRow[] = [
      { actor: '', at: NOW, kind: 'message' }, { actor: 'u', at: NaN, kind: 'message' },
      { actor: 'u', at: NOW, kind: 'Has Space' }, { actor: 'u', at: NOW, kind: '' },
      { actor: 5 as unknown as string, at: NOW, kind: 'message' }, { actor: 'u', at: NOW, kind: 'x'.repeat(40) },
    ];
    expect(aggregateDaily([...bad, ...rows(5)], NOW, 30)).toEqual([{ key: '2026-11-24|message', people: 5, events: 5, suppressed: false }]);
  });

  it('bounds the retention window', () => {
    for (const d of [0, -1, 1.5, MAX_RETENTION_DAYS + 1, NaN]) {
      expect(() => aggregateDaily([], NOW, d)).toThrow(RangeError);
      expect(() => expiredBefore(NOW, d)).toThrow(RangeError);
    }
    expect(aggregateDaily([], NOW, MAX_RETENTION_DAYS)).toEqual([]);
  });

  it('tells a retention job which rows are expired', () => {
    expect(expiredBefore(NOW, 30)).toBe(Date.UTC(2026, 10, 24) - 29 * DAY);
    expect(expiredBefore(NOW, 1)).toBe(Date.UTC(2026, 10, 24));
  });
});

describe('complementarySuppress', () => {
  const cell = (key: string, people: number | null): Cell => (people === null
    ? { key, people: null, events: null, suppressed: true }
    : { key, people, events: people * 2, suppressed: false });

  it('withholds the next-smallest visible cell when exactly one is already withheld', () => {
    const out = complementarySuppress([cell('a', 9), cell('b', null), cell('c', 6), cell('d', 12)]);
    expect(out.map((c) => c.suppressed)).toEqual([false, true, true, false]);
    expect(out[2]).toEqual({ key: 'c', people: null, events: null, suppressed: true });
  });

  it('changes nothing when none or several are withheld', () => {
    const none = [cell('a', 9), cell('b', 6)];
    expect(complementarySuppress(none)).toEqual(none);
    const two = [cell('a', null), cell('b', null), cell('c', 7)];
    expect(complementarySuppress(two)).toEqual(two);
  });

  it('copies cells (the input is never mutated)', () => {
    const input = [cell('a', null), cell('b', 8)];
    const out = complementarySuppress(input);
    expect(input[1].suppressed).toBe(false);
    expect(out[1].suppressed).toBe(true);
  });

  it('with one withheld cell and no visible cell there is nothing more to hide', () => {
    expect(complementarySuppress([cell('a', null)])).toEqual([cell('a', null)]);
  });
});

describe('assertNoIdentifiers', () => {
  it('passes real aggregates and refuses anything carrying an identifier field', () => {
    expect(() => assertNoIdentifiers(aggregateDaily(rows(6), NOW, 30))).not.toThrow();
    for (const f of ['actor', 'userId', 'memberId', 'user_id', 'email', 'username', 'ip']) {
      expect(() => assertNoIdentifiers([{ key: 'k', [f]: 'x' }])).toThrow('identifier');
    }
    expect(() => assertNoIdentifiers({ nested: { deep: [{ Email: 'a@b.c' }] } })).toThrow('identifier');
  });
});
