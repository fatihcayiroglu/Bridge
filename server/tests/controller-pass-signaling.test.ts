// Controller Pass signaling: identity from the connection, both ends in the same voice room, consent before any grant,
// one controller per host, and nothing left behind when either side leaves. Runs on the real in-memory cache.
jest.mock('../lib/logger', () => {
  const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { __esModule: true, default: logger, createLogger: () => logger };
});

import { cache } from '../lib/redisAdapter';
import { detachActivitiesForVoiceChannel } from '../socket/activityDetach';
import { REQUEST_TTL_MS, registerControllerPassHandlers } from '../socket/handlers/controller-pass';
import { SOCKET_RL } from '../socket/socketRateLimit';

type Received = [event: string, payload: Record<string, unknown>];
let channelSeq = 0;
const COMMIT = 'c'.repeat(43);
const HOST_KEY = 'h'.repeat(43);
const VIEWER_KEY = 'v'.repeat(43);

function makeSocket(id: string, userId: string, channelId: string, voice: string) {
  const handlers = new Map<string, (raw?: unknown) => unknown>();
  const received: Received[] = [];
  return {
    id, userId, received,
    rooms: new Set([id, `user:${userId}`, `voice:${voice}`]),
    emit: (event: string, payload: unknown) => { received.push([event, payload as Record<string, unknown>]); },
    on: (event: string, handler: (raw?: unknown) => unknown) => { handlers.set(event, handler); },
    join: jest.fn(), leave: jest.fn(), to: jest.fn(),
    leaveControllerPassForChannel: undefined as ((channelId: string) => Promise<void>) | undefined,
    send: async (event: string, body: Record<string, unknown> = {}) => { await handlers.get(event)?.({ channelId, ...body }); },
    events: () => received.map(([event]) => event),
    last: () => received[received.length - 1],
  };
}

function pair() {
  const channelId = `ch-${++channelSeq}`;
  const sockets: ReturnType<typeof makeSocket>[] = [];
  const io = {
    to: (room: string | string[]) => ({
      emit: (event: string, payload: unknown) => {
        for (const s of sockets) if ([room].flat().some(r => s.rooms.has(r))) s.emit(event, payload);
      },
    }),
    in: (room: string) => ({ fetchSockets: async () => sockets.filter(s => s.rooms.has(room)) }),
  };
  const connect = (id: string, userId: string, voice = channelId) => {
    const s = makeSocket(id, userId, channelId, voice);
    sockets.push(s);
    registerControllerPassHandlers(s as never, io as never, { _id: userId });
    return s;
  };
  const host = connect('sock-host', 'alice');
  const viewer = connect('sock-view', 'bob');
  const ask = (requestId = 'req-1') => viewer.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'alice', requestId });
  const grant = (over: Record<string, unknown> = {}) =>
    host.send('controlpass:grant', { requestId: 'req-1', viewerSocketId: 'sock-view', grantId: 'grant-1', ttlMs: 60_000, hostKey: HOST_KEY, ...over });
  return { channelId, connect, host, viewer, ask, grant };
}

beforeEach(() => { process.env.CONTROLLER_PASS_ENABLED = 'true'; });
afterEach(() => { jest.restoreAllMocks(); delete process.env.CONTROLLER_PASS_ENABLED; });

describe('controller pass signaling', () => {
  test('is off by default: a request is refused and nothing reaches the host', async () => {
    delete process.env.CONTROLLER_PASS_ENABLED;
    const { host, viewer, ask, grant } = pair();
    await ask();
    await grant();
    expect(viewer.received).toEqual([['controlpass:refused', expect.objectContaining({ code: 'DISABLED' })]]);
    expect(host.received).toEqual([]);
  });

  test('request, approval, pause and revoke reach exactly the other side, with authenticated identities', async () => {
    const { channelId, connect, host, viewer, grant } = pair();
    const bystander = connect('sock-joe', 'joe');
    await viewer.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'alice', requestId: 'req-1', viewerUserId: 'spoofed', viewerSocketId: 'spoofed' });
    expect(host.last()).toEqual(['controlpass:requested', { channelId, requestId: 'req-1', viewerUserId: 'bob', viewerSocketId: 'sock-view', hostSocketId: 'sock-host', keyCommitment: COMMIT }]);
    await grant({ hostUserId: 'spoofed' });
    expect(host.last()).toEqual(['controlpass:recorded', { channelId, requestId: 'req-1', grantId: 'grant-1', expiresAt: expect.any(Number) }]);
    const { expiresAt } = host.last()![1];
    expect(viewer.last()).toEqual(['controlpass:granted',
      { channelId, requestId: 'req-1', grantId: 'grant-1', hostUserId: 'alice', hostSocketId: 'sock-host', viewerSocketId: 'sock-view', ttlMs: 60_000, expiresAt, hostKey: HOST_KEY }]);
    await viewer.send('controlpass:key', { grantId: 'grant-1', viewerKey: VIEWER_KEY, clockMs: 5 });
    expect(host.last()).toEqual(['controlpass:key', { channelId, grantId: 'grant-1', viewerKey: VIEWER_KEY, clockMs: 5, expiresAt }]);
    await host.send('controlpass:state', { paused: true });
    expect(viewer.last()).toEqual(['controlpass:state', { channelId, grantId: 'grant-1', paused: true }]);
    await host.send('controlpass:end', { grantId: 'grant-1' });
    const ended = ['controlpass:ended', { channelId, grantId: 'grant-1', reason: 'revoked' }];
    expect(host.last()).toEqual(ended);
    expect(viewer.last()).toEqual(ended);
    expect(bystander.received).toEqual([]);
  });

  test('connections outside the voice room can neither ask nor be granted control', async () => {
    const { connect, host, ask, grant } = pair();
    const outsider = connect('sock-out', 'mallory', 'another-channel');
    await outsider.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'alice', requestId: 'req-x' });
    // Not even a refusal: it would tell an outsider who is in the room.
    await outsider.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'nobody', requestId: 'req-x' });
    expect(outsider.received).toEqual([]);
    expect(host.received).toEqual([]);
    await ask();
    await grant({ viewerSocketId: 'sock-out' });
    expect(host.last()).toEqual(['controlpass:refused', expect.objectContaining({ code: 'VIEWER_NOT_IN_ROOM' })]);
    expect(outsider.received).toEqual([]);
  });

  test('no grant without a matching request made to this host', async () => {
    const { connect, host, viewer, ask, grant } = pair();
    const other = connect('sock-joe', 'joe');
    await grant();
    expect(host.last()).toEqual(['controlpass:refused', expect.objectContaining({ code: 'NO_REQUEST' })]);
    await ask();
    await grant({ requestId: 'req-other' });
    expect(host.last()?.[1]).toMatchObject({ code: 'NO_REQUEST' });
    await other.send('controlpass:grant', { requestId: 'req-1', viewerSocketId: 'sock-view', grantId: 'g', ttlMs: 60_000, hostKey: HOST_KEY });
    expect(other.last()?.[1]).toMatchObject({ code: 'NO_REQUEST' });
    expect(viewer.received).toEqual([]);
  });

  test('a request is single use, and expires', async () => {
    const { host, viewer, ask, grant } = pair();
    await ask();
    await grant();
    await host.send('controlpass:end', { grantId: 'grant-1' });
    await grant({ grantId: 'grant-2' });
    expect(host.last()?.[1]).toMatchObject({ code: 'NO_REQUEST' });
    await ask();
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + REQUEST_TTL_MS + 1);
    await grant({ grantId: 'grant-3' });
    expect(host.last()?.[1]).toMatchObject({ code: 'NO_REQUEST' });
    expect(viewer.events().filter(e => e === 'controlpass:granted')).toHaveLength(1);
  });

  test('concurrent approvals leave exactly one controller', async () => {
    const { connect, host, viewer, ask, grant } = pair();
    const joe = connect('sock-joe', 'joe');
    await ask();
    await joe.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'alice', requestId: 'req-2' });
    await Promise.all([grant(), grant({ requestId: 'req-2', viewerSocketId: 'sock-joe', grantId: 'grant-2' })]);
    expect([...viewer.events(), ...joe.events()].filter(e => e === 'controlpass:granted')).toHaveLength(1);
    expect(host.received.filter(([, p]) => p.code === 'ALREADY_GRANTED')).toHaveLength(1);
    await joe.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'alice', requestId: 'req-3' });
    expect(joe.last()?.[1]).toMatchObject({ code: 'HOST_BUSY' });
  });

  test('one viewer cannot control two hosts', async () => {
    const { connect, viewer, ask, grant } = pair();
    const carol = connect('sock-carol', 'carol');
    await ask();
    await grant();
    await viewer.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'carol', requestId: 'req-2' });
    expect(viewer.last()?.[1]).toMatchObject({ code: 'ALREADY_CONTROLLING' });
    expect(carol.received).toEqual([]);
  });

  test('an expired grant no longer blocks the host', async () => {
    const { host, ask, grant } = pair();
    await ask();
    await grant({ ttlMs: 1_000 });
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 1_001);
    await ask('req-2');
    expect(host.last()?.[0]).toBe('controlpass:requested');
  });

  test('only a party to the grant can end it, and only by its id', async () => {
    const { connect, host, viewer, ask, grant } = pair();
    const joe = connect('sock-joe', 'joe');
    await ask();
    await grant();
    await joe.send('controlpass:end', { grantId: 'grant-1' });
    await joe.send('controlpass:state', { paused: true });
    await host.send('controlpass:end', { grantId: 'grant-0' });
    expect(viewer.last()?.[0]).toBe('controlpass:granted');
    await viewer.send('controlpass:end', { grantId: 'grant-1' });
    expect(host.last()?.[1]).toMatchObject({ reason: 'released' });
  });

  test('a rejection reaches the viewer and consumes the request', async () => {
    const { host, viewer, ask, grant } = pair();
    await ask();
    await host.send('controlpass:reject', { requestId: 'req-1', viewerSocketId: 'sock-view' });
    expect(viewer.last()?.[0]).toBe('controlpass:rejected');
    await grant();
    expect(host.last()?.[1]).toMatchObject({ code: 'NO_REQUEST' });
  });

  test.each(['host', 'viewer'] as const)('the %s leaving voice ends the grant through the shared departure helper', async (who) => {
    const p = pair();
    await p.ask();
    await p.grant();
    const [leaver, other] = who === 'host' ? [p.host, p.viewer] : [p.viewer, p.host];
    leaver.rooms.delete(`voice:${p.channelId}`);
    await detachActivitiesForVoiceChannel(leaver, p.channelId, 'test');
    expect(other.last()).toEqual(['controlpass:ended', { channelId: p.channelId, grantId: 'grant-1', reason: 'left' }]);
    expect(await cache.getAuthoritative(`controlpass:room:${p.channelId}`)).toBeNull();
  });

  test('a disconnect ends the grant too', async () => {
    const { host, viewer, ask, grant } = pair();
    await ask();
    await grant();
    viewer.rooms.clear();
    await viewer.send('disconnect');
    expect(host.last()?.[1]).toMatchObject({ reason: 'left' });
  });

  test.each(['request', 'grant'] as const)('leaving while a %s is being stored leaves nothing behind', async (step) => {
    const p = pair();
    if (step === 'grant') await p.ask();
    const leaver = step === 'grant' ? p.host : p.viewer;
    const write = cache.setAuthoritative.bind(cache);
    jest.spyOn(cache, 'setAuthoritative').mockImplementationOnce(async (key, value, ttl) => {
      leaver.rooms.delete(`voice:${p.channelId}`);
      await write(key, value, ttl);
    });
    await (step === 'grant' ? p.grant() : p.ask());
    expect(await cache.getAuthoritative(`controlpass:room:${p.channelId}`)).toBeNull();
    expect([...p.host.events(), ...p.viewer.events()]).not.toContain('controlpass:granted');
  });

  test('a store failure during cleanup never breaks the voice departure', async () => {
    const { channelId, host, ask, grant } = pair();
    await ask();
    await grant();
    jest.spyOn(cache, 'withKeyLock').mockRejectedValueOnce(new Error('store down'));
    await expect(detachActivitiesForVoiceChannel(host, channelId, 'test')).resolves.toBeUndefined();
  });

  test.each([0, 999, 300_001, 1500.5, '60000', Number.NaN, null])('refuses grant lifetime %p', async (ttlMs) => {
    const { host, viewer, ask, grant } = pair();
    await ask();
    await grant({ ttlMs });
    expect(host.last()?.[1]).toMatchObject({ code: 'BAD_LIFETIME' });
    expect(viewer.received).toEqual([]);
  });

  test('malformed payloads and self-requests are dropped or refused', async () => {
    const { host, viewer } = pair();
    for (const body of [{ channelId: 7 }, { channelId: 'a b' }, { hostUserId: 'alice' }, { hostUserId: 'x y', requestId: 'r' }, { keyCommitment: COMMIT, hostUserId: 'alice', requestId: {} }]) {
      await viewer.send('controlpass:request', body);
    }
    expect(viewer.received).toEqual([]);
    await viewer.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'bob', requestId: 'r' });
    expect(viewer.last()?.[1]).toMatchObject({ code: 'SELF' });
    await viewer.send('controlpass:request', { keyCommitment: COMMIT, hostUserId: 'nobody', requestId: 'r' });
    expect(viewer.last()?.[1]).toMatchObject({ code: 'HOST_NOT_IN_ROOM' });
    expect(host.received).toEqual([]);
  });

  test('nothing proceeds without key material, and only the grant\'s viewer can send its key', async () => {
    const { connect, host, viewer, ask, grant } = pair();
    const joe = connect('sock-joe', 'joe');
    for (const keyCommitment of [undefined, '', 'c'.repeat(42), 'c'.repeat(44), '='.repeat(43), 7]) {
      await viewer.send('controlpass:request', { hostUserId: 'alice', requestId: 'req-1', keyCommitment });
      expect(viewer.last()?.[1]).toMatchObject({ code: 'ENCRYPTION_REQUIRED' });
    }
    expect(host.received).toEqual([]);
    await ask();
    await grant({ hostKey: undefined });
    expect(host.last()?.[1]).toMatchObject({ code: 'ENCRYPTION_REQUIRED' });
    await grant();
    const before = host.received.length;
    await joe.send('controlpass:key', { grantId: 'grant-1', viewerKey: VIEWER_KEY, clockMs: 5 });
    await viewer.send('controlpass:key', { grantId: 'grant-1', viewerKey: 'short', clockMs: 5 });
    await viewer.send('controlpass:key', { grantId: 'grant-1', viewerKey: VIEWER_KEY, clockMs: -1 });
    expect(host.received).toHaveLength(before);
  });

  test('consent prompts have their own small rate limit', () => {
    expect(SOCKET_RL['controlpass:request']!.max).toBeLessThanOrEqual(10);
  });
});
