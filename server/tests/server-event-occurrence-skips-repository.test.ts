// X-P10-C (migration 101): repository SQL for cancelled occurrences. The real PostgreSQL behaviour (CHECK, array
// arithmetic, next/last occurrence) is exercised by tests/pg-integration/server-event-recurrence.pgtest.ts.
const query = jest.fn();
jest.mock('../db/postgres/pool', () => ({ pool: { query } }));

import { ServerEvents } from '../db/repositories/ServerEventRepository';

beforeEach(() => query.mockReset());
const expected = { startsAt: new Date('2026-12-01T18:00:00Z'), freq: 'weekly', count: 6 };
const flat = (sql: unknown): string => String(sql).replace(/\s+/g, ' ').trim();

describe('setOccurrenceCancelled', () => {
  it('cancels atomically: sorted, de-duplicated append, only against the expected schedule', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'e1', recurrence_skips: [1, 2] }] });
    await expect(ServerEvents.setOccurrenceCancelled('e1', 's1', 2, true, expected)).resolves.toEqual({ id: 'e1', recurrence_skips: [1, 2] });
    const [sql, params] = query.mock.calls[0];
    expect(flat(sql).startsWith("UPDATE server_events SET recurrence_skips = (SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(COALESCE(recurrence_skips, '{}'::integer[]) || $3::integer) AS x), updated_at = NOW()")).toBe(true);
    expect(sql).toContain("WHERE id = $1 AND server_id = $2 AND status = 'scheduled'");
    expect(sql).toContain('AND starts_at = $4 AND recurrence_freq = $5 AND recurrence_count = $6 AND $3 < recurrence_count');
    expect(params).toEqual(['e1', 's1', 2, expected.startsAt, 'weekly', 6]);
  });

  it('restores by removing the index and storing NULL when the list becomes empty', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'e1', recurrence_skips: null }] });
    await ServerEvents.setOccurrenceCancelled('e1', 's1', 2, false, expected);
    expect(flat(query.mock.calls[0][0]).startsWith("UPDATE server_events SET recurrence_skips = NULLIF(array_remove(recurrence_skips, $3::integer), '{}'::integer[]), updated_at = NOW()")).toBe(true);
  });

  it('reports a changed schedule as stale and the CHECK refusal as the last occurrence', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(ServerEvents.setOccurrenceCancelled('e1', 's1', 1, true, expected)).resolves.toBe('stale');
    query.mockRejectedValueOnce(Object.assign(new Error('check'), { code: '23514', constraint: 'server_events_recurrence_skips_valid' }));
    await expect(ServerEvents.setOccurrenceCancelled('e1', 's1', 1, true, expected)).resolves.toBe('last');
  });

  it('rethrows any other database error, including another CHECK', async () => {
    query.mockRejectedValueOnce(Object.assign(new Error('other check'), { code: '23514', constraint: 'server_events_ends_after_starts' }));
    await expect(ServerEvents.setOccurrenceCancelled('e1', 's1', 1, true, expected)).rejects.toThrow('other check');
    query.mockRejectedValueOnce(new Error('connection lost'));
    await expect(ServerEvents.setOccurrenceCancelled('e1', 's1', 1, true, expected)).rejects.toThrow('connection lost');
  });

  it('refuses an invalid index before any query', async () => {
    for (const bad of [-1, 1.5, Number.NaN]) {
      await expect(ServerEvents.setOccurrenceCancelled('e1', 's1', bad, true, expected)).rejects.toThrow(TypeError);
    }
    expect(query).not.toHaveBeenCalled();
  });
});

describe('cancelled occurrences in the read queries', () => {
  it('the next occurrence and the reminder query skip cancelled indexes', async () => {
    query.mockResolvedValueOnce({ rows: [{ count: '0' }] }).mockResolvedValueOnce({ rows: [] });
    await ServerEvents.findByServer('s1', 'u1', 'upcoming', 20, 0, []);
    const list = query.mock.calls[1][0] as string;
    expect(list).toContain('WHEN e.starts_at >= $3 AND NOT (e.recurrence_skips IS NOT NULL AND (0) = ANY (e.recurrence_skips)) THEN e.starts_at');
    expect(list).toContain('>= $3 AND NOT (e.recurrence_skips IS NOT NULL AND (g.n) = ANY (e.recurrence_skips))');
    expect(query.mock.calls[0][0]).toContain('CASE WHEN e.recurrence_skips IS NULL');

    query.mockReset();
    query.mockResolvedValueOnce({ rows: [] });
    await ServerEvents.findScheduledInWindow(new Date('2026-12-15T17:00:00Z'), new Date('2026-12-15T19:00:00Z'));
    const reminders = query.mock.calls[0][0] as string;
    expect(reminders).toMatch(/FROM generate_series\(0, COALESCE\(e\.recurrence_count, 1\) - 1\) AS g\(n\)\s+WHERE NOT \(e\.recurrence_skips IS NOT NULL AND \(g\.n\) = ANY \(e\.recurrence_skips\)\)\s+\) occ/);
  });
});
