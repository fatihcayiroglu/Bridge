process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV = 'test';

// Refusal paths of routes/serverEvents.ts that no suite reached: delete of a missing event, RSVP by a non-member or
// for an invisible event, invitations (non-member actor, missing event, blank recipient, repository refusal) and the
// invitation answer (non-member, missing event, declined → not_going broadcast). Each must refuse without writing.
const mockServerEvents = {
  findOne: jest.fn(),
  delete: jest.fn(),
  setRsvp: jest.fn(),
  invite: jest.fn(),
  respondToInvite: jest.fn(),
  countAttendees: jest.fn(),
};
jest.mock('../db/repositories/ServerEventRepository', () => ({ ServerEvents: mockServerEvents }));

const mockMembers = { findOne: jest.fn() };
const mockChannels = { findByIdAndServer: jest.fn() };
const mockSocial = { findBlock: jest.fn(async () => null) };
const mockUsers = {
  findById: jest.fn(async (id: string) => ({ _id: id, id, username: `user-${id}`, tokenVersion: 0 })),
  findByUsername: jest.fn(),
};
jest.mock('../db/repositories', () => ({ Members: mockMembers, Channels: mockChannels, Users: mockUsers, Social: mockSocial }));

const PERMS = { VIEW_CHANNELS: 1 << 0, MANAGE_CHANNELS: 1 << 1, MANAGE_SERVER: 1 << 3, ADMINISTRATOR: 1 << 30 };
jest.mock('../lib/permissions', () => ({
  PERMS,
  resolvePermissions: jest.fn(async () => 1 << 30),
  hasPermission: (perms: number, flag: number) => (perms & (1 << 30)) !== 0 || (perms & flag) !== 0,
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: {
    api: (_req: unknown, _res: unknown, next: () => void) => next(),
    serverEvents: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    write: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  },
}));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import serverEventsRouter from '../routes/serverEvents';

const SID = 'srv-1';
const USER = 'usr-1';
const tok = jwt.sign({ id: USER, v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const emit = jest.fn();
const to = jest.fn(() => ({ emit }));
const app = () => {
  const a = express();
  a.use(express.json());
  a.set('io', { to });
  a.use('/api/servers', serverEventsRouter);
  return a;
};
const event = { id: 'evt-1', server_id: SID, channel_id: null, title: 'Town hall', starts_at: new Date('2026-12-20T18:00:00Z'), status: 'scheduled' };
const send = (method: 'post' | 'patch' | 'delete', path: string, body?: Record<string, unknown>) =>
  request(app())[method](`/api/servers/${SID}/events/evt-1${path}`).set('Authorization', `Bearer ${tok}`).send(body);

beforeEach(() => {
  jest.clearAllMocks();
  mockMembers.findOne.mockResolvedValue({ userId: USER, serverId: SID });
  mockServerEvents.findOne.mockResolvedValue({ ...event });
});

test('DELETE of a missing event is 404 and deletes nothing', async () => {
  mockServerEvents.findOne.mockResolvedValue(null);
  const res = await send('delete', '');
  expect(res.status).toBe(404);
  expect(mockServerEvents.delete).not.toHaveBeenCalled();
});

describe('RSVP', () => {
  test('a non-member is refused before the event is read', async () => {
    mockMembers.findOne.mockResolvedValue(null);
    const res = await send('post', '/rsvp', { status: 'going' });
    expect(res.status).toBe(403);
    expect(mockServerEvents.findOne).not.toHaveBeenCalled();
  });

  test('a missing event is 404 and nothing is written', async () => {
    mockServerEvents.findOne.mockResolvedValue(null);
    const res = await send('post', '/rsvp', { status: 'going' });
    expect(res.status).toBe(404);
    expect(mockServerEvents.setRsvp).not.toHaveBeenCalled();
  });
});

describe('invitations', () => {
  test('an actor who is not a member gets the generic 404', async () => {
    mockMembers.findOne.mockResolvedValue(null);
    const res = await send('post', '/invitations', { username: 'friend' });
    expect(res.status).toBe(404);
    expect(mockServerEvents.invite).not.toHaveBeenCalled();
  });

  test('a missing event gets the generic 404', async () => {
    mockServerEvents.findOne.mockResolvedValue(null);
    const res = await send('post', '/invitations', { username: 'friend' });
    expect(res.status).toBe(404);
    expect(mockUsers.findByUsername).not.toHaveBeenCalled();
  });

  test('a blank recipient is 400 without a user lookup', async () => {
    const res = await send('post', '/invitations', { username: '   ' });
    expect(res.status).toBe(400);
    expect(mockUsers.findByUsername).not.toHaveBeenCalled();
  });

  test('a repository refusal is the generic 404 and broadcasts nothing', async () => {
    mockUsers.findByUsername.mockResolvedValue({ _id: 'usr-2', username: 'friend' });
    mockServerEvents.invite.mockResolvedValue('unavailable');
    const res = await send('post', '/invitations', { username: 'friend' });
    expect(res.status).toBe(404);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('answering an invitation', () => {
  test('a non-member gets the generic 404', async () => {
    mockMembers.findOne.mockResolvedValue(null);
    const res = await send('patch', '/invitations/me', { status: 'accepted' });
    expect(res.status).toBe(404);
    expect(mockServerEvents.respondToInvite).not.toHaveBeenCalled();
  });

  test('a missing event gets the generic 404', async () => {
    mockServerEvents.findOne.mockResolvedValue(null);
    const res = await send('patch', '/invitations/me', { status: 'accepted' });
    expect(res.status).toBe(404);
    expect(mockServerEvents.respondToInvite).not.toHaveBeenCalled();
  });

  test('declining is broadcast as not_going with the new count', async () => {
    mockServerEvents.respondToInvite.mockResolvedValue(true);
    mockServerEvents.countAttendees.mockResolvedValue(3);
    const res = await send('patch', '/invitations/me', { status: 'declined' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'declined' });
    expect(to).toHaveBeenCalledWith(`server:${SID}`);
    expect(emit).toHaveBeenCalledWith('server:event:rsvp', { eventId: 'evt-1', userId: USER, status: 'not_going', count: 3 });
  });
});
