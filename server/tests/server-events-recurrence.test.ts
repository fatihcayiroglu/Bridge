
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV = 'test';

const mockServerEvents = {
  findByServer: jest.fn(),
  findReferencedChannelIds: jest.fn(),
  findOne: jest.fn(),
  exists: jest.fn(),
  findRsvpList: jest.fn(),
  findMyRsvp: jest.fn(),
  upsertRsvp: jest.fn(),
  deleteRsvp: jest.fn(),
  countAttendees: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  delete: jest.fn(),
};
jest.mock('../db/repositories/ServerEventRepository', () => ({ ServerEvents: mockServerEvents }));

const mockMembers = { findOne: jest.fn() };
const mockChannels = { findByIdAndServer: jest.fn() };
const mockUsers = {
  findById: jest.fn(async (id: string) => ({ _id: id, id, username: `user-${id}`, tokenVersion: 0 })),
};
jest.mock('../db/repositories', () => ({
  Members: mockMembers, Channels: mockChannels, Users: mockUsers,
}));

const PERMS = {
  VIEW_CHANNELS: 1 << 0,
  MANAGE_CHANNELS: 1 << 1,
  MANAGE_SERVER: 1 << 3,
  ADMINISTRATOR: 1 << 30,
};
const mockResolvePermissions = jest.fn();
jest.mock('../lib/permissions', () => ({
  PERMS,
  resolvePermissions: (...a: unknown[]) => mockResolvePermissions(...a),
  hasPermission: (perms: number, flag: number) =>
    (perms & (1 << 30)) !== 0 || (perms & flag) !== 0,
}));

jest.mock('../middleware/rateLimit', () => ({
  limits: {
    api: (_req: unknown, _res: unknown, next: () => void) => next(),
    serverEvents: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    write: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  },
}));
jest.mock('../lib/security', () => ({
  isSafeUrl: (url: string) => url.startsWith('https://') || url.startsWith('http://'),
}));
jest.mock('../lib/logger', () => ({
  __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));


// X-P10-C event recurrence: rule helper, route validation and calendar export.
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import serverEventsRouter from '../routes/serverEvents';
import {
  LAST_OCCURRENCE_SQL, isRecurrence, nextOccurrence, occurrenceStart, rowRecurrence, rrule,
} from '../lib/eventRecurrence';
import { eventToICalendar } from '../lib/icalendar';

const SID = 'srv-1';
const USER = 'usr-1';
const tok = (userId: string) => jwt.sign({ id: userId, v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const app = () => { const a = express(); a.use(express.json()); a.use('/api/servers', serverEventsRouter); return a; };
const base = { title: 'Weekly sync', startsAt: '2026-12-01T18:00:00.000Z' };
const post = (body: Record<string, unknown>) => request(app()).post(`/api/servers/${SID}/events`).set('Authorization', `Bearer ${tok(USER)}`).send(body);
const patch = (body: Record<string, unknown>) => request(app()).patch(`/api/servers/${SID}/events/evt-1`).set('Authorization', `Bearer ${tok(USER)}`).send(body);
const existing = { id: 'evt-1', server_id: SID, channel_id: null, title: 'T', starts_at: '2026-12-01T18:00:00.000Z', ends_at: null, status: 'scheduled' };

beforeEach(() => {
  jest.clearAllMocks();
  mockMembers.findOne.mockResolvedValue({ userId: USER, serverId: SID });
  mockResolvePermissions.mockResolvedValue(PERMS.MANAGE_SERVER | PERMS.VIEW_CHANNELS);
  mockServerEvents.create.mockImplementation(async (input: Record<string, unknown>) => ({ id: 'new', ...input }));
  mockServerEvents.findOne.mockResolvedValue(existing);
  mockServerEvents.update.mockImplementation(async (_e: string, _s: string, fields: Record<string, unknown>) => ({ ...existing, ...fields }));
});

describe('recurrence rule helper', () => {
  test('accepts only daily/weekly/monthly with 2..52 occurrences', () => {
    expect(isRecurrence({ freq: 'weekly', count: 6 })).toBe(true);
    for (const bad of [null, {}, { freq: 'yearly', count: 3 }, { freq: 'daily', count: 1 }, { freq: 'daily', count: 53 }, { freq: 'daily', count: 2.5 }, { freq: 'daily' }]) {
      expect(isRecurrence(bad)).toBe(false);
    }
    expect(rowRecurrence({ recurrence_freq: 'monthly', recurrence_count: '3' })).toEqual({ freq: 'monthly', count: 3 });
    expect(rowRecurrence({ recurrence_freq: null, recurrence_count: null })).toBeNull();
    expect(rowRecurrence({ recurrence_freq: 'weekly', recurrence_count: null })).toBeNull();
  });

  test('occurrences: fixed day/week steps; month steps clamp to month end like PostgreSQL', () => {
    const start = new Date('2026-01-31T09:30:00.000Z');
    expect(occurrenceStart(start, 'daily', 3).toISOString()).toBe('2026-02-03T09:30:00.000Z');
    expect(occurrenceStart(start, 'weekly', 2).toISOString()).toBe('2026-02-14T09:30:00.000Z');
    expect(occurrenceStart(start, 'monthly', 1).toISOString()).toBe('2026-02-28T09:30:00.000Z');
    expect(occurrenceStart(new Date('2027-01-31T00:00:00Z'), 'monthly', 13).toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(occurrenceStart(new Date('2026-11-30T00:00:00Z'), 'monthly', 3).toISOString()).toBe('2027-02-28T00:00:00.000Z');
    expect(occurrenceStart(start, 'monthly', 0).toISOString()).toBe(start.toISOString());
  });

  test('next occurrence for one-offs, running series and finished series', () => {
    const start = new Date('2026-12-01T18:00:00Z');
    expect(nextOccurrence(start, null, new Date('2026-11-30T00:00:00Z'))).toEqual(start);
    expect(nextOccurrence(start, null, new Date('2026-12-02T00:00:00Z'))).toBeNull();
    const weekly = { freq: 'weekly' as const, count: 4 };
    expect(nextOccurrence(start, weekly, new Date('2026-12-09T00:00:00Z'))!.toISOString()).toBe('2026-12-15T18:00:00.000Z');
    expect(nextOccurrence(start, weekly, new Date('2026-12-22T18:00:00Z'))!.toISOString()).toBe('2026-12-22T18:00:00.000Z');
    expect(nextOccurrence(start, weekly, new Date('2026-12-23T00:00:00Z'))).toBeNull();
  });

  test('RRULE value and the SQL for the last occurrence', () => {
    expect(rrule({ freq: 'weekly', count: 6 })).toBe('FREQ=WEEKLY;COUNT=6');
    expect(LAST_OCCURRENCE_SQL).toContain("(e.starts_at AT TIME ZONE 'UTC') + (COALESCE(e.recurrence_count, 1) - 1)");
    expect(LAST_OCCURRENCE_SQL).toContain("WHEN 'daily' THEN interval '1 day'");
    expect(LAST_OCCURRENCE_SQL).toContain("WHEN 'monthly' THEN interval '1 month'");
  });
});

describe('calendar export of a recurring event', () => {
  const now = new Date('2026-11-25T00:00:00Z');
  test('exports weekly RRULE and monthly RDATE only for valid stored rules', () => {
    const baseEvent = { id: 'e', title: 'T', starts_at: '2026-12-01T18:00:00Z', recurrence_count: 3 };
    const options = { host: 'h', now };
    const monthly = eventToICalendar({ ...baseEvent, recurrence_freq: 'monthly' }, options);
    expect(monthly).toContain('RDATE:20270101T180000Z,20270201T180000Z\r\n');
    const weekly = eventToICalendar({ ...baseEvent, recurrence_freq: 'weekly' }, options);
    expect(weekly).toContain('RRULE:FREQ=WEEKLY;COUNT=3\r\n');
    const one = eventToICalendar({ id: 'e', title: 'T', starts_at: '2026-12-01T18:00:00Z' }, { host: 'h', now });
    expect(one).not.toContain('RRULE');
    const half = eventToICalendar({ id: 'e', title: 'T', starts_at: '2026-12-01T18:00:00Z', recurrence_freq: 'weekly', recurrence_count: null }, { host: 'h', now });
    expect(half).not.toContain('RRULE');
  });
});

describe('POST /servers/:sid/events with recurrence', () => {
  test('a valid rule is stored as its two columns', async () => {
    const res = await post({ ...base, recurrence: { freq: 'weekly', count: 6 } });
    expect(res.status).toBe(201);
    expect(mockServerEvents.create).toHaveBeenCalledWith(expect.objectContaining({ recurrenceFreq: 'weekly', recurrenceCount: 6 }));
  });

  test('absent or null means a one-off event', async () => {
    await post(base);
    await post({ ...base, recurrence: null });
    expect(mockServerEvents.create).toHaveBeenCalledTimes(2);
    for (const call of mockServerEvents.create.mock.calls) {
      expect(call[0]).toMatchObject({ recurrenceFreq: null, recurrenceCount: null });
    }
  });

  test.each([
    [{ freq: 'yearly', count: 3 }], [{ freq: 'daily', count: 1 }], [{ freq: 'daily', count: 53 }], [{ freq: 'daily', count: 2.5 }],
    [{ freq: 'weekly', count: '6' }], [{ freq: 'weekly', count: 6, until: 'x' }], [['weekly', 6]], ['weekly'], [{}],
  ])('refuses %j and stores nothing', async (recurrence) => {
    const res = await post({ ...base, recurrence });
    expect(res.status).toBe(400);
    expect(mockServerEvents.create).not.toHaveBeenCalled();
  });
});

describe('PATCH /servers/:sid/events/:eid with recurrence', () => {
  test('sets both columns, clears both with null, and leaves them alone when absent', async () => {
    await patch({ recurrence: { freq: 'monthly', count: 12 } });
    expect(mockServerEvents.update.mock.calls[0][2]).toMatchObject({ recurrenceFreq: 'monthly', recurrenceCount: 12 });
    expect(mockServerEvents.update.mock.calls[0][2]).not.toHaveProperty('recurrence');
    await patch({ recurrence: null });
    expect(mockServerEvents.update.mock.calls[1][2]).toMatchObject({ recurrenceFreq: null, recurrenceCount: null });
    await patch({ title: 'Renamed' });
    expect(mockServerEvents.update.mock.calls[2][2]).not.toHaveProperty('recurrenceFreq');
    expect(mockServerEvents.update.mock.calls[2][2]).not.toHaveProperty('recurrenceCount');
  });

  test('an invalid rule is refused before any write', async () => {
    const res = await patch({ recurrence: { freq: 'hourly', count: 3 } });
    expect(res.status).toBe(400);
    expect(mockServerEvents.update).not.toHaveBeenCalled();
  });
});
