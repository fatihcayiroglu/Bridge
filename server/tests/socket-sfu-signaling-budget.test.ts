// SFU signaling and the per-user socket event budget.
//
// Every remote producer costs a receiving client two events (sfu:consume + sfu:resume-consumer), and a join
// costs ~7 more. All of them used to share the general `*` budget (200 per user per minute) with chat, typing
// and presence, and the global gate drops an event SILENTLY. A user joining a 60-person room with cameras
// (120 producers -> 247 events in seconds) lost consumers without any error: peers they simply never heard.
//
// The fix gives SFU signaling its own bucket (still bounded, so a flood is still cut off) and keeps it out of the
// general one. These tests hold both halves: legitimate large-room joins pass, a flood beyond the SFU bucket is
// stopped, the SFU traffic does not starve chat, and non-SFU events keep their existing limits.
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
  createLogger: () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { createRateLimitedSocket, SOCKET_RL, _socketRateStore } from '../socket/socketRateLimit';

beforeEach(() => _socketRateStore.clear());

let n = 0;
const user = () => `sfu-budget-${++n}-${Date.now()}`;
function fakeSocket() {
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  return {
    emit: jest.fn(),
    on: jest.fn((ev: string, h: (...a: unknown[]) => unknown) => { handlers.set(ev, h); }),
    fire: async (ev: string, ...a: unknown[]) => handlers.get(ev)?.(...a),
  };
}
const SFU_EVENTS = ['sfu:get-rtp-capabilities', 'sfu:join', 'sfu:create-transport', 'sfu:connect-transport',
  'sfu:produce', 'sfu:consume', 'sfu:resume-consumer'];

function wire(uid: string) {
  const s = fakeSocket();
  const p = createRateLimitedSocket(s as never, uid);
  const ran: Record<string, number> = {};
  for (const ev of [...SFU_EVENTS, 'message:send', 'typing:start', 'presence:update']) {
    ran[ev] = 0;
    p.on(ev, (() => { ran[ev] = (ran[ev] ?? 0) + 1; }) as never);
  }
  return { s, ran };
}

describe('SFU signaling budget', () => {
  it('a legitimate join of a 60-person camera room runs every SFU handler', async () => {
    const { s, ran } = wire(user());
    for (const ev of ['sfu:get-rtp-capabilities', 'sfu:join', 'sfu:create-transport', 'sfu:create-transport',
      'sfu:connect-transport', 'sfu:connect-transport', 'sfu:produce']) await s.fire(ev, {});
    for (let i = 0; i < 120; i++) { await s.fire('sfu:consume', {}); await s.fire('sfu:resume-consumer', {}); }
    expect(ran['sfu:consume']).toBe(120);
    expect(ran['sfu:resume-consumer']).toBe(120);
    expect(ran['sfu:produce']).toBe(1);
    expect(s.emit).not.toHaveBeenCalledWith('error:ratelimit', expect.anything());
  });

  it('after a large-room join the same user can still chat (SFU traffic does not consume the general budget)', async () => {
    const { s, ran } = wire(user());
    for (let i = 0; i < 150; i++) { await s.fire('sfu:consume', {}); await s.fire('sfu:resume-consumer', {}); }
    for (let i = 0; i < 10; i++) await s.fire('message:send', {});
    expect(ran['message:send']).toBe(10);
  });

  it('a flood of SFU signaling beyond its own bucket is still cut off', async () => {
    const { s, ran } = wire(user());
    const max = SOCKET_RL['sfu:*']!.max;
    for (let i = 0; i < max + 50; i++) await s.fire('sfu:resume-consumer', {});
    expect(ran['sfu:resume-consumer']).toBe(max);
  });

  it('non-SFU events keep the existing general budget (no protection weakened)', async () => {
    const { s, ran } = wire(user());
    const max = SOCKET_RL['*']!.max;
    for (let i = 0; i < max + 20; i++) await s.fire('presence:update', {});
    expect(ran['presence:update']).toBe(max);
  });

  it('the SFU bucket is per user: one user\'s flood does not block another user', async () => {
    const a = wire(user());
    const b = wire(user());
    const max = SOCKET_RL['sfu:*']!.max;
    for (let i = 0; i < max + 10; i++) await a.s.fire('sfu:consume', {});
    await b.s.fire('sfu:consume', {});
    expect(b.ran['sfu:consume']).toBe(1);
  });

  it('boundary: exactly max SFU events pass, the next one is refused and reported to the client', async () => {
    const { s, ran } = wire(user());
    const max = SOCKET_RL['sfu:*']!.max;
    for (let i = 0; i < max; i++) await s.fire('sfu:consume', {});
    expect(ran['sfu:consume']).toBe(max);
    expect(s.emit).not.toHaveBeenCalledWith('error:ratelimit', expect.anything());
    await s.fire('sfu:consume', {});
    expect(ran['sfu:consume']).toBe(max);
    expect(s.emit).toHaveBeenCalledWith('error:ratelimit', expect.objectContaining({ event: 'sfu:consume' }));
  });

  it('reconnect storms do not reset the budget: a new socket for the same user shares the bucket', async () => {
    const uid = user();
    const max = SOCKET_RL['sfu:*']!.max;
    const first = wire(uid);
    for (let i = 0; i < max; i++) await first.s.fire('sfu:join', {});
    const second = wire(uid); // same user, fresh connection
    await second.s.fire('sfu:join', {});
    expect(second.ran['sfu:join']).toBe(0);
  });

  it('the window expires: after windowMs the same user is accepted again', async () => {
    const { s, ran } = wire(user());
    const { max, windowMs } = SOCKET_RL['sfu:*']!;
    const t0 = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      for (let i = 0; i < max + 1; i++) await s.fire('sfu:consume', {});
      expect(ran['sfu:consume']).toBe(max);
      clock.mockReturnValue(t0 + windowMs + 1);
      await s.fire('sfu:consume', {});
      expect(ran['sfu:consume']).toBe(max + 1);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('Draw Together budget', () => {
  it('a minute of drawing leaves chat and the general budget alone, and a flood is still cut off', async () => {
    const s = fakeSocket();
    const p = createRateLimitedSocket(s as never, user());
    const ran: Record<string, number> = { 'draw:cursor': 0, 'draw:stroke': 0, 'draw:stroke-end': 0, 'message:send': 0 };
    for (const ev of Object.keys(ran)) p.on(ev, (() => { ran[ev]! += 1; }) as never);
    // The page sends at most ten of each per second.
    for (let i = 0; i < 600; i++) { await s.fire('draw:cursor', {}); await s.fire('draw:stroke', {}); }
    await s.fire('draw:stroke-end', {});
    await s.fire('message:send', {});
    expect(ran).toEqual({ 'draw:cursor': 600, 'draw:stroke': 600, 'draw:stroke-end': 1, 'message:send': 1 });
    for (let i = 0; i < 400; i++) await s.fire('draw:stroke', {});
    expect(ran['draw:stroke']).toBe(SOCKET_RL['draw:stroke']!.max);
  });
});
