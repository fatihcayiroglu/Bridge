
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
  invite: jest.fn(),
  respondToInvite: jest.fn(),
};
jest.mock('../db/repositories/ServerEventRepository', () => ({ ServerEvents: mockServerEvents }));

const mockMembers = { findOne: jest.fn(), findByUser: jest.fn() };
const mockChannels = { findByIdAndServer: jest.fn() };
const mockFindBlock = jest.fn();
const mockUsers = {
  findById: jest.fn(async (id: string) => ({ _id: id, id, username: `user-${id}`, tokenVersion: 0 })),
  findByUsername: jest.fn(),
};
jest.mock('../db/repositories', () => ({
  Members: mockMembers, Channels: mockChannels, Users: mockUsers, Social: { findBlock: mockFindBlock },
}));

const PERMS = {
  VIEW_CHANNELS: 1 << 0,
  MANAGE_CHANNELS: 1 << 1,
  MANAGE_SERVER: 1 << 3,
  ADMINISTRATOR: 1 << 30,
};
const mockTo = jest.fn();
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


// X-P10-C permission-aware discovery: upcoming events across the caller's own communities.
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import serverEventsRouter from '../routes/serverEvents';

const USER = 'usr-1';
const tok = (userId: string) => jwt.sign({ id: userId, v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const app = () => { const a = express(); a.use(express.json()); a.set('io', { to: mockTo }); a.use('/api/servers', serverEventsRouter); return a; };
const get = (q = '') => request(app()).get(`/api/servers/events/upcoming${q}`).set('Authorization', `Bearer ${tok(USER)}`);
const ev = (id: string, sid: string, startsAt: string, channel: string | null = null) => ({ id, server_id: sid, title: id, channel_id: channel, starts_at: startsAt, status: 'scheduled' });

beforeEach(() => {
  jest.clearAllMocks();
  mockMembers.findByUser.mockResolvedValue([{ serverId: 'A' }, { serverId: 'B' }, { serverId: 'A' }]);
  mockServerEvents.findReferencedChannelIds.mockImplementation(async (sid: string) => (sid === 'A' ? ['a-public', 'a-private'] : []));
  mockChannels.findByIdAndServer.mockImplementation(async (cid: string, sid: string) => ({ _id: cid, serverId: sid }));
  mockResolvePermissions.mockImplementation(async (_u: string, _s: string, cid: string | null) => (cid === 'a-private' ? 0 : PERMS.VIEW_CHANNELS));
  mockServerEvents.findByServer.mockImplementation(async (sid: string) => ({
    events: sid === 'A'
      ? [ev('a2', 'A', '2026-12-03T10:00:00Z', 'a-public'), ev('a1', 'A', '2026-12-01T10:00:00Z')]
      : [ev('b1', 'B', '2026-12-02T10:00:00Z')],
    total: 0,
  }));
});

describe('event invitations', () => {
  const path = '/api/servers/A/events/e/invitations';
  const postInvite = (username: string) => request(app()).post(path).set('Authorization', `Bearer ${tok(USER)}`).send({ username });
  const respond = (user: string, status: string) => request(app()).patch(`${path}/me`).set('Authorization', `Bearer ${tok(user)}`).send({ status });
  const emit = jest.fn();

  beforeEach(() => {
    mockMembers.findOne.mockImplementation(async (userId: string, sid: string) => ({ userId, serverId: sid }));
    mockServerEvents.findOne.mockResolvedValue(ev('e', 'A', '2027-01-01T00:00:00Z', 'ch'));
    mockUsers.findByUsername.mockResolvedValue({ _id: 'recipient' });
    mockFindBlock.mockResolvedValue(null);
    mockResolvePermissions.mockImplementation(async (user: string) => user === USER
      ? PERMS.VIEW_CHANNELS | PERMS.MANAGE_CHANNELS : PERMS.VIEW_CHANNELS);
    emit.mockClear();
    mockTo.mockReturnValue({ emit });
  });

  test('manager creates one invitation and only the target receives a metadata-free refresh', async () => {
    mockServerEvents.invite.mockResolvedValueOnce('created').mockResolvedValueOnce('exists');
    expect((await postInvite(' recipient ')).status).toBe(201);
    expect((await postInvite('recipient')).body).toEqual({ created: false });
    expect(mockUsers.findByUsername).toHaveBeenCalledWith('recipient');
    expect(mockServerEvents.invite).toHaveBeenCalledWith(expect.objectContaining({ id: 'e', server_id: 'A' }), 'recipient');
    expect(mockTo.mock.calls).toEqual([['user:recipient']]);
    expect(emit.mock.calls).toEqual([['server:event:invitation']]);
  });

  test('recipient existence, membership and private view failures are indistinguishable', async () => {
    mockResolvePermissions.mockImplementation(async (user: string) => user === USER
      ? PERMS.VIEW_CHANNELS | PERMS.MANAGE_CHANNELS : 0);
    const hidden = await postInvite('hidden');
    mockUsers.findByUsername.mockResolvedValueOnce(null);
    const missing = await postInvite('missing');
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(hidden.body).toEqual(missing.body);
    expect(mockServerEvents.invite).not.toHaveBeenCalled();
    expect(mockTo).not.toHaveBeenCalled();
  });

  test('a recipient blocking the sender suppresses the invitation and refresh', async () => {
    mockFindBlock.mockResolvedValueOnce(null).mockResolvedValueOnce({ blockerId: 'recipient' });
    expect((await postInvite('recipient')).status).toBe(404);
    expect(mockServerEvents.invite).not.toHaveBeenCalled();
    expect(mockTo).not.toHaveBeenCalled();
  });

  test('response is addressed to the authenticated recipient and scoped to the event channel', async () => {
    mockServerEvents.respondToInvite.mockImplementation(async (_row, userId) => userId === 'recipient');
    mockServerEvents.countAttendees.mockResolvedValue(1);
    expect((await respond('another-member', 'declined')).status).toBe(404);
    expect((await respond('recipient', 'accepted')).body).toEqual({ ok: true, status: 'accepted' });
    expect(mockServerEvents.respondToInvite).toHaveBeenCalledWith(expect.objectContaining({ server_id: 'A' }), 'recipient', 'accepted');
    expect(mockTo.mock.calls).toEqual([['channel:ch']]);
    expect(emit).toHaveBeenCalledWith('server:event:rsvp', { eventId: 'e', userId: 'recipient', status: 'going', count: 1 });
  });
});

describe('GET /servers/events/upcoming', () => {
  test('the merge and limit use the next occurrence without changing the series anchor', async () => {
    mockServerEvents.findByServer.mockImplementation(async (sid: string) => ({
      events: sid === 'A'
        ? [{ ...ev('series', 'A', '2026-11-03T10:00:00Z'), next_occurrence_at: '2026-12-03T10:00:00Z' }]
        : [ev('sooner', 'B', '2026-12-02T10:00:00Z')],
      total: 1,
    }));
    const res = await get('?limit=2');
    expect(res.status).toBe(200);
    expect(res.body.events.map((e: { id: string }) => e.id)).toEqual(['sooner', 'series']);
    expect(res.body.events[1].starts_at).toBe('2026-11-03T10:00:00Z');
    expect(res.body.events[1].next_occurrence_at).toBe('2026-12-03T10:00:00Z');
  });

  test('merges the caller\'s own communities soonest-first, each filtered by its own visibility rule', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.events.map((e: { id: string }) => e.id)).toEqual(['a1', 'b1', 'a2']);
    expect(res.body.truncatedServers).toBe(false);
    // every community is asked only for 'upcoming' with ITS visible channel list; duplicates are scanned once
    expect(mockServerEvents.findByServer).toHaveBeenCalledTimes(2);
    expect(mockServerEvents.findByServer).toHaveBeenCalledWith('A', USER, 'upcoming', 20, 0, ['a-public']);
    expect(mockServerEvents.findByServer).toHaveBeenCalledWith('B', USER, 'upcoming', 20, 0, []);
  });

  test('only communities from the caller\'s own memberships are read', async () => {
    mockMembers.findByUser.mockResolvedValue([]);
    const res = await get();
    expect(res.body.events).toEqual([]);
    expect(mockServerEvents.findByServer).not.toHaveBeenCalled();
    expect(mockMembers.findByUser).toHaveBeenCalledWith(USER);
  });

  test('limit is applied to the merged list and validated', async () => {
    expect((await get('?limit=2')).body.events.map((e: { id: string }) => e.id)).toEqual(['a1', 'b1']);
    expect((await get('?limit=0')).status).toBe(400);
    expect((await get('?limit=x')).status).toBe(400);
    expect((await get('?limit=999')).body.events.length).toBe(3);
  });

  test('membership scans are bounded and the response says when it was truncated', async () => {
    mockMembers.findByUser.mockResolvedValue(Array.from({ length: 101 }, (_, i) => ({ serverId: `S${i}` })));
    mockServerEvents.findByServer.mockResolvedValue({ events: [], total: 0 });
    const res = await get();
    expect(res.body.truncatedServers).toBe(true);
    expect(mockServerEvents.findByServer).toHaveBeenCalledTimes(100);
  });

  test('requires authentication', async () => {
    expect((await request(app()).get('/api/servers/events/upcoming')).status).toBe(401);
  });
});
