// Bridge Continuity (D10-17): what may be handed from one of a person's own devices to another, what the other device is
// told before it accepts, and the rules of the route. That the database keeps the offers so is shown by
// tests/pg-integration/handoff.pgtest.ts.
import express from 'express';
import request from 'supertest';

const mockHandoffs = { create: jest.fn(), waiting: jest.fn(), take: jest.fn(), drop: jest.fn() };
const mockSessions = jest.fn();
const mockUser = jest.fn();
const mockUpdate = jest.fn();
const mockStillOpen = jest.fn();

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
    req.user = { id: 'anna', username: 'anna', ...(req.headers['x-sid'] === '' ? {} : { sid: req.headers['x-sid'] ?? 'phone' }) };
    next();
  },
  sessionStillOpen: (...a: unknown[]) => mockStillOpen(...a),
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_q: unknown, _s: unknown, next: () => void) => next() }),
}));
jest.mock('../db/repositories', () => ({
  Auth: { listSessions: (...a: unknown[]) => mockSessions(...a) },
  Users: { findById: (...a: unknown[]) => mockUser(...a), update: (...a: unknown[]) => mockUpdate(...a) },
}));
jest.mock('../db/repositories/HandoffRepository', () => ({ get Handoffs() { return mockHandoffs; } }));

import handoff from '../routes/accountHandoff';
import { CLIPBOARD_MAX, DRAFT_MAX, HandoffError, continuityOf, normalizePayload, noticeOf } from '../lib/handoff';
import { sessionRoom } from '../lib/sessionRevocation';

const codeOf = (fn: () => unknown): string | undefined => { try { fn(); return undefined; } catch (e) { return (e as HandoffError).code; } };

describe('what may be handed over', () => {
  it('a conversation, by where it is, with its draft', () => {
    expect(normalizePayload('conversation', { place: 'channel', serverId: 's', channelId: 'c', draft: 'hi\u0001' })).toEqual({ kind: 'conversation', place: 'channel', serverId: 's', channelId: 'c', draft: 'hi' });
    expect(normalizePayload('conversation', { place: 'dm', userId: 'u' })).toEqual({ kind: 'conversation', place: 'dm', userId: 'u', draft: '' });
    expect(normalizePayload('conversation', { place: 'gdm', groupId: 'g', draft: null })).toEqual({ kind: 'conversation', place: 'gdm', groupId: 'g', draft: '' });
    expect(codeOf(() => normalizePayload('conversation', { place: 'room' }))).toBe('INVALID_HANDOFF');
    expect(codeOf(() => normalizePayload('conversation', { place: 'dm', userId: 'u', draft: 'x'.repeat(DRAFT_MAX + 1) }))).toBe('HANDOFF_TOO_LONG');
    expect(codeOf(() => normalizePayload('conversation', { place: 'dm', userId: 'u', draft: 5 }))).toBe('INVALID_HANDOFF');
    expect(codeOf(() => normalizePayload('conversation', { place: 'dm', userId: 'bad id' }))).toBe('INVALID_HANDOFF');
    expect(codeOf(() => normalizePayload('conversation', { place: 'dm', userId: '' }))).toBe('INVALID_HANDOFF');
    expect(codeOf(() => normalizePayload('conversation', { place: 'dm', userId: 7 }))).toBe('INVALID_HANDOFF');
  });

  it('a message, a link, a call, a game and the clipboard', () => {
    expect(normalizePayload('message', { channelId: 'c', messageId: 'm' })).toEqual({ kind: 'message', channelId: 'c', messageId: 'm' });
    expect(normalizePayload('message', { serverId: 's', channelId: 'c', messageId: 'm' })).toEqual({ kind: 'message', serverId: 's', channelId: 'c', messageId: 'm' });
    expect(normalizePayload('link', { url: ' https://example.com/a ' })).toEqual({ kind: 'link', url: 'https://example.com/a' });
    for (const url of ['not a link', 'javascript:alert(1)', 'https://me:pw@example.com', 'https://me@example.com']) expect(codeOf(() => normalizePayload('link', { url }))).toBe('INVALID_LINK');
    expect(normalizePayload('call', { serverId: 's', channelId: 'c', camera: true })).toEqual({ kind: 'call', serverId: 's', channelId: 'c', camera: true });
    expect(normalizePayload('call', { serverId: 's', channelId: 'c', camera: 'yes' })).toEqual(expect.objectContaining({ camera: false }));
    expect(normalizePayload('game', { channelId: 'c', activity: 'chess' })).toEqual({ kind: 'game', channelId: 'c', activity: 'chess' });
    expect(normalizePayload('game', { serverId: 's', channelId: 'c', activity: 'chess' })).toEqual(expect.objectContaining({ serverId: 's' }));
    expect(codeOf(() => normalizePayload('game', { channelId: 'c', activity: 'Chess!' }))).toBe('INVALID_HANDOFF');
    expect(normalizePayload('clipboard', { text: 'copied' })).toEqual({ kind: 'clipboard', text: 'copied' });
    expect(codeOf(() => normalizePayload('clipboard', { text: '   ' }))).toBe('INVALID_HANDOFF');
    expect(codeOf(() => normalizePayload('clipboard', { text: 'x'.repeat(CLIPBOARD_MAX + 1) }))).toBe('HANDOFF_TOO_LONG');
  });

  it('nothing else', () => {
    for (const [kind, input] of [['file', {}], [5, {}], ['link', null], ['link', ['x']], ['link', 'x']] as const) expect(codeOf(() => normalizePayload(kind, input))).toBe('INVALID_HANDOFF');
    expect(new HandoffError('X').status).toBe(400);
  });

  it('the other device is told the kind before it accepts, never the words, the draft or the link', () => {
    expect(noticeOf({ kind: 'conversation', place: 'dm', userId: 'u', draft: 'secret' })).toEqual({ place: 'dm', hasDraft: true });
    expect(noticeOf({ kind: 'conversation', place: 'dm', userId: 'u', draft: '' })).toEqual({ place: 'dm', hasDraft: false });
    expect(noticeOf({ kind: 'call', serverId: 's', channelId: 'c', camera: true })).toEqual({ camera: true });
    expect(noticeOf({ kind: 'game', channelId: 'c', activity: 'chess' })).toEqual({ activity: 'chess' });
    expect(noticeOf({ kind: 'link', url: 'https://example.com' })).toEqual({});
    expect(noticeOf({ kind: 'clipboard', text: 'x' })).toEqual({});
  });

  it('the clipboard is shared only when the person turned it on', () => {
    expect(continuityOf(null)).toEqual({ clipboard: false });
    expect(continuityOf('x')).toEqual({ clipboard: false });
    expect(continuityOf({ clipboard: 'yes' })).toEqual({ clipboard: false });
    expect(continuityOf({ clipboard: true })).toEqual({ clipboard: true });
  });
});

describe('the route', () => {
  const told: Array<[string, string, unknown]> = [];
  const online = new Set<string>();
  const app = express();
  app.use(express.json());
  app.use('/handoff', handoff);
  const call = (method: 'get' | 'post' | 'put', path: string, body?: unknown, sid = 'phone') => {
    const r = request(app)[method](path).set('x-sid', sid);
    return body === undefined ? r : r.send(body as object);
  };
  const SESSIONS = [{ id: 'phone', client: 'ios' }, { id: 'laptop', client: 'web', usedAt: 5 }, { id: 'tablet', client: null }];
  const OFFER = { id: 'o', kind: 'link', fromSession: 'laptop', fromClient: 'web', toSession: 'phone', payload: { kind: 'link', url: 'https://example.com/' }, expiresAt: 99 };

  beforeEach(() => {
    jest.resetAllMocks();
    told.length = 0;
    online.clear();
    mockSessions.mockResolvedValue(SESSIONS);
    mockUser.mockResolvedValue({ continuity: { clipboard: true } });
    app.set('io', {
      to: (room: string) => ({ emit: (event: string, payload: unknown) => told.push([room, event, payload]) }),
      in: (room: string) => ({ fetchSockets: async () => (online.has(room) ? [{}] : []) }),
    });
  });

  it('a token without a session takes no part', async () => {
    for (const [method, path] of [['get', '/handoff/devices'], ['put', '/handoff/settings'], ['post', '/handoff'], ['get', '/handoff/pending'], ['post', '/handoff/o/accept'], ['post', '/handoff/o/decline']] as const) {
      expect((await call(method, path, {}, '')).body.code).toBe('NO_SESSION');
    }
  });

  it('lists the person\'s other devices, whether each is online, and the clipboard setting', async () => {
    online.add(sessionRoom('laptop'));
    const res = await call('get', '/handoff/devices');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      devices: [{ id: 'laptop', client: 'web', usedAt: 5, online: true }, { id: 'tablet', client: null, usedAt: null, online: false }],
      continuity: { clipboard: true },
    });
    app.set('io', undefined);
    mockUser.mockResolvedValue(null);
    const offline = await call('get', '/handoff/devices');
    expect(offline.body.devices.every((d: { online: boolean }) => !d.online)).toBe(true);
    expect(offline.body.continuity).toEqual({ clipboard: false });
  });

  it('keeps the clipboard setting', async () => {
    expect((await call('put', '/handoff/settings', { clipboard: 'on' })).body.code).toBe('INVALID_SETTING');
    expect(mockUpdate).not.toHaveBeenCalled();
    expect((await call('put', '/handoff/settings', { clipboard: false })).body).toEqual({ continuity: { clipboard: false } });
    expect(mockUpdate).toHaveBeenCalledWith('anna', { continuity: { clipboard: false } });
  });

  it('offers something to another of the person\'s own devices, which hears only the kind', async () => {
    mockHandoffs.create.mockResolvedValue({ id: 'o', kind: 'link', expiresAt: 99 });
    const res = await call('post', '/handoff', { to: 'laptop', kind: 'link', payload: { url: 'https://example.com/secret' } });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: 'o', expiresAt: 99 });
    expect(mockHandoffs.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'anna', fromSession: 'phone', fromClient: 'ios', toSession: 'laptop', kind: 'link' }));
    expect(told).toEqual([[sessionRoom('laptop'), 'handoff:offer', { id: 'o', kind: 'link', from: { id: 'phone', client: 'ios' }, notice: {}, expiresAt: 99 }]]);
    expect(JSON.stringify(told)).not.toContain('secret');
  });

  it('refuses what cannot be handed, a device that is not the person\'s, the clipboard while it is off, and too many offers', async () => {
    expect((await call('post', '/handoff', { to: 'laptop', kind: 'file', payload: {} })).body.code).toBe('INVALID_HANDOFF');
    expect((await call('post', '/handoff', null)).body.code).toBe('INVALID_HANDOFF');
    for (const to of [undefined, 5, 'phone', 'someone-else']) {
      expect((await call('post', '/handoff', { to, kind: 'link', payload: { url: 'https://example.com' } })).body.code).toBe('NO_SUCH_DEVICE');
    }
    mockUser.mockResolvedValue({ continuity: { clipboard: false } });
    expect((await call('post', '/handoff', { to: 'laptop', kind: 'clipboard', payload: { text: 'x' } })).body.code).toBe('CLIPBOARD_OFF');
    mockUser.mockResolvedValue(null);
    expect((await call('post', '/handoff', { to: 'laptop', kind: 'clipboard', payload: { text: 'x' } })).body.code).toBe('CLIPBOARD_OFF');
    expect(mockHandoffs.create).not.toHaveBeenCalled();
    mockUser.mockResolvedValue({ continuity: { clipboard: true } });
    mockHandoffs.create.mockResolvedValue(null);
    expect((await call('post', '/handoff', { to: 'laptop', kind: 'clipboard', payload: { text: 'x' } })).body.code).toBe('TOO_MANY_OFFERS');
    expect(told).toEqual([]);
  });

  it('an offer from a session that is not listed any more is sent without its device name, and works without a socket server', async () => {
    mockSessions.mockResolvedValue([{ id: 'laptop', client: 'web' }]);
    mockHandoffs.create.mockResolvedValue({ id: 'o', kind: 'call', expiresAt: 9 });
    app.set('io', undefined);
    expect((await call('post', '/handoff', { to: 'laptop', kind: 'call', payload: { serverId: 's', channelId: 'c' } })).status).toBe(201);
    expect(mockHandoffs.create).toHaveBeenCalledWith(expect.objectContaining({ fromClient: null }));
  });

  it('lists what waits for this device, with only the kind and the device it came from', async () => {
    mockHandoffs.waiting.mockResolvedValue([OFFER]);
    const res = await call('get', '/handoff/pending');
    expect(mockHandoffs.waiting).toHaveBeenCalledWith('anna', 'phone');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ offers: [{ id: 'o', kind: 'link', from: { id: 'laptop', client: 'web' }, notice: {}, expiresAt: 99 }] });
  });

  it('accepting gives what the offer carries, once, while the sender is still signed in', async () => {
    mockHandoffs.take.mockResolvedValueOnce(null);
    expect((await call('post', '/handoff/o/accept')).body.code).toBe('HANDOFF_GONE');
    mockHandoffs.take.mockResolvedValue(OFFER);
    mockStillOpen.mockResolvedValueOnce(false);
    expect((await call('post', '/handoff/o/accept')).body.code).toBe('SENDER_GONE');
    expect(mockStillOpen).toHaveBeenCalledWith({ id: 'anna', sid: 'laptop' });
    mockStillOpen.mockResolvedValue(true);
    const res = await call('post', '/handoff/o/accept');
    expect(res.body).toEqual({ id: 'o', kind: 'link', payload: OFFER.payload });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(told).toEqual([[sessionRoom('laptop'), 'handoff:accepted', { id: 'o', kind: 'link' }]]);
  });

  it('the clipboard is not given while it is off, even after it was offered', async () => {
    mockHandoffs.take.mockResolvedValue({ ...OFFER, kind: 'clipboard', payload: { kind: 'clipboard', text: 'x' } });
    mockStillOpen.mockResolvedValue(true);
    mockUser.mockResolvedValue({ continuity: { clipboard: false } });
    expect((await call('post', '/handoff/o/accept')).body.code).toBe('CLIPBOARD_OFF');
    mockUser.mockResolvedValue({ continuity: { clipboard: true } });
    app.set('io', undefined);
    expect((await call('post', '/handoff/o/accept')).body.payload).toEqual({ kind: 'clipboard', text: 'x' });
  });

  it('declining tells the other device, whichever side declines', async () => {
    mockHandoffs.drop.mockResolvedValueOnce(null);
    expect((await call('post', '/handoff/o/decline')).body.code).toBe('HANDOFF_GONE');
    mockHandoffs.drop.mockResolvedValue(OFFER);
    expect((await call('post', '/handoff/o/decline')).body).toEqual({ id: 'o' });
    expect((await call('post', '/handoff/o/decline', undefined, 'laptop')).status).toBe(200);
    expect(told).toEqual([[sessionRoom('laptop'), 'handoff:declined', { id: 'o' }], [sessionRoom('phone'), 'handoff:declined', { id: 'o' }]]);
    app.set('io', undefined);
    expect((await call('post', '/handoff/o/decline')).status).toBe(200);
  });
});
