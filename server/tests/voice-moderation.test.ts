// server/tests/voice-moderation.test.ts — moderators mute or remove someone in a call (directive 13).
process.env.JWT_SECRET = 'voice-moderation-secretxxxxxxxxxx';
process.env.NODE_ENV = 'test';

const repos = {
  Auth: { insertAuditLog: jest.fn() },
  Users: { findById: jest.fn() },
  Members: { findOne: jest.fn() },
  Servers: { findById: jest.fn() },
  Channels: { findById: jest.fn() },
  Messages: {}, Roles: {}, ChannelPermissions: {}, MessageReports: {}, Threads: {},
};
const actOn = jest.fn();
const effectivePerms = jest.fn();
const evictVoice = jest.fn();
const revokePublishing = jest.fn();
const setMuted = jest.fn();
const emitted: Array<[string, string, unknown]> = [];

jest.mock('../db/repositories', () => repos);
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, res: any, next: () => void) => {
    try { req.user = require('jsonwebtoken').verify(String(req.headers.authorization).slice(7), 'voice-moderation-secretxxxxxxxxxx'); next(); }
    catch { res.status(401).json({ error: 'No token' }); }
  },
}));
jest.mock('../routes/roles', () => {
  const actual = jest.requireActual('../lib/permissions');
  return { PERMS: actual.PERMS, hasPermission: actual.hasPermission, getMemberPerms: jest.fn(), canActOn: (...a: unknown[]) => actOn(...a) };
});
jest.mock('../lib/permissions', () => ({ ...jest.requireActual('../lib/permissions'), resolvePermissions: (...a: unknown[]) => effectivePerms(...a) }));
jest.mock('../lib/liveMembership', () => ({
  evictUserFromServerRooms: jest.fn(), evictSocketsWithoutChannelAccessBestEffort: jest.fn(),
  evictVoiceEverywhere: (...a: unknown[]) => evictVoice(...a), revokeVoicePublishingEverywhere: (...a: unknown[]) => revokePublishing(...a),
}));
jest.mock('../lib/voiceModeration', () => ({ setServerMuted: (...a: unknown[]) => setMuted(...a) }));
jest.mock('../middleware/rateLimit', () => ({ limits: { moderation: () => (_q: unknown, _s: unknown, next: () => void) => next() } }));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { PERMS } from '../lib/permissions';
import router from '../routes/moderation';

const app = express();
app.use(express.json());
app.set('io', { to: (room: string) => ({ emit: (e: string, d: unknown) => emitted.push([room, e, d]) }) });
app.use('/api/servers/:serverId', router);
const auth = (id = 'mod') => `Bearer ${jwt.sign({ id, username: id }, 'voice-moderation-secretxxxxxxxxxx')}`;
const url = (what: string, user = 'tess', channel = 'vc1') => `/api/servers/s1/voice/${channel}/members/${user}/${what}`;

beforeEach(() => {
  jest.clearAllMocks();
  emitted.length = 0;
  repos.Channels.findById.mockResolvedValue({ _id: 'vc1', serverId: 's1', type: 'voice' });
  repos.Servers.findById.mockResolvedValue({ _id: 's1', ownerId: 'owner' });
  repos.Members.findOne.mockResolvedValue({ userId: 'tess' });
  repos.Users.findById.mockResolvedValue({ _id: 'tess', username: 'tess' });
  actOn.mockResolvedValue(true);
  effectivePerms.mockResolvedValue(PERMS.VIEW_CHANNELS | PERMS.CONNECT | PERMS.MUTE_MEMBERS | PERMS.MOVE_MEMBERS);
  setMuted.mockResolvedValue(undefined);
});

describe('call moderation', () => {
  it('a mute is kept, closes the microphone everywhere, tells the room and is audited', async () => {
    const res = await request(app).post(url('mute')).set('Authorization', auth()).send({});
    expect(res.status).toBe(200);
    expect(setMuted).toHaveBeenCalledWith('vc1', 'tess', true);
    expect(revokePublishing).toHaveBeenCalledWith(expect.anything(), 'tess', 'vc1');
    expect(emitted).toEqual([['voice:vc1', 'voice:server-muted', { channelId: 'vc1', userId: 'tess', muted: true }]]);
    expect(repos.Auth.insertAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'voice_mute', targetId: 'tess' }));
  });

  it('unmuting lifts it and closes nothing', async () => {
    const res = await request(app).post(url('mute')).set('Authorization', auth()).send({ muted: false });
    expect(res.status).toBe(200);
    expect(setMuted).toHaveBeenCalledWith('vc1', 'tess', false);
    expect(revokePublishing).not.toHaveBeenCalled();
  });

  it('removing ends the voice session there and is audited', async () => {
    expect((await request(app).post(url('remove')).set('Authorization', auth())).status).toBe(200);
    expect(evictVoice).toHaveBeenCalledWith(expect.anything(), 'tess', ['vc1']);
    expect(repos.Auth.insertAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'voice_remove' }));
  });

  it('needs the permission in that channel: mute needs MUTE_MEMBERS, removal MOVE_MEMBERS', async () => {
    effectivePerms.mockResolvedValue(PERMS.VIEW_CHANNELS | PERMS.CONNECT | PERMS.MOVE_MEMBERS);
    expect((await request(app).post(url('mute')).set('Authorization', auth())).status).toBe(403);
    effectivePerms.mockResolvedValue(PERMS.VIEW_CHANNELS | PERMS.CONNECT | PERMS.MUTE_MEMBERS);
    expect((await request(app).post(url('remove')).set('Authorization', auth())).status).toBe(403);
    expect(effectivePerms).toHaveBeenCalledWith('mod', 's1', 'vc1');
    expect(setMuted).not.toHaveBeenCalled();
    expect(evictVoice).not.toHaveBeenCalled();
  });

  it('never acts on oneself, the owner, someone who outranks, a non-member, or outside a voice channel', async () => {
    expect((await request(app).post(url('mute', 'mod')).set('Authorization', auth())).status).toBe(400);
    expect((await request(app).post(url('mute', 'owner')).set('Authorization', auth())).status).toBe(403);
    actOn.mockResolvedValueOnce(false);
    expect((await request(app).post(url('remove')).set('Authorization', auth())).status).toBe(403);
    repos.Members.findOne.mockResolvedValueOnce(null);
    expect((await request(app).post(url('mute')).set('Authorization', auth())).status).toBe(404);
    repos.Channels.findById.mockResolvedValueOnce({ _id: 'tx', serverId: 's1', type: 'text' });
    expect((await request(app).post(url('mute', 'tess', 'tx')).set('Authorization', auth())).status).toBe(404);
    repos.Channels.findById.mockResolvedValueOnce({ _id: 'vc9', serverId: 'other', type: 'voice' });
    expect((await request(app).post(url('mute', 'tess', 'vc9')).set('Authorization', auth())).status).toBe(404);
    expect(setMuted).not.toHaveBeenCalled();
    expect(evictVoice).not.toHaveBeenCalled();
  });

  it('says so when the mute cannot be kept, and closes nothing', async () => {
    setMuted.mockRejectedValueOnce(new Error('redis down'));
    const res = await request(app).post(url('mute')).set('Authorization', auth());
    expect(res.status).toBe(503);
    expect(revokePublishing).not.toHaveBeenCalled();
  });
});
