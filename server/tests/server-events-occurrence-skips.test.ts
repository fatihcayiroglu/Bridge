process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV = 'test';

// X-P10-C (migration 101): cancel / restore a single occurrence of a recurring event.
const mockServerEvents = {
  findByServer: jest.fn(),
  findReferencedChannelIds: jest.fn(),
  findOne: jest.fn(),
  update: jest.fn(),
  setOccurrenceCancelled: jest.fn(),
};
jest.mock('../db/repositories/ServerEventRepository', () => ({ ServerEvents: mockServerEvents }));

const mockMembers = { findOne: jest.fn() };
const mockChannels = { findByIdAndServer: jest.fn() };
const mockUsers = { findById: jest.fn(async (id: string) => ({ _id: id, id, username: `user-${id}`, tokenVersion: 0 })) };
jest.mock('../db/repositories', () => ({ Members: mockMembers, Channels: mockChannels, Users: mockUsers }));

const PERMS = { VIEW_CHANNELS: 1 << 0, MANAGE_CHANNELS: 1 << 1, MANAGE_SERVER: 1 << 3, ADMINISTRATOR: 1 << 30 };
const mockResolvePermissions = jest.fn();
jest.mock('../lib/permissions', () => ({
  PERMS,
  resolvePermissions: (...a: unknown[]) => mockResolvePermissions(...a),
  hasPermission: (perms: number, flag: number) => (perms & (1 << 30)) !== 0 || (perms & flag) !== 0,
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: {
    api: (_req: unknown, _res: unknown, next: () => void) => next(),
    serverEvents: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    write: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  },
}));
jest.mock('../lib/security', () => ({ isSafeUrl: (url: string) => url.startsWith('https://') }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import serverEventsRouter from '../routes/serverEvents';
import {
  LAST_OCCURRENCE_SQL, nextOccurrence, occurrenceIndexAt, occurrenceStart, rowSkips, skippedSql,
} from '../lib/eventRecurrence';
import { eventToICalendar } from '../lib/icalendar';

const SID = 'srv-1';
const USER = 'usr-1';
const START = '2026-12-01T18:00:00.000Z';
const tok = (userId: string) => jwt.sign({ id: userId, v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const emit = jest.fn();
const app = () => {
  const a = express();
  a.use(express.json());
  a.set('io', { to: jest.fn(() => ({ emit })) });
  a.use('/api/servers', serverEventsRouter);
  return a;
};
const weekly = { id: 'evt-1', server_id: SID, channel_id: null, title: 'Weekly sync', starts_at: new Date(START), ends_at: null,
  status: 'scheduled', recurrence_freq: 'weekly', recurrence_count: 6, recurrence_skips: null as number[] | null };
const put = (body: Record<string, unknown>) =>
  request(app()).put(`/api/servers/${SID}/events/evt-1/occurrences`).set('Authorization', `Bearer ${tok(USER)}`).send(body);
const patch = (body: Record<string, unknown>) =>
  request(app()).patch(`/api/servers/${SID}/events/evt-1`).set('Authorization', `Bearer ${tok(USER)}`).send(body);
const third = '2026-12-15T18:00:00.000Z'; // index 2

beforeEach(() => {
  jest.clearAllMocks();
  mockMembers.findOne.mockResolvedValue({ userId: USER, serverId: SID });
  mockResolvePermissions.mockResolvedValue(PERMS.MANAGE_SERVER | PERMS.VIEW_CHANNELS);
  mockServerEvents.findOne.mockResolvedValue(weekly);
  mockServerEvents.update.mockImplementation(async (_e: string, _s: string, fields: Record<string, unknown>) => ({ ...weekly, ...fields }));
  mockServerEvents.setOccurrenceCancelled.mockImplementation(async () => ({ ...weekly, recurrence_skips: [2] }));
});

describe('rule helpers with cancelled occurrences', () => {
  const start = new Date(START);
  const rec = { freq: 'weekly' as const, count: 4 };

  test('next occurrence skips cancelled ones, including the first', () => {
    expect(nextOccurrence(start, rec, new Date('2026-11-01T00:00:00Z'), [0])?.toISOString()).toBe('2026-12-08T18:00:00.000Z');
    expect(nextOccurrence(start, rec, new Date('2026-12-02T00:00:00Z'), [1, 2])?.toISOString()).toBe('2026-12-22T18:00:00.000Z');
    expect(nextOccurrence(start, rec, new Date('2026-12-16T00:00:00Z'), [3])).toBeNull();
    expect(nextOccurrence(start, rec, new Date('2026-11-01T00:00:00Z'))?.toISOString()).toBe(START);
  });

  test('stored lists are cleaned: invalid, out-of-range and duplicate entries are ignored', () => {
    expect(rowSkips({ recurrence_skips: [3, 1, 1, -1, 9, '2', 1.5] }, rec)).toEqual([1, 2, 3]);
    expect(rowSkips({ recurrence_skips: null }, rec)).toEqual([]);
    expect(rowSkips({ recurrence_skips: [1] }, null)).toEqual([]);
    expect(rowSkips({}, rec)).toEqual([]);
  });

  test('a shown start maps to its index; anything else does not', () => {
    expect(occurrenceIndexAt(start, rec, new Date('2026-12-15T18:00:00.000Z'))).toBe(2);
    expect(occurrenceIndexAt(start, rec, start)).toBe(0);
    expect(occurrenceIndexAt(start, rec, new Date('2026-12-15T18:00:01.000Z'))).toBeNull();
    expect(occurrenceIndexAt(start, rec, new Date('2026-12-29T18:00:00.000Z'))).toBeNull(); // index 4 = past the end
    const monthly = { freq: 'monthly' as const, count: 3 };
    const jan31 = new Date('2027-01-31T10:00:00.000Z');
    expect(occurrenceIndexAt(jan31, monthly, occurrenceStart(jan31, 'monthly', 1))).toBe(1); // clamped Feb 28
  });

  test('SQL: cancelled test is never NULL, and the last occurrence keeps the O(1) path when nothing is cancelled', () => {
    expect(skippedSql('g.n')).toBe('(e.recurrence_skips IS NOT NULL AND (g.n) = ANY (e.recurrence_skips))');
    expect(LAST_OCCURRENCE_SQL).toMatch(/^\(CASE WHEN e\.recurrence_skips IS NULL\s+THEN /);
    expect(LAST_OCCURRENCE_SQL).toContain('(COALESCE(e.recurrence_count, 1) - 1)');
    expect(LAST_OCCURRENCE_SQL).toContain('SELECT max(g_last.n) FROM generate_series(0, COALESCE(e.recurrence_count, 1) - 1) AS g_last(n)');
    expect(LAST_OCCURRENCE_SQL).toContain('WHERE NOT (e.recurrence_skips IS NOT NULL AND (g_last.n) = ANY (e.recurrence_skips))');
  });
});

describe('calendar export of cancelled occurrences', () => {
  const now = new Date('2026-11-25T00:00:00Z');
  test('weekly: RRULE keeps its count and EXDATE lists the cancelled starts', () => {
    const ics = eventToICalendar({ ...weekly, recurrence_skips: [0, 2] }, { host: 'bridge.example', now });
    expect(ics).toContain('RRULE:FREQ=WEEKLY;COUNT=6\r\n');
    expect(ics).toContain('EXDATE:20261201T180000Z,20261215T180000Z\r\n');
    expect(eventToICalendar(weekly, { host: 'bridge.example', now })).not.toContain('EXDATE');
  });

  test('monthly: cancelled dates are left out of RDATE; a cancelled first occurrence becomes EXDATE', () => {
    const monthly = { ...weekly, starts_at: '2027-01-31T10:00:00.000Z', recurrence_freq: 'monthly', recurrence_count: 3 };
    const skipSecond = eventToICalendar({ ...monthly, recurrence_skips: [1] }, { host: 'h', now });
    expect(skipSecond).toContain('RDATE:20270331T100000Z\r\n');
    expect(skipSecond).not.toContain('EXDATE');
    const onlyFirst = eventToICalendar({ ...monthly, recurrence_skips: [1, 2] }, { host: 'h', now });
    expect(onlyFirst).not.toContain('RDATE');
    const skipFirst = eventToICalendar({ ...monthly, recurrence_skips: [0] }, { host: 'h', now });
    expect(skipFirst).toContain('RDATE:20270228T100000Z,20270331T100000Z\r\n');
    expect(skipFirst).toContain('EXDATE:20270131T100000Z\r\n');
  });
});

describe('PUT /servers/:sid/events/:eid/occurrences', () => {
  test('cancels the occurrence the client shows, by index, against the schedule it saw, and announces it', async () => {
    const res = await put({ at: third, cancelled: true });
    expect(res.status).toBe(200);
    expect(res.body.event.recurrence_skips).toEqual([2]);
    expect(mockServerEvents.setOccurrenceCancelled).toHaveBeenCalledWith('evt-1', SID, 2, true,
      { startsAt: new Date(START), freq: 'weekly', count: 6 });
    expect(emit).toHaveBeenCalledWith('server:event:updated', { event: expect.objectContaining({ recurrence_skips: [2] }) });
  });

  test('restores with cancelled=false', async () => {
    mockServerEvents.setOccurrenceCancelled.mockResolvedValueOnce({ ...weekly, recurrence_skips: null });
    const res = await put({ at: third, cancelled: false });
    expect(res.status).toBe(200);
    expect(mockServerEvents.setOccurrenceCancelled.mock.calls[0][3]).toBe(false);
  });

  test('refusals: not found, invisible channel, no permission, not recurring, not scheduled, not an occurrence', async () => {
    mockServerEvents.findOne.mockResolvedValueOnce(null);
    expect((await put({ at: third, cancelled: true })).status).toBe(404);

    mockServerEvents.findOne.mockResolvedValueOnce({ ...weekly, channel_id: 'ch-private' });
    mockChannels.findByIdAndServer.mockResolvedValueOnce(null);
    expect((await put({ at: third, cancelled: true })).status).toBe(404);

    mockResolvePermissions.mockResolvedValueOnce(PERMS.VIEW_CHANNELS);
    expect((await put({ at: third, cancelled: true })).status).toBe(403);

    mockServerEvents.findOne.mockResolvedValueOnce({ ...weekly, recurrence_freq: null, recurrence_count: null });
    expect((await put({ at: START, cancelled: true })).body.code).toBe('NOT_RECURRING');

    mockServerEvents.findOne.mockResolvedValueOnce({ ...weekly, status: 'cancelled' });
    expect((await put({ at: third, cancelled: true })).body.code).toBe('EVENT_NOT_SCHEDULED');

    for (const at of ['2026-12-15T18:00:01.000Z', 'not a date', '2027-06-01T18:00:00.000Z']) {
      const res = await put({ at, cancelled: true });
      expect([res.status, res.body.code]).toEqual([400, 'NOT_AN_OCCURRENCE']);
    }
    expect(mockServerEvents.setOccurrenceCancelled).not.toHaveBeenCalled();
  });

  test('the last remaining occurrence and a concurrently edited schedule are 409', async () => {
    mockServerEvents.setOccurrenceCancelled.mockResolvedValueOnce('last');
    expect((await put({ at: third, cancelled: true })).body).toMatchObject({ code: 'LAST_OCCURRENCE' });
    mockServerEvents.setOccurrenceCancelled.mockResolvedValueOnce('stale');
    const stale = await put({ at: third, cancelled: true });
    expect([stale.status, stale.body.code]).toEqual([409, 'EVENT_CHANGED']);
    expect(emit).not.toHaveBeenCalled();
  });

  test('the body is validated', async () => {
    expect((await put({ at: third })).status).toBe(400);
    expect((await put({ at: third, cancelled: 'yes' })).status).toBe(400);
    expect(mockServerEvents.setOccurrenceCancelled).not.toHaveBeenCalled();
  });
});

describe('PATCH keeps cancelled occurrences consistent with the schedule', () => {
  test('storage-level keys in the body are never written (they bypassed the rule validation)', async () => {
    await patch({ title: 'Renamed', recurrenceFreq: 'daily', recurrenceCount: 99, recurrenceSkips: [1] });
    const fields = mockServerEvents.update.mock.calls[0][2];
    expect(fields).toMatchObject({ title: 'Renamed' });
    expect(fields).not.toHaveProperty('recurrenceFreq');
    expect(fields).not.toHaveProperty('recurrenceCount');
    expect(fields).not.toHaveProperty('recurrenceSkips');
  });

  test('a new start or a new rule restores every occurrence; other edits keep cancellations', async () => {
    mockServerEvents.findOne.mockResolvedValue({ ...weekly, recurrence_skips: [2] });
    await patch({ startsAt: '2026-12-02T18:00:00.000Z' });
    expect(mockServerEvents.update.mock.calls[0][2]).toMatchObject({ recurrenceSkips: null });
    await patch({ recurrence: { freq: 'weekly', count: 8 } });
    expect(mockServerEvents.update.mock.calls[1][2]).toMatchObject({ recurrenceSkips: null });
    await patch({ title: 'Renamed' });
    expect(mockServerEvents.update.mock.calls[2][2]).not.toHaveProperty('recurrenceSkips');
    await patch({ startsAt: START }); // same instant: nothing moves
    expect(mockServerEvents.update.mock.calls[3][2]).not.toHaveProperty('recurrenceSkips');
  });

  test('without stored cancellations a schedule change writes nothing extra', async () => {
    await patch({ startsAt: '2026-12-02T18:00:00.000Z' });
    expect(mockServerEvents.update.mock.calls[0][2]).not.toHaveProperty('recurrenceSkips');
  });
});
