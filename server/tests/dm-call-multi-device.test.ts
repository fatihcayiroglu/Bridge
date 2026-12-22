// server/tests/dm-call-multi-device.test.ts
//
// A person being called rings on every device. When one of them answers or
// declines, the others must stop: they would otherwise keep ringing, and a
// late "accept" on one of them is refused by the server without a reply, which
// leaves that device "connecting" with its microphone open.

'use strict';
process.env.NODE_ENV = 'test';
delete process.env.REDIS_URL;

type Call = { callId: string; callerId: string; calleeId: string; type: string; status: string; startedAt: number };
const calls = new Map<string, Call>();
const callStore = {
  get: jest.fn(async (id: string) => calls.get(id) ?? null),
  set: jest.fn(async (call: Call) => { calls.set(call.callId, call); }),
  del: jest.fn(async (id: string) => { calls.delete(id); }),
  withLock: jest.fn(async <T>(_id: string, fn: () => Promise<T>) => fn()),
};

jest.mock('../db/repositories', () => ({ Dms: {}, GroupDms: {}, Users: { findById: jest.fn() } }));
jest.mock('../lib/dmAccessPolicy', () => ({ evaluateDmAccess: jest.fn(), isDmBlocked: jest.fn(async () => false) }));
jest.mock('../lib/redisAdapter', () => ({ cache: { slidingWindowCount: jest.fn(async () => 1) } }));
jest.mock('../socket/handlers/dm-call-store', () => ({ dmCallStore: callStore }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import type { Server, Socket } from 'socket.io';
import { registerDmHandlers } from '../socket/handlers/dm';

type Emission = { event: string; payload?: unknown; room?: string };
const ME = 'user-callee';
const CALLER = 'user-caller';

function device(userId = ME) {
  const handlers = new Map<string, (payload?: unknown) => Promise<void>>();
  const self: Emission[] = [];
  const otherDevices: Emission[] = [];   // socket.to(room) excludes the emitting socket
  const everyone: Emission[] = [];       // io.to(room)
  const socket = {
    id: 'sock-1', data: {}, rooms: new Set(['sock-1']),
    on(event: string, fn: (payload?: unknown) => Promise<void>) { handlers.set(event, fn); },
    emit(event: string, payload?: unknown) { self.push({ event, payload }); return true; },
    join() {}, leave() {},
    to(room: string) { return { emit(event: string, payload?: unknown) { otherDevices.push({ room, event, payload }); return true; } }; },
  };
  const io = { to(room: string) { return { emit(event: string, payload?: unknown) { everyone.push({ room, event, payload }); return true; } }; } };
  registerDmHandlers(socket as unknown as Socket, io as unknown as Server, { _id: userId, username: 'u', displayName: 'U', avatarColor: '#111' } as never, new Map());
  return { self, otherDevices, everyone, send: async (event: string, payload?: unknown) => { await handlers.get(event)?.(payload); } };
}

const ringing = (): Call => ({ callId: 'call-1', callerId: CALLER, calleeId: ME, type: 'voice', status: 'ringing', startedAt: 1 });

beforeEach(() => {
  calls.clear();
  calls.set('call-1', ringing());
});

describe('DM call on several devices of the person being called', () => {
  it('answering tells the other devices to stop, not the answering one', async () => {
    const answering = device();
    await answering.send('dm:call:accept', { callId: 'call-1' });

    expect(answering.otherDevices).toEqual([
      { room: `user:${ME}`, event: 'dm:call:ended', payload: { callId: 'call-1', reason: 'answered_elsewhere' } },
    ]);
    expect(answering.self.map((e) => e.event)).toEqual(['dm:call:ready']);
    expect(answering.everyone.filter((e) => e.event === 'dm:call:ended')).toEqual([]);
    expect(calls.get('call-1')?.status).toBe('active');
  });

  it('declining tells the other devices to stop and the caller that it was declined', async () => {
    const declining = device();
    await declining.send('dm:call:decline', { callId: 'call-1' });

    expect(declining.otherDevices).toEqual([
      { room: `user:${ME}`, event: 'dm:call:ended', payload: { callId: 'call-1', reason: 'declined_elsewhere' } },
    ]);
    expect(declining.everyone).toEqual([{ room: `user:${CALLER}`, event: 'dm:call:declined', payload: { callId: 'call-1' } }]);
  });

  it('a caller who gives up while ringing does not signal its own devices as if it had been answered', async () => {
    const caller = device(CALLER);
    await caller.send('dm:call:decline', { callId: 'call-1' });

    expect(caller.otherDevices).toEqual([]);
  });

  it('a late or foreign accept changes nothing and silences nobody', async () => {
    calls.set('call-1', { ...ringing(), status: 'active' });
    const late = device();
    await late.send('dm:call:accept', { callId: 'call-1' });
    const stranger = device('user-stranger');
    await stranger.send('dm:call:accept', { callId: 'call-1' });

    expect([...late.otherDevices, ...stranger.otherDevices]).toEqual([]);
    expect([...late.self, ...stranger.self]).toEqual([]);
  });
});
