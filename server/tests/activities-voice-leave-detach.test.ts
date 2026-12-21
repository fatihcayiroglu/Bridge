// server/tests/activities-voice-leave-detach.test.ts
//
// ════════════════════════════════════════════════════════════════════════════
// SES ODASINDAN AYRILMA = AKTİVİTE KATILIMININ SONU
// ════════════════════════════════════════════════════════════════════════════
//
// ÖLÇÜLEN KUSUR
// `activity:leave` ve `disconnect` yolları watch/draw/chess katılımını
// temizliyordu; `voice:leave` yolu temizlemiyordu. Ses kanalından ayrılan
// kullanıcı, aktivite oturumunda KATILIMCI olarak kalıyordu:
//
//   · `participants` listesinde hayalet kullanıcı görünüyordu;
//   · `participantSockets` hâlâ o soketi taşıyordu, yani katılımcı sayısı
//     ve host devri yanlış hesaplanıyordu;
//   · oturum sahibi (host) ses kanalından çıktığında aktivite KAPANMIYOR,
//     `activity:ended` yayınlanmıyor, kanalda yetim oturum kalıyordu.
//
// Ürün kuralı: aktiviteler bir SES ODASI özelliğidir ve yetki
// `voice:<channelId>` odasından türetilir (`_authorizeActivityChannel`). Bir
// soket o odadan çıktığında (açık ayrılma, başka kanala geçiş, tahliye veya
// bağlantı kopması) o soketin aktivite katılımı da sona ermelidir.
//
// Bu dosya iki sözleşmeyi kilitler:
//   1. `leaveVoice` — ses ayrılmasının TEK darboğazı — aktivite temizliğini
//      çağırır ve temizlik patlasa bile ses ayrılmasını düşürmez.
//   2. `registerActivityHandlers` bu temizliği sokete bağlar; yalnız o
//      soketin GERÇEKTEN katıldığı kanalı bırakır.

'use strict';
process.env.NODE_ENV = 'test';
delete process.env.REDIS_URL;

const mockValidate = jest.fn(() => ({ valid: true }));
const mockResolvePerms = jest.fn();
const mockHasPerm = jest.fn();
const mockFindChannel = jest.fn();

jest.mock('../middleware/validate', () => ({
  validateSocketPayload: (...a: unknown[]) => mockValidate(...(a as [])),
  socketSchemas: { activityStart: {}, activityJoin: {}, activityChannelId: {}, voiceJoin: {} },
}));
jest.mock('../lib/permissions', () => ({
  resolvePermissions: (...a: unknown[]) => mockResolvePerms(...(a as [])),
  hasPermission: (...a: unknown[]) => mockHasPerm(...(a as [])),
  PERMS: { VIEW_CHANNELS: 0x400, CONNECT: 0x100 },
}));
jest.mock('../db/repositories', () => ({
  Channels: { findById: (...a: unknown[]) => mockFindChannel(...(a as [])) },
  Members: { findOne: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../music', () => ({
  readMusicQueue: jest.fn(async () => ({ current: null, queue: [] })),
}));
jest.mock('../lib/redisAdapter', () => ({
  isRedisAvailable: () => false,
  cache: { withKeyLock: (_k: string, fn: () => unknown) => fn() },
}));

const mockDetachWatch = jest.fn().mockResolvedValue(true);
const mockEndWatch = jest.fn().mockResolvedValue(undefined);
const mockDetachDraw = jest.fn().mockResolvedValue(true);
const mockEndDraw = jest.fn().mockResolvedValue(undefined);
const mockEndChess = jest.fn().mockResolvedValue(undefined);

jest.mock('../socket/handlers/activities/watch-together', () => ({
  registerWatchTogetherHandlers: jest.fn(),
  detachWatchSocket: (...a: unknown[]) => mockDetachWatch(...(a as [])),
  endWatchSession: (...a: unknown[]) => mockEndWatch(...(a as [])),
}));
jest.mock('../socket/handlers/activities/draw-together', () => ({
  registerDrawTogetherHandlers: jest.fn(),
  detachDrawSocket: (...a: unknown[]) => mockDetachDraw(...(a as [])),
  endDrawSession: (...a: unknown[]) => mockEndDraw(...(a as [])),
}));
jest.mock('../socket/handlers/activities/chess-arbiter', () => ({
  registerChessHandlers: jest.fn(),
  endChessSession: (...a: unknown[]) => mockEndChess(...(a as [])),
}));

import { registerActivityHandlers, getActivitySession } from '../socket/handlers/activities';
import { activityStore } from '../socket/handlers/activity-store';
import { leaveVoice } from '../socket/handlers/voice';
import type { HandlerSocket } from '../socket/handler-contracts';

type Emitted = { ev: string; data: unknown; room?: string };

let socketSeq = 0;
function makeSocket(options: { inVoice?: boolean } = {}) {
  const handlers: Record<string, (p: unknown) => unknown> = {};
  const emitted: Emitted[] = [];
  return {
    id: `voice-detach-${++socketSeq}`,
    rooms: {
      has: jest.fn((room: string) => (options.inVoice ?? true) && room.startsWith('voice:')),
      set: new Set<string>(),
    },
    currentVoiceChannel: 'ch-x' as string | null,
    currentVoiceServer: 'srv-1' as string | null,
    leaveActivitiesForChannel: undefined as HandlerSocket['leaveActivitiesForChannel'],
    on(ev: string, fn: (p: unknown) => unknown) { handlers[ev] = fn; },
    emit(ev: string, data?: unknown) { emitted.push({ ev, data }); },
    join() {}, leave() {},
    to() { return { emit: jest.fn() }; },
    _emitted: emitted,
    _handlers: handlers,
    async _trigger(ev: string, payload?: unknown) { return handlers[ev]?.(payload); },
  };
}

function makeIo() {
  const emitted: Emitted[] = [];
  return {
    _emitted: emitted,
    to(room: string) { return { emit(ev: string, data?: unknown) { emitted.push({ ev, data, room }); } }; },
  };
}

let channelSeq = 0;
const uniqueChannel = () => `ch-detach-${Date.now()}-${++channelSeq}`;

const eventsOf = (io: ReturnType<typeof makeIo>, ev: string) => io._emitted.filter(e => e.ev === ev);

beforeEach(() => {
  jest.clearAllMocks();
  activityStore._localSessions_TEST_ONLY.clear();
  mockValidate.mockReturnValue({ valid: true });
  mockResolvePerms.mockResolvedValue(0xffffffff);
  mockHasPerm.mockReturnValue(true);
  mockFindChannel.mockResolvedValue({ serverId: 'srv-1' });
});

async function startAsHost(userId = 'host') {
  const ch = uniqueChannel();
  const io = makeIo();
  const socket = makeSocket();
  registerActivityHandlers(socket as never, io as never, userId);
  await socket._trigger('activity:start', { activityId: 'chess', channelId: ch, serverId: 'srv-1' });
  expect(getActivitySession(ch)).toBeDefined();
  return { ch, io, socket };
}

describe('leaveVoice calls the owning activity cleanup', () => {
  it('invokes the socket hook for the channel being left', async () => {
    const hook = jest.fn().mockResolvedValue(undefined);
    const socket = makeSocket();
    socket.leaveActivitiesForChannel = hook;
    const io = makeIo();

    await leaveVoice(socket as never, 'ch-lv', 'srv-1', io as never);

    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith('ch-lv');
  });

  it('a failing activity cleanup never breaks the voice departure', async () => {
    const hook = jest.fn().mockRejectedValue(new Error('activity store down'));
    const socket = makeSocket();
    socket.leaveActivitiesForChannel = hook;
    const io = makeIo();

    await expect(leaveVoice(socket as never, 'ch-lv-err', 'srv-1', io as never)).resolves.toBeUndefined();
    expect(hook).toHaveBeenCalledWith('ch-lv-err');
    expect(socket.currentVoiceChannel).toBeNull();
  });

  it('leaving without a registered hook stays a no-op voice departure', async () => {
    const socket = makeSocket();
    const io = makeIo();
    await expect(leaveVoice(socket as never, 'ch-lv-none', 'srv-1', io as never)).resolves.toBeUndefined();
  });
});

describe('activity participation does not outlive the voice room', () => {
  it('the host leaving voice ends the activity and publishes activity:ended', async () => {
    const { ch, io, socket } = await startAsHost();

    await socket.leaveActivitiesForChannel!(ch);

    expect(getActivitySession(ch)).toBeUndefined();
    expect(eventsOf(io, 'activity:ended')).toHaveLength(1);
    expect(mockEndWatch).toHaveBeenCalledWith(ch, expect.anything());
    expect(mockEndDraw).toHaveBeenCalledWith(ch, expect.anything());
    expect(mockEndChess).toHaveBeenCalledWith(ch);
  });

  it('a guest leaving voice keeps the host activity alive and detaches only that socket', async () => {
    const ch = uniqueChannel();
    const io = makeIo();
    const host = makeSocket();
    registerActivityHandlers(host as never, io as never, 'host');
    await host._trigger('activity:start', { activityId: 'chess', channelId: ch, serverId: 'srv-1' });

    const guest = makeSocket();
    registerActivityHandlers(guest as never, io as never, 'guest');
    await guest._trigger('activity:join', {
      channelId: ch,
      sessionId: getActivitySession(ch)!.sessionId,
    });
    expect([...getActivitySession(ch)!.participants].sort()).toEqual(['guest', 'host']);

    await guest.leaveActivitiesForChannel!(ch);

    expect(getActivitySession(ch)).toBeDefined();
    expect([...getActivitySession(ch)!.participants]).toEqual(['host']);
    expect(eventsOf(io, 'activity:ended')).toHaveLength(0);
    expect(mockDetachWatch).toHaveBeenCalledWith(ch, guest.id, expect.anything());
    expect(mockDetachDraw).toHaveBeenCalledWith(ch, guest.id, expect.anything());
  });

  it('a channel this socket never joined is not touched', async () => {
    const { io, socket } = await startAsHost();
    // activity:start itself ends stale aux sessions, so compare against that.
    const endsBefore = mockEndWatch.mock.calls.length;

    await socket.leaveActivitiesForChannel!(uniqueChannel());

    expect(io._emitted).toHaveLength(1); // only the initial activity:started
    expect(mockEndWatch.mock.calls.length).toBe(endsBefore);
  });

  it('a foreign channel id cannot end another activity (hook is scoped to joined channels)', async () => {
    const { ch, io, socket } = await startAsHost();
    const other = uniqueChannel();
    const otherIo = makeIo();
    const stranger = makeSocket();
    registerActivityHandlers(stranger as never, otherIo as never, 'stranger');
    await stranger._trigger('activity:start', { activityId: 'chess', channelId: other, serverId: 'srv-1' });
    expect(getActivitySession(other)).toBeDefined();

    await socket.leaveActivitiesForChannel!(other);

    expect(getActivitySession(other)).toBeDefined();
    expect(eventsOf(otherIo, 'activity:ended')).toHaveLength(0);
    expect(getActivitySession(ch)).toBeDefined(); // and its own session is still live too
    expect(eventsOf(io, 'activity:ended')).toHaveLength(0);
  });

  it('calling the hook twice is idempotent', async () => {
    const { ch, io, socket } = await startAsHost();

    await socket.leaveActivitiesForChannel!(ch);
    await socket.leaveActivitiesForChannel!(ch);

    expect(getActivitySession(ch)).toBeUndefined();
    expect(eventsOf(io, 'activity:ended')).toHaveLength(1);
  });
});
