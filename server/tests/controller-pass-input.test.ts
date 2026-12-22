// Controller Pass input transports: only for a recorded grant between two media peers, one direction, ordered and
// reliable, and closed with the grant. mediasoup is faked here; real delivery is covered by the native live test
// prototypes/gpui-client/bridge-voice/tests/live_control.rs.
const mockWarn = jest.fn();
jest.mock('../lib/logger', () => {
  const logger = { warn: mockWarn, info: mockWarn, error: mockWarn, debug: mockWarn };
  return { __esModule: true, default: logger, createLogger: () => logger };
});
interface FakeTransport { id: string; closed: boolean; opts: Record<string, unknown>; state?: (s: string) => void; produced: unknown[]; consumed: unknown[] }
const mockTransports: FakeTransport[] = [];
let mockBeforeCreate: (() => Promise<void> | void) | undefined;
let mockAfterCreate: (() => void) | undefined;
jest.mock('../socket/handlers/mediasoup/rooms', () => ({
  sfuRooms: new Map(),
  createWebRtcTransport: jest.fn(async (_router: unknown, opts: Record<string, unknown>) => {
    await mockBeforeCreate?.();
    const t: FakeTransport & Record<string, unknown> = {
      id: `t${mockTransports.length}`, closed: false, opts, produced: [], consumed: [],
      iceParameters: {}, iceCandidates: [], dtlsParameters: {}, sctpParameters: { port: 5000 },
      close() { t.closed = true; },
      on(_event: string, cb: (s: string) => void) { t.state = cb; mockAfterCreate?.(); },
      connect: async ({ dtlsParameters }: { dtlsParameters: { bad?: boolean } }) => { if (dtlsParameters.bad) throw new Error('bad dtls'); },
      produceData: async (o: unknown) => { t.produced.push(o); return { id: 'dp' }; },
      consumeData: async (o: unknown) => { t.consumed.push(o); return { id: 'dc', label: 'controller-pass', sctpStreamParameters: { streamId: 0, ordered: true } }; },
    };
    mockTransports.push(t);
    return t;
  }),
}));

import { cache } from '../lib/redisAdapter';
import { registerControllerPassHandlers } from '../socket/handlers/controller-pass';
import { _openInputLinks, closeInputFor } from '../socket/handlers/controller-pass-input';
import { sfuRooms } from '../socket/handlers/mediasoup/rooms';

type Sock = ReturnType<typeof makeSocket>;
let seq = 0;

function makeSocket(id: string, userId: string, channelId: string) {
  const handlers = new Map<string, (raw?: unknown) => unknown>();
  const received: [string, Record<string, unknown>][] = [];
  return {
    id, userId, received,
    rooms: new Set([id, `user:${userId}`, `voice:${channelId}`]),
    emit: (event: string, payload: unknown) => { received.push([event, payload as Record<string, unknown>]); },
    on: (event: string, handler: (raw?: unknown) => unknown) => { handlers.set(event, handler); },
    join: jest.fn(), leave: jest.fn(), to: jest.fn(),
    leaveControllerPassForChannel: undefined as ((channelId: string) => Promise<void>) | undefined,
    send: async (event: string, body: Record<string, unknown> = {}) => { await handlers.get(event)?.({ channelId, grantId: 'g1', ...body }); },
    last: () => received[received.length - 1]!,
    count: (event: string) => received.filter(([e]) => e === event).length,
  };
}

async function granted(ttlMs = 60_000) {
  const channelId = `in-${++seq}`;
  const sockets: Sock[] = [];
  const io = {
    to: (room: string) => ({ emit: (e: string, p: unknown) => { for (const s of sockets) if (s.rooms.has(room)) s.emit(e, p); } }),
    in: (room: string) => ({ fetchSockets: async () => sockets.filter(s => s.rooms.has(room)) }),
  };
  const connect = (id: string, userId: string) => {
    const s = makeSocket(id, userId, channelId);
    sockets.push(s);
    registerControllerPassHandlers(s as never, io as never, { _id: userId });
    return s;
  };
  const host = connect('sock-host', 'alice');
  const viewer = connect('sock-view', 'bob');
  sfuRooms.set(channelId, { router: {}, peers: new Map([host, viewer].map(s => [s.id, { userId: s.userId }])) } as never);
  await viewer.send('controlpass:request', { hostUserId: 'alice', requestId: 'r1', keyCommitment: 'c'.repeat(43) });
  await host.send('controlpass:grant', { requestId: 'r1', viewerSocketId: viewer.id, ttlMs, hostKey: 'h'.repeat(43) });
  const produce = (over = {}) => viewer.send('controlpass:input-produce', { sctpStreamParameters: { streamId: 1, ordered: true, ...over } });
  return { channelId, connect, host, viewer, produce };
}

beforeEach(() => { process.env.CONTROLLER_PASS_ENABLED = 'true'; mockTransports.length = 0; mockBeforeCreate = undefined; mockAfterCreate = undefined; });
afterEach(() => {
  for (const id of ['sock-host', 'sock-view']) for (let i = 1; i <= seq; i++) closeInputFor(`in-${i}`, id);
  expect(_openInputLinks()).toBe(0);
  sfuRooms.clear();
  jest.restoreAllMocks();
  jest.useRealTimers();
  delete process.env.CONTROLLER_PASS_ENABLED;
});

describe('controller pass input transport', () => {
  test.each(['host first', 'controller first'])('the host is subscribed exactly once, whichever end is ready last (%s)', async (order) => {
    const { host, viewer, produce } = await granted();
    const steps = [() => host.send('controlpass:input-open', { requestId: 'q1' }), async () => { await viewer.send('controlpass:input-open'); await produce(); }];
    for (const step of order === 'host first' ? steps : steps.reverse()) await step();
    expect(host.count('controlpass:input-consume')).toBe(1);
    expect(viewer.count('controlpass:input-consume')).toBe(0);
    expect(host.received.find(([e]) => e === 'controlpass:input-transport')![1]).toMatchObject({ role: 'host', requestId: 'q1', sctpParameters: { port: 5000 } });
    const [h, v] = ['host', 'controller'].map(role => mockTransports.find(t => (role === 'host') === t.consumed.length > 0)!);
    expect(h!.consumed).toEqual([{ dataProducerId: 'dp', ordered: true }]);
    expect(v!.produced).toEqual([{ sctpStreamParameters: { streamId: 1, ordered: true }, label: 'controller-pass' }]);
    expect(h!.opts).toMatchObject({ enableSctp: true, maxSctpMessageSize: 1024 });
  });

  test('only the two parties can open, and only the controller can produce', async () => {
    const { connect, host, produce } = await granted();
    const joe = connect('sock-joe', 'joe');
    await joe.send('controlpass:input-open');
    expect(joe.last()[1]).toMatchObject({ code: 'NO_GRANT' });
    await host.send('controlpass:input-open');
    await host.send('controlpass:input-open');
    expect(host.last()[1]).toMatchObject({ code: 'ALREADY_OPEN' });
    for (const s of [host, joe]) {
      await s.send('controlpass:input-produce', { sctpStreamParameters: { streamId: 1 } });
      expect(s.last()[1]).toMatchObject({ code: 'NOT_CONTROLLER' });
    }
    expect(mockTransports).toHaveLength(1);
    await produce();
    expect(mockTransports[0]!.consumed).toEqual([]);
  });

  test('a call that is not on the media server is refused, never routed another way', async () => {
    const { channelId, host, viewer } = await granted();
    (sfuRooms.get(channelId) as unknown as { peers: Map<string, unknown> }).peers.delete(viewer.id);
    await host.send('controlpass:input-open');
    expect(host.last()).toEqual(['controlpass:input-refused', expect.objectContaining({ code: 'NOT_ON_MEDIA_SERVER' })]);
    expect(mockTransports).toHaveLength(0);
  });

  test.each([{ ordered: false }, { maxRetransmits: 0 }, { maxPacketLifeTime: 100 }, { streamId: -1 }, { streamId: 1.5 }, { streamId: 'x' }])(
    'refuses lossy or malformed streams %p', async (over) => {
      const { viewer, produce } = await granted();
      await viewer.send('controlpass:input-open');
      await produce(over);
      expect(viewer.last()[1]).toMatchObject({ code: 'BAD_STREAM' });
      expect(mockTransports[0]!.produced).toEqual([]);
    });

  test('a bad DTLS handshake is refused without an exception reaching the client', async () => {
    const { viewer } = await granted();
    await viewer.send('controlpass:input-open');
    await viewer.send('controlpass:input-connect', { dtlsParameters: { bad: true } });
    expect(viewer.last()[1]).toMatchObject({ code: 'CONNECT_FAILED' });
    await viewer.send('controlpass:input-connect', { dtlsParameters: {} });
    expect(viewer.last()[0]).toBe('controlpass:input-connected');
  });

  const both = async (p: Awaited<ReturnType<typeof granted>>) => {
    await p.host.send('controlpass:input-open');
    await p.viewer.send('controlpass:input-open');
    await p.produce();
    expect(mockTransports.map(t => t.closed)).toEqual([false, false]);
  };
  test.each([
    ['the host revokes', (p: Awaited<ReturnType<typeof granted>>) => p.host.send('controlpass:end')],
    ['the controller releases', p => p.viewer.send('controlpass:end')],
    ['the host leaves voice', p => p.host.leaveControllerPassForChannel!(p.channelId)],
    ['the controller disconnects', p => p.viewer.send('disconnect')],
    ['one transport dies', async () => { mockTransports[1]!.state!('failed'); }],
  ] as [string, (p: Awaited<ReturnType<typeof granted>>) => Promise<void>][])('both transports close at once when %s', async (_why, end) => {
    const p = await granted();
    await both(p);
    await end(p);
    expect(mockTransports.map(t => t.closed)).toEqual([true, true]);
  });

  test('revocation cuts the path even while the store is down', async () => {
    const p = await granted();
    await both(p);
    jest.spyOn(cache, 'withKeyLock').mockRejectedValueOnce(new Error('store down'));
    await p.host.send('controlpass:end');
    expect(mockTransports.map(t => t.closed)).toEqual([true, true]);
  });

  test('an unrelated grant id or a third person does not close the path', async () => {
    const p = await granted();
    await both(p);
    await p.connect('sock-joe', 'joe').send('controlpass:end');
    await p.host.send('controlpass:end', { grantId: 'g0' });
    expect(mockTransports.map(t => t.closed)).toEqual([false, false]);
  });

  test('the grant expiry closes the path with nobody asking', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const p = await granted(5_000);
    await both(p);
    jest.advanceTimersByTime(4_999);
    expect(mockTransports.map(t => t.closed)).toEqual([false, false]);
    jest.advanceTimersByTime(1);
    expect(mockTransports.map(t => t.closed)).toEqual([true, true]);
  });

  test('a grant that ends while its transport is being created leaves nothing open', async () => {
    const p = await granted();
    mockBeforeCreate = () => p.host.send('controlpass:end');
    await p.viewer.send('controlpass:input-open');
    expect(p.viewer.last()[1]).toMatchObject({ code: 'GRANT_ENDED' });
    expect(mockTransports.map(t => t.closed)).toEqual([true]);
  });

  test('a media peer that is another account does not count as the granted party', async () => {
    const { channelId, host } = await granted();
    (sfuRooms.get(channelId) as unknown as { peers: Map<string, unknown> }).peers.set(host.id, { userId: 'mallory' });
    await host.send('controlpass:input-open');
    expect(host.last()[1]).toMatchObject({ code: 'NOT_ON_MEDIA_SERVER' });
  });

  test('a grant removed by another node during the open leaves nothing open', async () => {
    const p = await granted();
    // The other node only changes the shared record; this node is told nothing.
    mockBeforeCreate = () => cache.delAuthoritative(`controlpass:room:${p.channelId}`);
    await p.viewer.send('controlpass:input-open');
    expect(p.viewer.last()[1]).toMatchObject({ code: 'GRANT_ENDED' });
    expect(mockTransports.map(t => t.closed)).toEqual([true]);
  });

  test('both ends becoming ready at the same moment subscribe the host once', async () => {
    const p = await granted();
    await p.viewer.send('controlpass:input-open');
    await Promise.all([p.host.send('controlpass:input-open'), new Promise<void>((done) => { mockAfterCreate = () => { void p.produce().then(done); }; })]);
    expect(p.host.count('controlpass:input-consume')).toBe(1);
    expect(mockTransports.flatMap(t => t.consumed)).toHaveLength(1);
  });

  test('nothing about the input path is logged', async () => {
    mockWarn.mockClear();
    const p = await granted();
    await both(p);
    await p.host.send('controlpass:end');
    expect(mockWarn).not.toHaveBeenCalled();
  });
});
