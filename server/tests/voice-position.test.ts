// P8-06 / X-P8-D — spatial voice relay: only inside the sender's own voice room, validated, authenticated identity,
// nothing stored; its own rate bucket so moving on the map cannot starve chat.
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
  createLogger: () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { parseVoicePosition, registerVoicePositionHandlers, VOICE_MAP_SIZE } from '../socket/handlers/voice-position';
import { SOCKET_RL, _socketRateStore, createRateLimitedSocket, socketRateCheck } from '../socket/socketRateLimit';

type Emitted = { room: string; event: string; payload: unknown };

function fakeSocket(rooms: string[]) {
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  const emitted: Emitted[] = [];
  const socket = {
    id: 'sock-1',
    rooms: new Set(rooms),
    emit: jest.fn(),
    on: jest.fn((event: string, handler: (...a: unknown[]) => unknown) => { handlers.set(event, handler); }),
    join: jest.fn(),
    leave: jest.fn(),
    to: jest.fn((room: string) => ({ emit: (event: string, payload: unknown) => { emitted.push({ room, event, payload }); } })),
  };
  return { socket, emitted, fire: async (event: string, ...args: unknown[]) => handlers.get(event)?.(...args) };
}

function setup(rooms = ['voice:ch-1']) {
  const f = fakeSocket(rooms);
  registerVoicePositionHandlers(f.socket as never, {} as never, { _id: 'user-a' });
  return f;
}

describe('parseVoicePosition', () => {
  test('accepts and rounds a position inside the map', () => {
    expect(parseVoicePosition({ channelId: 'ch-1', x: 10.4, y: 999.6 })).toEqual({ channelId: 'ch-1', x: 10, y: 1000 });
    expect(parseVoicePosition({ channelId: 'ch-1', x: 0, y: VOICE_MAP_SIZE })).toEqual({ channelId: 'ch-1', x: 0, y: 1000 });
  });

  test.each([
    null, 'x', [], { channelId: '', x: 1, y: 1 }, { channelId: 'c'.repeat(129), x: 1, y: 1 }, { channelId: 7, x: 1, y: 1 },
    { channelId: 'ch', x: '1', y: 1 }, { channelId: 'ch', x: Number.NaN, y: 1 }, { channelId: 'ch', x: 1, y: Infinity },
    { channelId: 'ch', x: -0.1, y: 1 }, { channelId: 'ch', x: 1, y: 1000.1 }, { channelId: 'ch', x: 1 },
  ])('refuses %p', (raw) => {
    expect(parseVoicePosition(raw)).toBeNull();
  });
});

describe('voice position relay', () => {
  test('relays a member position to its voice room with the authenticated user id (a client userId is ignored)', async () => {
    const { fire, emitted } = setup();
    await fire('voice:position', { channelId: 'ch-1', x: 100.2, y: 200, userId: 'spoofed' });
    expect(emitted).toEqual([{ room: 'voice:ch-1', event: 'voice:position', payload: { channelId: 'ch-1', x: 100, y: 200, userId: 'user-a' } }]);
  });

  test('a socket outside that voice room can neither inject nor ask (no relay at all)', async () => {
    const { fire, emitted } = setup(['voice:other', 'channel:ch-1', 'server:s-1']);
    await fire('voice:position', { channelId: 'ch-1', x: 1, y: 1 });
    await fire('voice:position:clear', { channelId: 'ch-1' });
    await fire('voice:position:request', { channelId: 'ch-1' });
    expect(emitted).toEqual([]);
  });

  test('invalid payloads are dropped without a relay or a crash', async () => {
    const { fire, emitted, socket } = setup();
    for (const raw of [undefined, null, 'x', { channelId: 'ch-1', x: 5000, y: 1 }]) await fire('voice:position', raw);
    for (const raw of [undefined, { channelId: 3 }, { channelId: '' }]) {
      await fire('voice:position:clear', raw);
      await fire('voice:position:request', raw);
    }
    expect(emitted).toEqual([]);
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  test('clear and request are relayed to the same room, with no position or other identity', async () => {
    const { fire, emitted } = setup();
    await fire('voice:position:clear', { channelId: 'ch-1', userId: 'spoofed' });
    await fire('voice:position:request', { channelId: 'ch-1', x: 1 });
    expect(emitted).toEqual([
      { room: 'voice:ch-1', event: 'voice:position:clear', payload: { channelId: 'ch-1', userId: 'user-a' } },
      { room: 'voice:ch-1', event: 'voice:position:request', payload: { channelId: 'ch-1' } },
    ]);
  });
});

describe('voice position rate bucket', () => {
  beforeEach(() => _socketRateStore.clear());
  const proxySocket = () => {
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const s = { id: 's', emit: jest.fn(), on: jest.fn((e: string, h: (...a: unknown[]) => unknown) => { handlers.set(e, h); }) };
    return { s, fire: async (e: string, ...a: unknown[]) => handlers.get(e)?.(...a) };
  };

  test('positions do not use the shared bucket: an exhausted chat budget does not block them, and they do not consume it', async () => {
    const user = `u-${Date.now()}-a`;
    for (let i = 0; i <= SOCKET_RL['*']!.max; i++) await socketRateCheck(user, '*');
    const { s, fire } = proxySocket();
    const p = createRateLimitedSocket(s as never, user);
    const handler = jest.fn();
    p.on('voice:position', handler as never);
    await fire('voice:position', { channelId: 'c', x: 1, y: 1 });
    expect(handler).toHaveBeenCalledTimes(1);

    const fresh = `u-${Date.now()}-b`;
    const q = proxySocket();
    const chat = jest.fn();
    const pq = createRateLimitedSocket(q.s as never, fresh);
    pq.on('voice:position', jest.fn() as never);
    pq.on('chat-ish', chat as never);
    for (let i = 0; i < 250; i++) await q.fire('voice:position', { channelId: 'c', x: i % 1000, y: 1 });
    await q.fire('chat-ish');
    expect(chat).toHaveBeenCalledTimes(1);
  });

  test('positions are still bounded by their own bucket', async () => {
    const user = `u-${Date.now()}-c`;
    for (let i = 0; i <= SOCKET_RL['voice:position']!.max; i++) await socketRateCheck(user, 'voice:position');
    const { s, fire } = proxySocket();
    const handler = jest.fn();
    createRateLimitedSocket(s as never, user).on('voice:position', handler as never);
    await fire('voice:position', { channelId: 'c', x: 1, y: 1 });
    expect(handler).not.toHaveBeenCalled();
    expect(s.emit).toHaveBeenCalledWith('error:ratelimit', expect.objectContaining({ event: 'voice:position' }));
  });
});

describe('P8-06 team radio relay', () => {
  test('relays a valid team and push-to-radio state to the voice room with the authenticated id', async () => {
    const { fire, emitted } = setup();
    await fire('voice:radio', { channelId: 'ch-1', team: 'red', transmitting: true, userId: 'spoofed' });
    await fire('voice:radio', { channelId: 'ch-1', team: null, transmitting: true });
    expect(emitted).toEqual([
      { room: 'voice:ch-1', event: 'voice:radio', payload: { channelId: 'ch-1', team: 'red', transmitting: true, userId: 'user-a' } },
      { room: 'voice:ch-1', event: 'voice:radio', payload: { channelId: 'ch-1', team: null, transmitting: false, userId: 'user-a' } },
    ]);
  });

  test('refuses unknown teams, non-boolean flags, bad payloads and sockets outside the room', async () => {
    const { fire, emitted } = setup();
    for (const raw of [null, 'x', { channelId: 'ch-1', team: 'purple', transmitting: true }, { channelId: 'ch-1', team: 'red', transmitting: 1 },
      { channelId: 'ch-1', transmitting: false }, { channelId: 5, team: 'red', transmitting: false }]) await fire('voice:radio', raw);
    expect(emitted).toEqual([]);
    const outside = setup(['voice:other']);
    await outside.fire('voice:radio', { channelId: 'ch-1', team: 'blue', transmitting: true });
    expect(outside.emitted).toEqual([]);
  });

  test('has its own bounded rate bucket', () => {
    expect(SOCKET_RL['voice:radio']).toEqual(expect.objectContaining({ max: 120 }));
  });
});
