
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


// X-P10-C — iCalendar export: route visibility rules and RFC 5545 encoding.
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import serverEventsRouter from '../routes/serverEvents';
import { calendarHost, escapeText, eventToICalendar, foldLine, utcStamp } from '../lib/icalendar';

const SID = 'srv-1';
const EID = 'evt-1';
const USER = 'usr-1';
const tok = (userId: string) => jwt.sign({ id: userId, v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/servers', serverEventsRouter);
  return app;
}
const event = (o: Record<string, unknown> = {}) => ({
  id: EID, server_id: SID, creator_id: USER, title: 'Turnuva; final, canlı', description: 'Satır 1\nSatır 2',
  location: 'Ses: Lobi', channel_id: 'ch-1', starts_at: '2026-12-01T18:30:00.000Z', ends_at: '2026-12-01T20:00:00.000Z',
  status: 'scheduled', updated_at: '2026-11-24T10:00:00.000Z', creator_username: 'secret-creator', ...o,
});
const get = () => request(buildApp()).get(`/api/servers/${SID}/events/${EID}/ics`).set('Authorization', `Bearer ${tok(USER)}`);

beforeEach(() => {
  jest.clearAllMocks();
  mockMembers.findOne.mockResolvedValue({ userId: USER, serverId: SID, roles: [] });
  mockChannels.findByIdAndServer.mockResolvedValue({ _id: 'ch-1', serverId: SID });
  mockResolvePermissions.mockResolvedValue(PERMS.VIEW_CHANNELS);
  mockServerEvents.findOne.mockResolvedValue(event());
});

describe('GET /servers/:sid/events/:eid/ics', () => {
  test('monthly dates include each anchored month-end through a leap year', async () => {
    mockServerEvents.findOne.mockResolvedValue(event({
      starts_at: '2028-01-31T09:30:00.000Z', ends_at: '2028-01-31T10:30:00.000Z',
      recurrence_freq: 'monthly', recurrence_count: 6,
    }));
    const res = await get();
    expect(res.status).toBe(200);
    const unfolded = res.text.replace(/\r\n /g, '');
    expect(unfolded).toContain('DTSTART:20280131T093000Z\r\n');
    expect(unfolded).toContain('RDATE:20280229T093000Z,20280331T093000Z,20280430T093000Z,20280531T093000Z,20280630T093000Z\r\n');
    expect(unfolded).not.toContain('RRULE:');
    expect(res.text.split('\r\n').every((line: string) => Buffer.byteLength(line) <= 75)).toBe(true);
  });

  test('a member who can see the channel gets a valid calendar file with only public event fields', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename="event.ics"');
    expect(res.headers['cache-control']).toBe('private, no-store');
    const text = res.text;
    expect(text.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(text).toContain('DTSTART:20261201T183000Z\r\n');
    expect(text).toContain('DTEND:20261201T200000Z\r\n');
    expect(text).toContain('SUMMARY:Turnuva\\; final\\, canlı\r\n');
    expect(text).toContain('DESCRIPTION:Satır 1\\nSatır 2\r\n');
    expect(text).toContain('STATUS:CONFIRMED');
    expect(text).not.toContain('secret-creator');
    expect(text).not.toMatch(/ATTENDEE|ORGANIZER/);
    expect(mockServerEvents.findOne).toHaveBeenCalledWith(EID, SID);
  });

  test('non-members get 403; missing events and events in channels the member cannot see are both 404', async () => {
    mockMembers.findOne.mockResolvedValueOnce(null);
    expect((await get()).status).toBe(403);
    mockServerEvents.findOne.mockResolvedValueOnce(null);
    expect((await get()).status).toBe(404);
    mockResolvePermissions.mockResolvedValue(0);
    const hidden = await get();
    expect(hidden.status).toBe(404);
    expect(hidden.text).not.toContain('Turnuva');
  });

  test('requires authentication', async () => {
    expect((await request(buildApp()).get(`/api/servers/${SID}/events/${EID}/ics`)).status).toBe(401);
  });
});

describe('iCalendar encoding (RFC 5545)', () => {
  const now = new Date('2026-11-24T12:00:00Z');
  test('escapes TEXT and drops control characters', () => {
    expect(escapeText('a\\b;c,d\r\ne\rf\ng\u0007h')).toBe('a\\\\b\\;c\\,d\\ne\\nf\\ngh');
  });
  test('folds at 75 octets without splitting a UTF-8 character', () => {
    const line = 'SUMMARY:' + 'ğ'.repeat(60);
    const folded = foldLine(line);
    for (const part of folded.split('\r\n')) expect(Buffer.byteLength(part, 'utf8')).toBeLessThanOrEqual(75);
    expect(folded.split('\r\n').slice(1).every((p) => p.startsWith(' '))).toBe(true);
    expect(folded.replace(/\r\n /g, '')).toBe(line);
    expect(foldLine('SHORT')).toBe('SHORT');
  });
  test('optional fields, cancelled status and an unsafe host', () => {
    const text = eventToICalendar({ id: 'e1', title: 'T', starts_at: new Date('2026-12-01T00:00:00Z'), status: 'cancelled' }, { host: 'evil host\r\n', now });
    expect(text).toContain('UID:e1@bridge.invalid');
    expect(text).toContain('STATUS:CANCELLED');
    expect(text).toContain('DTSTAMP:20261124T120000Z');
    expect(text).not.toMatch(/DTEND|DESCRIPTION|LOCATION|LAST-MODIFIED/);
    expect(eventToICalendar({ id: 'e2', title: 'T', starts_at: '2026-12-01T00:00:00Z' }, { host: 'chat.example.org', now })).toContain('UID:e2@chat.example.org');
  });
  test('invalid dates are refused', () => {
    expect(() => utcStamp('not a date')).toThrow(RangeError);
  });
  test('the UID host comes from configuration, never from the request', () => {
    expect(calendarHost({ INSTANCE_URL: 'https://chat.example.org/x' } as NodeJS.ProcessEnv)).toBe('chat.example.org');
    expect(calendarHost({ INSTANCE_URL: 'not a url', BASE_URL: 'https://b.example' } as NodeJS.ProcessEnv)).toBe('b.example');
    expect(calendarHost({} as NodeJS.ProcessEnv)).toBe('bridge.invalid');
  });
});
