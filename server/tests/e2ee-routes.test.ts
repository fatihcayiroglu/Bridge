// What the delivery of encrypted conversations takes, from whom, and what it answers otherwise. The database is
// pretended here; the same routes run against a real PostgreSQL in pg-integration/e2ee-delivery.pgtest.ts.
import express from 'express';
import request from 'supertest';

const mockUser: { id: string; sid?: string } = { id: 'ada', sid: 'sid-1' };
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { ...mockUser }; next(); },
}));
const mockPass = () => (_q: unknown, _s: unknown, next: () => void) => next();
jest.mock('../middleware/rateLimit', () => ({ limits: new Proxy({}, { get: () => mockPass }) }));
const mockBlocked = jest.fn(async (_a: string, _b: string) => false);
jest.mock('../lib/dmAccessPolicy', () => ({ isDmBlocked: (a: string, b: string) => mockBlocked(a, b) }));
const mockPush = jest.fn();
jest.mock('../lib/dmPush', () => ({ deliverDmPushBatched: (...all: unknown[]) => mockPush(...all) }));
const mockError = jest.fn();
jest.mock('../lib/logger', () => ({ __esModule: true, default: { error: (...all: unknown[]) => mockError(...all), warn: jest.fn(), info: jest.fn() } }));

const mockE2ee = {
  isDeviceOf: jest.fn(), registerDevice: jest.fn(), countPackages: jest.fn(), listInvitations: jest.fn(), removeInvitation: jest.fn(),
  findState: jest.fn(), listDevices: jest.fn(), takePackages: jest.fn(), listLog: jest.fn(), append: jest.fn(),
  keepFile: jest.fn(), findFile: jest.fn(), removeFile: jest.fn(), removeBefore: jest.fn(),
};
const mockDms = { findConversation: jest.fn(), touchConversation: jest.fn() };
const mockGroups = { findMember: jest.fn(), findMembers: jest.fn(), findById: jest.fn(), update: jest.fn() };
const mockUsers = { findById: jest.fn() };
jest.mock('../db/repositories', () => ({ E2ee: mockE2ee, Dms: mockDms, GroupDms: mockGroups, Users: mockUsers }));

import router from '../routes/e2ee';
import { announce, E2EE_LOG_KEPT_MS, startE2eeRetention, stopE2eeRetention } from '../lib/e2eeDelivery';

const DEVICE = 'd'.repeat(32);
const OTHER = 'e'.repeat(32);
const GROUP = 'a'.repeat(32);
const FILE = 'f'.repeat(32);
const seal = (text: string) => Buffer.from(text).toString('base64');
const emitted: Array<[string, string, unknown]> = [];
const io = { to: (room: string) => ({ emit: (event: string, data: unknown) => emitted.push([room, event, data]) }) };
const app = express();
app.set('io', io);
app.use(express.json(), router);

type Method = 'get' | 'put' | 'post' | 'delete';
const ask = (method: Method, path: string, body?: object, device: string | null = DEVICE) => {
  const req = request(app)[method](path);
  if (device) req.set('X-Bridge-Device', device);
  return req.send(body);
};
const sealedFile = (path: string, bytes: Buffer) =>
  request(app).post(path).set('X-Bridge-Device', DEVICE).set('Content-Type', 'application/octet-stream').send(bytes);
const message = { group: GROUP, epoch: 3, id: 'm1', bytes: seal('sealed'), change: null };
const change = (more: object) => ({ ...message, change: { welcome: seal('w'), devices: [OTHER], ...more } });

beforeEach(() => {
  jest.resetAllMocks();
  emitted.length = 0;
  Object.assign(mockUser, { id: 'ada', sid: 'sid-1' });
  mockE2ee.isDeviceOf.mockResolvedValue(true);
  mockE2ee.registerDevice.mockResolvedValue(true);
  mockE2ee.countPackages.mockResolvedValue(4);
  mockE2ee.listDevices.mockResolvedValue([{ id: DEVICE, userId: 'ada', client: 'bridge/linux', createdAt: 1 }, { id: OTHER, userId: 'bob', client: 'bridge/windows', createdAt: 2 }]);
  mockE2ee.findState.mockResolvedValue({ group: GROUP, epoch: 3, head: 7, since: 1 });
  mockE2ee.append.mockResolvedValue({ status: 'ok', position: 8, duplicate: false });
  mockE2ee.keepFile.mockResolvedValue('ok');
  mockE2ee.removeBefore.mockResolvedValue(undefined);
  mockDms.findConversation.mockImplementation(async (id: string) => (id === 'dm' ? { participants: ['ada', 'bob'] } : null));
  mockGroups.findMember.mockImplementation(async (id: string) => (id === 'room' ? { userId: 'ada' } : null));
  mockGroups.findMembers.mockResolvedValue([{ userId: 'ada' }, { userId: 'bob' }, { userId: 'cem' }]);
  mockGroups.findById.mockResolvedValue({ name: 'Bahçe' });
  mockUsers.findById.mockResolvedValue({ displayName: 'Ada', username: 'ada' });
  mockBlocked.mockResolvedValue(false);
});

describe('registering a device', () => {
  const put = (body: object, id = DEVICE) => ask('put', `/devices/${id}`, body);

  it('hands in key packages for the session of the request', async () => {
    const res = await put({ packages: [seal('one')], lastResort: seal('last') });
    expect([res.status, res.body]).toEqual([200, { packages: 4 }]);
    expect(mockE2ee.registerDevice).toHaveBeenCalledWith(expect.objectContaining({ id: DEVICE, userId: 'ada', sessionId: 'sid-1', packages: [seal('one')], lastResort: seal('last') }));
  });

  it.each([
    ['no list', {}], ['too many', { packages: Array(101).fill(seal('p')) }], ['not base64', { packages: ['***'] }],
    ['too large', { packages: [seal('x'.repeat(4096))] }], ['a last resort of another shape', { packages: [], lastResort: 5 }],
  ])('refuses %s', async (_what, body) => {
    expect((await put(body)).status).toBe(400);
    expect(mockE2ee.registerDevice).not.toHaveBeenCalled();
  });

  it('refuses a name that is no device, a token without a session, and the device of somebody else', async () => {
    expect((await put({ packages: [] }, 'short')).body.code).toBe('INVALID');
    mockE2ee.registerDevice.mockResolvedValue(false);
    expect((await put({ packages: [] })).body.code).toBe('DEVICE_TAKEN');
    delete mockUser.sid;
    expect((await put({ packages: [] })).body.code).toBe('SIGN_IN_AGAIN');
  });
});

describe('who may ask', () => {
  const routes: Array<[Method, string, object | undefined]> = [
    ['get', '/invitations', undefined], ['delete', '/invitations/dm', undefined],
    ['post', '/conversations/dm/packages', { devices: [OTHER] }], ['get', '/conversations/dm/log', undefined],
    ['post', '/conversations/dm/log', message], ['get', `/conversations/dm/files/${FILE}`, undefined],
    ['delete', `/conversations/dm/files/${FILE}`, undefined],
  ];

  it.each(routes)('%s %s: only a device registered for this session', async (method, path, body) => {
    expect((await ask(method, path, body, null)).body.code).toBe('UNKNOWN_DEVICE');
    mockE2ee.isDeviceOf.mockResolvedValue(false);
    expect((await ask(method, path, body)).body.code).toBe('UNKNOWN_DEVICE');
    delete mockUser.sid;
    mockE2ee.isDeviceOf.mockResolvedValue(true);
    expect((await ask(method, path, body)).body.code).toBe('UNKNOWN_DEVICE');
    for (const touched of ['listInvitations', 'removeInvitation', 'takePackages', 'listLog', 'append', 'findFile', 'removeFile'] as const) {
      expect(mockE2ee[touched]).not.toHaveBeenCalled();
    }
  });

  it.each(['/conversations/other', '/conversations/other/log', '/conversations/a%20b', `/conversations/other/files/${FILE}`])('%s: only somebody who is in it', async path => {
    expect((await ask('get', path)).body.code).toBe('NOT_FOUND');
  });

  it.each([
    ['/conversations/other/packages', { devices: [OTHER] }], ['/conversations/other/log', message],
  ])('%s: neither to write', async (path, body) => {
    expect((await ask('post', path, body)).body.code).toBe('NOT_FOUND');
  });

  it('a direct conversation without two people, or without this one, is nobody\'s', async () => {
    for (const participants of [['ada'], ['bob', 'cem'], undefined]) {
      mockDms.findConversation.mockResolvedValue({ participants });
      expect((await ask('get', '/conversations/dm')).status).toBe(404);
    }
  });

  it('a blocked person can neither write, fetch keys nor bring files', async () => {
    mockBlocked.mockResolvedValue(true);
    expect((await ask('post', '/conversations/dm/log', message)).body.code).toBe('BLOCKED');
    expect((await ask('post', '/conversations/dm/packages', { devices: [OTHER] })).body.code).toBe('BLOCKED');
    expect((await sealedFile('/conversations/dm/files', Buffer.from('bridge-sealed-1\nx'))).body.code).toBe('BLOCKED');
    expect(mockE2ee.append).not.toHaveBeenCalled();
    expect(mockE2ee.keepFile).not.toHaveBeenCalled();
  });
});

describe('invitations, state and keys', () => {
  it('are listed for the device and removed by it', async () => {
    mockE2ee.listInvitations.mockResolvedValue([{ conversationId: 'dm' }]);
    expect((await ask('get', '/invitations')).body).toEqual({ invitations: [{ conversationId: 'dm' }] });
    expect((await ask('delete', '/invitations/dm')).body).toEqual({ ok: true });
    expect(mockE2ee.removeInvitation).toHaveBeenCalledWith(DEVICE, 'dm');
  });

  it('tell of other people\'s devices only what encrypting for them needs', async () => {
    const { body } = await ask('get', '/conversations/dm');
    expect(body.devices).toEqual([{ id: DEVICE, userId: 'ada', client: 'bridge/linux', createdAt: 1 }, { id: OTHER, userId: 'bob' }]);
    expect(body.participants).toEqual(['ada', 'bob']);
  });

  it('gives each device\'s package once, and none for a device that is gone', async () => {
    mockE2ee.takePackages.mockResolvedValue([{ deviceId: OTHER, package: 'p' }]);
    const post = (devices: unknown) => ask('post', '/conversations/dm/packages', { devices });
    expect((await post([OTHER, OTHER])).status).toBe(200);
    expect(mockE2ee.takePackages).toHaveBeenCalledWith([OTHER]);
    expect((await post(['9'.repeat(32)])).body.code).toBe('DEVICE_GONE');
    for (const wrong of [[], ['x'], 'x']) expect((await post(wrong)).status).toBe(400);
  });
});

describe('the log', () => {
  const log = (after: string) => ask('get', `/conversations/dm/log?after=${after}`);

  it('gives what comes after a position', async () => {
    mockE2ee.listLog.mockResolvedValue([{ position: 6 }, { position: 7 }]);
    const res = await log('5');
    expect(res.body.lines).toHaveLength(2);
    expect(mockE2ee.listLog).toHaveBeenCalledWith('dm', 5, 100);
  });

  it('says when something in between is no longer kept, and does not leave it out silently', async () => {
    mockE2ee.listLog.mockResolvedValue([{ position: 7 }]);
    expect((await log('5')).status).toBe(410);
    mockE2ee.listLog.mockResolvedValue([]);
    expect((await log('5')).body.code).toBe('TOO_FAR_BEHIND');
    expect((await log('7')).status).toBe(200);
    mockE2ee.findState.mockResolvedValue(null);
    expect((await log('0')).body).toEqual({ lines: [], state: null });
    expect((await log('-1')).status).toBe(400);
  });

  it('takes a message, tells everybody once and puts nothing of it into the push', async () => {
    expect((await ask('post', '/conversations/dm/log', message)).body).toEqual({ position: 8 });
    expect(emitted).toEqual([
      ['user:ada', 'e2ee:log', { conversationId: 'dm', position: 8 }],
      ['user:bob', 'e2ee:log', { conversationId: 'dm', position: 8 }],
      ['user:bob', 'inbox:changed', { reason: 'dm' }],
    ]);
    expect(mockDms.touchConversation).toHaveBeenCalledWith('dm');
    expect(mockPush).toHaveBeenCalledWith('bob', { userId: 'ada', displayName: 'Ada', username: 'ada', content: '', e2e: true }, { kind: 'dm', dmId: 'dm', fromUserId: 'ada' });
    mockE2ee.append.mockResolvedValue({ status: 'ok', position: 8, duplicate: true });
    emitted.length = 0;
    expect((await ask('post', '/conversations/dm/log', message)).body).toEqual({ position: 8 });
    expect(emitted).toEqual([]);
  });

  it('takes a change for devices that are there, and does not call it a message', async () => {
    expect((await ask('post', '/conversations/dm/log', change({}))).status).toBe(200);
    expect(mockPush).not.toHaveBeenCalled();
    expect(emitted.map(([, event]) => event)).toEqual(['e2ee:log', 'e2ee:log']);
    expect((await ask('post', '/conversations/dm/log', change({ devices: ['9'.repeat(32)] }))).body.code).toBe('DEVICE_GONE');
    expect((await ask('post', '/conversations/dm/log', change({ welcome: null, devices: [], replaces: GROUP }))).status).toBe(200);
  });

  it('answers with the present state when the conversation has moved on', async () => {
    mockE2ee.append.mockResolvedValue({ status: 'stale', state: { epoch: 4 } });
    const res = await ask('post', '/conversations/dm/log', message);
    expect([res.status, res.body.code, res.body.state]).toEqual([409, 'STALE', { epoch: 4 }]);
  });

  it.each([
    ['another group', { ...message, group: 'x' }], ['a negative epoch', { ...message, epoch: -1 }], ['no id', { ...message, id: '' }],
    ['plain text', { ...message, bytes: 'merhaba dünya' }], ['a change left out', { ...message, change: undefined }],
    ['a list for a change', { ...message, change: [] }], ['somebody added without an invitation', change({ welcome: null })],
    ['an invitation for nobody', change({ devices: [] })], ['a welcome of another shape', change({ welcome: 5 })],
    ['a replaced group of another shape', change({ replaces: 'x' })],
  ])('refuses %s', async (_what, body) => {
    expect((await ask('post', '/conversations/dm/log', body)).status).toBe(400);
    expect(mockE2ee.append).not.toHaveBeenCalled();
  });
});

describe('files', () => {
  const good = Buffer.from('bridge-sealed-1\nsealed bytes');
  const bring = (bytes: Buffer) => sealedFile('/conversations/dm/files', bytes);

  it('are kept only when they were sealed, in an encrypted conversation, and while there is room', async () => {
    const res = await bring(good);
    expect(res.body.id).toMatch(/^[0-9a-f]{32}$/);
    expect(mockE2ee.keepFile).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'dm', userId: 'ada', bytes: good }));
    for (const plain of ['bridge-sealed-1\n', 'just a picture, readable']) expect((await bring(Buffer.from(plain))).body.code).toBe('NOT_SEALED');
    expect((await ask('post', '/conversations/dm/files', { a: 1 })).body.code).toBe('NOT_SEALED');
    mockE2ee.keepFile.mockResolvedValue('plain');
    expect((await bring(good)).body.code).toBe('NOT_ENCRYPTED');
    mockE2ee.keepFile.mockResolvedValue('full');
    expect((await bring(good)).body.code).toBe('QUOTA');
  });

  it('that are too large, or did not arrive whole, are named so', async () => {
    expect((await bring(Buffer.alloc(12 * 1024 * 1024 + 1))).body.code).toBe('TOO_LARGE');
    const broken = await request(app).post('/conversations/dm/files').set('X-Bridge-Device', DEVICE)
      .set('Content-Type', 'application/octet-stream').set('Content-Encoding', 'gzip').send(good);
    expect([broken.status, broken.body.code]).toEqual([400, 'INVALID']);
  });

  it('come back as bytes no browser would show, or not at all', async () => {
    mockE2ee.findFile.mockResolvedValue(good);
    const res = await ask('get', `/conversations/dm/files/${FILE}`);
    expect(res.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'content-disposition': 'attachment', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' });
    mockE2ee.findFile.mockResolvedValue(null);
    expect((await ask('get', `/conversations/dm/files/${FILE}`)).body.code).toBe('FILE_GONE');
    mockE2ee.findFile.mockClear();
    expect((await ask('get', '/conversations/dm/files/..x')).status).toBe(404);
    expect(mockE2ee.findFile).not.toHaveBeenCalled();
  });

  it('are removed for the person who asks, never by a name that is none', async () => {
    await ask('delete', `/conversations/dm/files/${FILE}`);
    expect(mockE2ee.removeFile).toHaveBeenCalledWith(FILE, 'dm', 'ada');
    mockE2ee.removeFile.mockClear();
    expect((await ask('delete', '/conversations/dm/files/x')).body).toEqual({ ok: true });
    expect(mockE2ee.removeFile).not.toHaveBeenCalled();
  });
});

describe('a group', () => {
  it('is told like a direct conversation, and named in the push', async () => {
    mockBlocked.mockResolvedValue(true); // blocking somebody does not end a group
    expect((await ask('post', '/conversations/room/log', message)).status).toBe(200);
    expect(mockGroups.update).toHaveBeenCalledWith('room', { lastMessageAt: expect.any(Number) });
    expect(mockPush).toHaveBeenCalledWith('cem', expect.objectContaining({ content: '' }), { kind: 'gdm', groupId: 'room', groupName: 'Bahçe' });
  });

  it('without a name, a sender or live connections is still told', async () => {
    mockUsers.findById.mockResolvedValue(null);
    await announce(undefined, 'room', { kind: 'gdm', participants: ['bob'] }, 'ada', 3, true);
    expect(mockPush).toHaveBeenCalledWith('bob', expect.objectContaining({ userId: 'ada', displayName: undefined }), { kind: 'gdm', groupId: 'room' });
    mockGroups.findById.mockResolvedValue(null);
    expect((await ask('get', '/conversations/room')).body.participants).toEqual(['ada', 'bob', 'cem']);
  });
});

describe('forgetting', () => {
  beforeEach(() => { jest.useFakeTimers({ now: 1_800_000_000_000 }); });
  afterEach(() => { stopE2eeRetention(); jest.useRealTimers(); });

  it('happens at start and every six hours, once per server, and a failure is logged', async () => {
    startE2eeRetention();
    startE2eeRetention();
    expect(mockE2ee.removeBefore.mock.calls).toEqual([[1_800_000_000_000 - E2EE_LOG_KEPT_MS]]);
    mockE2ee.removeBefore.mockRejectedValueOnce(new Error('database gone'));
    await jest.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(mockE2ee.removeBefore).toHaveBeenCalledTimes(2);
    expect(mockError).toHaveBeenCalledWith(expect.objectContaining({ event: 'e2ee.retention_failed' }), expect.any(String));
    stopE2eeRetention();
    stopE2eeRetention();
    await jest.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(mockE2ee.removeBefore).toHaveBeenCalledTimes(2);
  });
});
