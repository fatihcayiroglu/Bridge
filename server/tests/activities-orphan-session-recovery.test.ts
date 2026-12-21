// server/tests/activities-orphan-session-recovery.test.ts
//
// ════════════════════════════════════════════════════════════════════════════
// YETİM AKTİVİTE OTURUMU — KANALI 6 SAAT KİLİTLEMEZ
// ════════════════════════════════════════════════════════════════════════════
//
// ÖLÇÜLEN KUSUR
// Aktivite oturumu Redis'te 6 saat TTL ile yaşıyor ve `activity:start` mevcut
// bir oturum gördüğünde koşulsuz reddediyor
// ("Bu kanalda zaten bir aktivite aktif."). Bir düğüm çökerse, süreç öldürülürse
// ya da Redis bağlantısı kopsa `disconnect` hiç çalışmaz; geride hiçbir canlı
// soketi olmayan bir oturum kalır. Sonuç: o kanalda **6 saat boyunca yeni
// aktivite başlatılamaz** — kullanıcı için "aktivite bozuk" görünür.
//
// KURAL
// Bir oturum ancak GERÇEKTEN canlı bir katılımcı soketi varsa "aktif"tir.
// `participantSockets` içindeki soketlerin hiçbiri artık `voice:<channelId>`
// odasında değilse oturum yetimdir ve yeni başlatma onu devralır.
//
// GÜVENLİ TARAF (fail-safe)
//   · Soket sahipliği taşımayan eski (legacy) oturumlar DEVRALINMAZ.
//   · Canlılık sorgusu yapılamıyorsa (`io.in` yok ya da hata verdi) oturum
//     AKTİF sayılır. Şüphede kalan taraf reddetmektir; yanlış devralma canlı
//     bir oyunu ortasından keserdi.

'use strict';
process.env.NODE_ENV = 'test';
delete process.env.REDIS_URL;

const mockValidate = jest.fn(() => ({ valid: true }));
const mockResolvePerms = jest.fn();
const mockHasPerm = jest.fn();
const mockFindChannel = jest.fn();

jest.mock('../middleware/validate', () => ({
  validateSocketPayload: (...a: unknown[]) => mockValidate(...(a as [])),
  socketSchemas: { activityStart: {}, activityJoin: {}, activityChannelId: {} },
}));
jest.mock('../lib/permissions', () => ({
  resolvePermissions: (...a: unknown[]) => mockResolvePerms(...(a as [])),
  hasPermission: (...a: unknown[]) => mockHasPerm(...(a as [])),
  PERMS: { VIEW_CHANNELS: 0x400, CONNECT: 0x100 },
}));
jest.mock('../db/repositories', () => ({
  Channels: { findById: (...a: unknown[]) => mockFindChannel(...(a as [])) },
}));
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockEndWatch = jest.fn().mockResolvedValue(undefined);
const mockEndDraw = jest.fn().mockResolvedValue(undefined);
const mockEndChess = jest.fn().mockResolvedValue(undefined);

jest.mock('../socket/handlers/activities/watch-together', () => ({
  registerWatchTogetherHandlers: jest.fn(),
  detachWatchSocket: jest.fn().mockResolvedValue(false),
  endWatchSession: (...a: unknown[]) => mockEndWatch(...(a as [])),
}));
jest.mock('../socket/handlers/activities/draw-together', () => ({
  registerDrawTogetherHandlers: jest.fn(),
  detachDrawSocket: jest.fn().mockResolvedValue(false),
  endDrawSession: (...a: unknown[]) => mockEndDraw(...(a as [])),
}));
jest.mock('../socket/handlers/activities/chess-arbiter', () => ({
  registerChessHandlers: jest.fn(),
  endChessSession: (...a: unknown[]) => mockEndChess(...(a as [])),
}));

import { registerActivityHandlers, getActivitySession } from '../socket/handlers/activities';
import { activityStore, type ActivitySession } from '../socket/handlers/activity-store';

type Emitted = { ev: string; data: unknown; room?: string };

let socketSeq = 0;
function makeSocket() {
  const handlers: Record<string, (p: unknown) => unknown> = {};
  const emitted: Emitted[] = [];
  return {
    id: `orphan-socket-${++socketSeq}`,
    rooms: { has: (room: string) => room.startsWith('voice:') },
    on(ev: string, fn: (p: unknown) => unknown) { handlers[ev] = fn; },
    emit(ev: string, data?: unknown) { emitted.push({ ev, data }); },
    join() {}, leave() {},
    to() { return { emit: jest.fn() }; },
    _emitted: emitted,
    _handlers: handlers,
    async _trigger(ev: string, payload?: unknown) { return handlers[ev]?.(payload); },
  };
}

type LiveIds = string[] | Error | 'unsupported';
function makeIo(liveIds: LiveIds = []) {
  const emitted: Emitted[] = [];
  const io: Record<string, unknown> = {
    _emitted: emitted,
    to(room: string) { return { emit(ev: string, data?: unknown) { emitted.push({ ev, data, room }); } }; },
  };
  if (liveIds !== 'unsupported') {
    io.in = (room: string) => ({
      fetchSockets: async () => {
        if (liveIds instanceof Error) throw liveIds;
        return liveIds.map(id => ({ id, room }));
      },
    });
  }
  return io as ReturnType<typeof makeIoShape>;
}
function makeIoShape() {
  return {
    _emitted: [] as Emitted[],
    to(_room: string) { return { emit(_ev: string, _data?: unknown) {} }; },
    in(_room: string) { return { fetchSockets: async () => [] as Array<{ id: string }> }; },
  };
}

let channelSeq = 0;
const uniqueChannel = () => `ch-orphan-${Date.now()}-${++channelSeq}`;

function seedSession(channelId: string, options: { sockets?: Map<string, string>; participants?: string[] } = {}) {
  const sockets = options.sockets ?? new Map([['dead-socket', 'host']]);
  const session: ActivitySession = {
    activityId: 'chess',
    channelId,
    serverId: 'srv-1',
    hostUserId: 'host',
    participants: new Set(options.participants ?? ['host']),
    participantSockets: sockets,
    startedAt: Date.now() - 60_000,
    sessionId: 'stale-session',
  };
  activityStore._localSessions_TEST_ONLY.set(channelId, session);
  return session;
}

async function start(socket: ReturnType<typeof makeSocket>, io: ReturnType<typeof makeIo>, channelId: string) {
  registerActivityHandlers(socket as never, io as never, 'host');
  await socket._trigger('activity:start', { activityId: 'chess', channelId, serverId: 'srv-1' });
  return socket._emitted.filter(e => e.ev === 'activity:error');
}

beforeEach(() => {
  jest.clearAllMocks();
  activityStore._localSessions_TEST_ONLY.clear();
  mockValidate.mockReturnValue({ valid: true });
  mockResolvePerms.mockResolvedValue(0xffffffff);
  mockHasPerm.mockReturnValue(true);
  mockFindChannel.mockResolvedValue({ serverId: 'srv-1' });
});

describe('orphan activity session recovery', () => {
  it('a session whose sockets all left the voice room is replaced by a new activity', async () => {
    const ch = uniqueChannel();
    seedSession(ch);
    const io = makeIo([]);           // no live sockets in voice:<ch>

    const errors = await start(makeSocket(), io, ch);

    expect(errors).toHaveLength(0);
    const session = getActivitySession(ch)!;
    expect(session).toBeDefined();
    expect(session.sessionId).not.toBe('stale-session');
    expect([...session.participants]).toEqual(['host']);
    expect(io._emitted.filter(e => e.ev === 'activity:started')).toHaveLength(1);
    // Stale aux sessions of the orphan must not survive the takeover.
    expect(mockEndWatch).toHaveBeenCalledWith(ch, expect.anything());
    expect(mockEndDraw).toHaveBeenCalledWith(ch, expect.anything());
    expect(mockEndChess).toHaveBeenCalledWith(ch);
  });

  it('a session with its host socket still in the voice room is NOT stolen', async () => {
    const ch = uniqueChannel();
    seedSession(ch, { sockets: new Map([['live-socket', 'host']]) });
    const io = makeIo(['live-socket']);

    const errors = await start(makeSocket(), io, ch);

    expect(errors).toHaveLength(1);
    expect(errors[0]!.data).toEqual({ message: 'Bu kanalda zaten bir aktivite aktif.' });
    expect(getActivitySession(ch)!.sessionId).toBe('stale-session');
  });

  it('one live socket among several stale ones is enough to keep the session', async () => {
    const ch = uniqueChannel();
    seedSession(ch, {
      sockets: new Map([['dead-a', 'host'], ['live-b', 'guest']]),
      participants: ['host', 'guest'],
    });
    const io = makeIo(['live-b']);

    const errors = await start(makeSocket(), io, ch);

    expect(errors).toHaveLength(1);
    expect(getActivitySession(ch)!.sessionId).toBe('stale-session');
  });

  it('legacy sessions without socket ownership are never taken over', async () => {
    const ch = uniqueChannel();
    seedSession(ch, { sockets: new Map() });
    const io = makeIo([]);

    const errors = await start(makeSocket(), io, ch);

    expect(errors).toHaveLength(1);
    expect(getActivitySession(ch)!.sessionId).toBe('stale-session');
  });

  it('a server without io.in keeps the conservative rejection', async () => {
    const ch = uniqueChannel();
    seedSession(ch);
    const io = makeIo('unsupported');

    const errors = await start(makeSocket(), io, ch);

    expect(errors).toHaveLength(1);
    expect(getActivitySession(ch)!.sessionId).toBe('stale-session');
  });

  it('a failed liveness query keeps the session (fail closed, never steals a live game)', async () => {
    const ch = uniqueChannel();
    seedSession(ch);
    const io = makeIo(new Error('adapter unavailable'));

    const errors = await start(makeSocket(), io, ch);

    expect(errors).toHaveLength(1);
    expect(getActivitySession(ch)!.sessionId).toBe('stale-session');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// YETİM OTURUM `activity:join` İLE DİRİLTİLEMEZ
// ════════════════════════════════════════════════════════════════════════════
// `activity:start` devralma kuralı tek başına yetmiyordu: yeniden bağlanan bir
// istemci eski `sessionId` ile `activity:join` gönderirse sunucu onu oturuma
// geri ekliyordu. Böylece ölü host/katılımcı listesi canlı bir soketle
// "canlandırılıyor", yani yetim oturum kapanmıyor, kilit sürüyordu (aynı kusur,
// farklı kapı). Aynı canlılık kuralı join ve list için de geçerlidir.

async function join(socket: ReturnType<typeof makeSocket>, io: ReturnType<typeof makeIo>, channelId: string, sessionId: string) {
  registerActivityHandlers(socket as never, io as never, 'guest');
  await socket._trigger('activity:join', { channelId, sessionId });
  return socket._emitted;
}

describe('orphan activity session cannot be resurrected by activity:join', () => {
  it('joining an orphan session is rejected and leaves it untouched', async () => {
    const ch = uniqueChannel();
    seedSession(ch);
    const io = makeIo([]);
    const socket = makeSocket();

    const emitted = await join(socket, io, ch, 'stale-session');

    expect(emitted.filter(e => e.ev === 'activity:join_ok')).toHaveLength(0);
    expect(emitted.filter(e => e.ev === 'activity:error')).toEqual([
      { ev: 'activity:error', data: { message: 'Aktivite oturumu bulunamadı.' } },
    ]);
    const session = getActivitySession(ch)!;
    expect(session.participants.has('guest')).toBe(false);
    expect(session.participantSockets?.has(socket.id)).toBe(false);
    expect(socket._emitted.some(e => e.ev === 'activity:participants_updated')).toBe(false);
    expect(io._emitted).toHaveLength(0);
  });

  it('joining a session with a live participant socket still works', async () => {
    const ch = uniqueChannel();
    seedSession(ch, { sockets: new Map([['live-host', 'host']]) });
    const io = makeIo(['live-host']);
    const socket = makeSocket();

    const emitted = await join(socket, io, ch, 'stale-session');

    expect(emitted.filter(e => e.ev === 'activity:join_ok')).toHaveLength(1);
    expect(getActivitySession(ch)!.participants.has('guest')).toBe(true);
  });

  it('a failed liveness query still permits the join (fail closed on the live side)', async () => {
    const ch = uniqueChannel();
    seedSession(ch);
    const io = makeIo(new Error('adapter unavailable'));
    const socket = makeSocket();

    const emitted = await join(socket, io, ch, 'stale-session');

    expect(emitted.filter(e => e.ev === 'activity:join_ok')).toHaveLength(1);
  });
});

describe('activity:list does not advertise an orphan session', () => {
  async function list(socket: ReturnType<typeof makeSocket>, io: ReturnType<typeof makeIo>, channelId: string) {
    registerActivityHandlers(socket as never, io as never, 'guest');
    await socket._trigger('activity:list', { channelId });
    return socket._emitted.filter(e => e.ev === 'activity:list_result');
  }

  it('returns null for an orphan session instead of a phantom activity', async () => {
    const ch = uniqueChannel();
    seedSession(ch);
    const io = makeIo([]);

    const results = await list(makeSocket(), io, ch);

    expect(results).toEqual([{ ev: 'activity:list_result', data: null }]);
  });

  it('returns the session when it still has a live socket', async () => {
    const ch = uniqueChannel();
    seedSession(ch, { sockets: new Map([['live-host', 'host']]) });
    const io = makeIo(['live-host']);

    const results = await list(makeSocket(), io, ch);

    expect(results).toHaveLength(1);
    expect((results[0]!.data as { sessionId?: string }).sessionId).toBe('stale-session');
  });
});
