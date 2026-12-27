// server/tests/mediasoup-handlers.test.ts
// registerSFUHandlers — producer/consumer akışı, transport kurulumu,
// join/leave döngüsü, state-update, voice:activity ve hata yolları
//
// Kapsam: server/socket/handlers/mediasoup/index.ts
//
// NOT: mediasoup opsiyonel bağımlılık olduğundan virtual mock kullanılır.
// sfuRegistry ve turnConfig da stub'lanır — test ortamında Redis/ICE gerekmez.
import { present } from './helpers/narrow';
import { findEmitted } from './helpers/socketDoubles';

'use strict';
process.env.NODE_ENV = 'test';

// ── Stub: mediasoup ─────────────────────────────────────────────────────────

function makeProducerStub(id = 'producer-1', kind: 'audio' | 'video' = 'audio') {
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  return {
    id,
    kind,
    type: 'simple' as const,
    close: jest.fn(),
    on: jest.fn((event: string, cb: (...args: unknown[]) => void) => {
      listeners[event] = cb;
    }),
    _trigger: (event: string, ...args: unknown[]) => listeners[event]?.(...args),
  };
}

function makeConsumerStub(id = 'consumer-1', producerId = 'producer-1') {
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  return {
    id,
    producerId,
    kind: 'audio' as const,
    rtpParameters: { codecs: [], encodings: [] },
    type: 'simple' as const,
    resume: jest.fn(async () => {}),
    setPreferredLayers: jest.fn(async () => {}),
    close: jest.fn(),
    on: jest.fn((event: string, cb: (...args: unknown[]) => void) => {
      listeners[event] = cb;
    }),
    _trigger: (event: string, ...args: unknown[]) => listeners[event]?.(...args),
  };
}

function makeTransportStub(id = 'transport-1') {
  const producerStub = makeProducerStub();
  const consumerStub = makeConsumerStub();
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  return {
    id,
    iceParameters:  { usernameFragment: 'uf', password: 'pw', iceLite: false },
    iceCandidates:  [{ foundation: 'f', priority: 1, address: '127.0.0.1', protocol: 'udp', port: 40000, type: 'host' }],
    dtlsParameters: { fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB' }], role: 'auto' },
    connect:  jest.fn(async () => {}),
    produce:  jest.fn(async () => producerStub),
    consume:  jest.fn(async () => consumerStub),
    close:    jest.fn(),
    on: jest.fn((event: string, cb: (...args: unknown[]) => void) => {
      listeners[event] = cb;
    }),
    _trigger: (event: string, ...args: unknown[]) => listeners[event]?.(...args),
    _producer: producerStub,
    _consumer: consumerStub,
  };
}

function makeRouterStub() {
  const transport = makeTransportStub();
  return {
    rtpCapabilities:       { codecs: [{ kind: 'audio' as const, mimeType: 'audio/opus', clockRate: 48000, channels: 2 }], headerExtensions: [] },
    canConsume:            jest.fn(() => true),
    createWebRtcTransport: jest.fn(async () => transport),
    close:                 jest.fn(),
    on:                    jest.fn(),
    _transport:            transport,
  };
}

function makeWorkerStub() {
  const router = makeRouterStub();
  return {
    _id:          'w1',
    createRouter: jest.fn(async () => router),
    close:        jest.fn(),
    on:           jest.fn(),
    _router:      router,
  };
}

const mediasoupStub = { createWorker: jest.fn(async () => makeWorkerStub()) };
jest.mock('mediasoup', () => mediasoupStub, { virtual: true });

// ── Stub: sfuRegistry ───────────────────────────────────────────────────────

jest.mock('../lib/sfuRegistry', () => ({
  INSTANCE_ID:   'test-node',
  ROOM_LEASE_TTL_SECONDS: 3600,
  NODE_LEASE_MS: 30_000,
  NODE_HEARTBEAT_MS: 10_000,
  isLocalRoom:   jest.fn(async () => true),
  getRoomOwner:  jest.fn(async () => null),
  // Room release and refresh must carry the token returned by the claim.
  claimRoom:     jest.fn(async (channelId: string) => ({ owned: true, owner: 'test-node', leaseToken: `lease:${channelId}` })),
  releaseRoom:   jest.fn(async () => {}),
  refreshRoom:   jest.fn(async () => true),
}));


// ── Stub: repositories ──────────────────────────────────────────────────────

jest.mock('../db/repositories', () => ({
  Channels: {
    findById: jest.fn(async (channelId: string) =>
      channelId.startsWith('gdm-') ? null : { _id: channelId, serverId: 'srv-1', type: 'voice' }
    ),
  },
  GroupDms: {
    findMember: jest.fn(async () => ({ userId: 'user-1' })),
  },
  Members: {
    findOne: jest.fn(async () => ({ timeoutUntil: null })),
  },
}));

jest.mock('../lib/permissions', () => ({
  PERMS: { VIEW_CHANNELS: 1, CONNECT: 2, SPEAK: 4 },
  hasPermission: jest.fn((permissions: number, permission: number) => (permissions & permission) === permission),
  resolvePermissions: jest.fn(async () => 1 | 2 | 4),
}));

// ── Stub: turnConfig ────────────────────────────────────────────────────────

jest.mock('../lib/turnConfig', () => ({
  getRtcIceConfig: jest.fn(() => ({ iceServers: [], iceTransportPolicy: 'all' })),
}));

// ── Stub: logger ─────────────────────────────────────────────────────────────

jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

// ── Import'lar (mock'lardan sonra) ───────────────────────────────────────────

import {
  initMediasoup,
  isSFUReady,
  _resetWorkersForTest,
  _setMediasoupForTest,
} from '../socket/handlers/mediasoup/workers';

import {
  sfuRooms,
  sfuPeers,
  cleanupPeer,
  _resetRoomsForTest,
} from '../socket/handlers/mediasoup/rooms';

import { registerSFUHandlers, SFU_DISCONNECT_GRACE_MS, _resetDisconnectGraceForTest } from '../socket/handlers/mediasoup/index';
const repositories = require('../db/repositories');

import type { RtpCapabilities, BridgeSocket, BridgeIO, BridgeUser, MediasoupModule, RtpParameters, DtlsParameters } from '../socket/handlers/mediasoup/types';

// ── Socket event payload tipleri ─────────────────────────────────────────────

interface RtpCapabilitiesPayload  { rtpCapabilities: RtpCapabilities }
interface TransportPayload        { direction: 'send' | 'recv'; id: string; iceParameters: unknown; iceCandidates: unknown[]; dtlsParameters: DtlsParameters }
interface ProducerPayload         { kind: 'audio' | 'video' | 'screen'; producerId: string }
interface ConsumerPayload         { producerId: string; consumerId: string; rtpParameters: RtpParameters }
interface JoinPayload             { existingPeers: { userId: string }[]; iceServers: unknown[] }
interface RedirectPayload         { ownerNodeId: string }
interface ActivityPayload         { speaking: boolean; userId: string }

// ── Test yardımcıları ────────────────────────────────────────────────────────

const DEFAULT_RTP_CAPS: RtpCapabilities = {
  codecs: [{ kind: 'audio' as const, mimeType: 'audio/opus', clockRate: 48000, channels: 2 }],
  headerExtensions: [],
};

function makeUser(overrides: Partial<BridgeUser> = {}): BridgeUser {
  return {
    _id:         'user-1',
    displayName: 'Test Kullanıcı',
    avatarColor: '#2d9cdb',
    ...overrides,
  };
}

/** Basit bir Socket.IO socket stub'ı döner. */
function makeSocket(id: string = 'socket-1') {
  const emitted: { event: string; data: unknown }[] = [];
  const joined: string[] = [];
  const left: string[] = [];
  const activeRooms = new Set<string>();
  const handlers: Record<string, (...args: unknown[]) => unknown> = {};

  const socket = {
    id,
    emit: jest.fn((event: string, data: unknown) => { emitted.push({ event, data }); }),
    join: jest.fn((room: string) => { joined.push(room); activeRooms.add(room); }),
    leave: jest.fn(async (room: string) => { left.push(room); activeRooms.delete(room); }),
    to:   jest.fn((room: string) => ({
      emit: jest.fn((event: string, data: unknown) => { emitted.push({ event: `to:${room}:${event}`, data }); }),
    })),
    on:   jest.fn((event: string, handler: (...args: unknown[]) => unknown) => { handlers[event] = handler; }),
    currentVoiceChannel: null as string | null,
    currentVoiceServer:  null as string | null,

    // Test helpers
    _emitted:  emitted,
    _joined:   joined,
    _left:     left,
    _activeRooms: activeRooms,
    _handlers: handlers,
    /** Kayıtlı bir handler'ı elle tetikler */
    _fire: async (event: string, data: unknown) => {
      const h = handlers[event];
      if (!h) throw new Error(`Handler bulunamadı: ${event}`);
      return h(data);
    },
    _getEmit:    (event: string) => emitted.find(e => e.event === event),
    _getAllEmits: (event: string) => emitted.filter(e => e.event === event),
  } as unknown as BridgeSocket & {
    _emitted:    typeof emitted;
    _joined:     typeof joined;
    _left:       typeof left;
    _activeRooms: Set<string>;
    _handlers:   typeof handlers;
    _fire:       (event: string, data: unknown) => Promise<unknown>;
    _getEmit:    (event: string) => { event: string; data: unknown } | undefined;
    _getAllEmits: (event: string) => { event: string; data: unknown }[];
  };

  return socket;
}

/** BridgeIO stub'ı: io.to(room).emit() çağrılarını kaydeder */
function makeIo() {
  const emitted: { target: string; event: string; data: unknown }[] = [];
  const io = {
    to: jest.fn((target: string) => ({
      emit: jest.fn((event: string, data: unknown) => { emitted.push({ target, event, data }); }),
    })),
    _emitted:   emitted,
    _find:      (event: string) => emitted.find(e => e.event === event),
    _findAll:   (event: string) => emitted.filter(e => e.event === event),
  } as unknown as BridgeIO & {
    _emitted:  typeof emitted;
    _find:     (event: string) => { target: string; event: string; data: unknown } | undefined;
    _findAll:  (event: string) => { target: string; event: string; data: unknown }[];
  };
  return io;
}

// ── Kurulum / temizlik ───────────────────────────────────────────────────────

beforeEach(async () => {
  jest.clearAllMocks();
  _resetWorkersForTest();
  _resetRoomsForTest();
  _resetDisconnectGraceForTest();
  mediasoupStub.createWorker.mockImplementation(async () => makeWorkerStub());
  _setMediasoupForTest(mediasoupStub as unknown as MediasoupModule);
  await initMediasoup();
});

// ═══════════════════════════════════════════════════════════════════════════
// 1. sfu:get-rtp-capabilities
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:get-rtp-capabilities', () => {
  it('rejects an unbounded room id before repository lookup', async () => {
    const socket = makeSocket('sock-unbounded-capabilities');
    registerSFUHandlers(socket, makeIo(), makeUser());
    repositories.Channels.findById.mockClear();
    await socket._fire('sfu:get-rtp-capabilities', { channelId: 'x'.repeat(129) });
    expect(socket._getEmit('sfu:error')).toBeDefined();
    expect(repositories.Channels.findById).not.toHaveBeenCalled();
  });

  it('mevcut bir oda için rtpCapabilities emit eder', async () => {
    const socket = makeSocket();
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await socket._fire('sfu:get-rtp-capabilities', { channelId: 'ch-1' });

    const ev = socket._getEmit('sfu:rtp-capabilities');
    expect(ev).toBeDefined();
    expect((ev!.data as RtpCapabilitiesPayload).rtpCapabilities).toBeDefined();
    // What it says a client may send has to fit through the transport.
    const { limits } = ev!.data as { limits: { video: number; screen: number } };
    const { config } = require('../socket/handlers/mediasoup/config');
    expect(limits.screen).toBeGreaterThan(0);
    expect(config.webRtcTransport.maxIncomingBitrate).toBeGreaterThan((limits.video + limits.screen) * 1000);
  });

  it('oda başka node tarafından sahiplenilmişse capability isteğinde de redirect eder', async () => {
    const registry = require('../lib/sfuRegistry');
    registry.claimRoom.mockImplementationOnce(async () => ({ owned: false, owner: 'bridge-2' }));

    const socket = makeSocket('sock-caps-redirect');
    registerSFUHandlers(socket, makeIo(), makeUser());
    await socket._fire('sfu:get-rtp-capabilities', { channelId: 'ch-caps-remote' });

    const redirect = socket._getEmit('sfu:redirect');
    expect(redirect).toBeDefined();
    expect((redirect!.data as { channelId: string; ownerNodeId: string })).toMatchObject({
      channelId: 'ch-caps-remote', ownerNodeId: 'bridge-2',
    });
    expect(socket._getEmit('sfu:error')).toBeUndefined();
    expect(sfuRooms.has('ch-caps-remote')).toBe(false);
  });

  it('oda oluşturulamazsa sfu:error emit eder', async () => {
    // Worker yok → getOrCreateRoom hata fırlatır
    _resetWorkersForTest();

    const socket = makeSocket();
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await socket._fire('sfu:get-rtp-capabilities', { channelId: 'ch-error' });

    const ev = socket._getEmit('sfu:error');
    expect(ev).toBeDefined();
    expect(require('../lib/sfuRegistry').releaseRoom).toHaveBeenCalledWith('ch-error', 'lease:ch-error');
  });

  it('capability isteğinden sonra katılım gelmezse boş router ve lease temizlenir', async () => {
    jest.useFakeTimers();
    try {
      const socket = makeSocket('sock-caps-abandoned');
      registerSFUHandlers(socket, makeIo(), makeUser());
      await socket._fire('sfu:get-rtp-capabilities', { channelId: 'ch-caps-abandoned' });
      expect(sfuRooms.has('ch-caps-abandoned')).toBe(true);

      jest.advanceTimersByTime(5_001);

      expect(sfuRooms.has('ch-caps-abandoned')).toBe(false);
      expect(require('../lib/sfuRegistry').releaseRoom).toHaveBeenCalledWith('ch-caps-abandoned', 'lease:ch-caps-abandoned');
    } finally {
      jest.useRealTimers();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. sfu:join / sfu:group-join
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:join', () => {
  it('peer kaydolur ve sfu:joined emit edilir', async () => {
    const socket = makeSocket('sock-join');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await socket._fire('sfu:join', {
      channelId:       'ch-join',
      serverId:        'srv-1',
      rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    // Peer map'e eklendi mi?
    expect(sfuPeers.has('sock-join')).toBe(true);
    expect(sfuRooms.has('ch-join')).toBe(true);

    // Socket odaya katıldı mı?
    expect(socket._joined).toContain('voice:ch-join');

    // sfu:joined emit edildi mi?
    const joined = socket._getEmit('sfu:joined');
    expect(joined).toBeDefined();
    expect((joined!.data as JoinPayload)).toHaveProperty('existingPeers');
    expect((joined!.data as JoinPayload)).toHaveProperty('iceServers');
  });

  it('Redis lease artık bu nodea ait değilse yerel router ve peerleri kapatır', async () => {
    jest.useFakeTimers();
    try {
      const registry = require('../lib/sfuRegistry');
      registry.refreshRoom.mockResolvedValueOnce(false);
      const socket = makeSocket('sock-lost-lease');
      registerSFUHandlers(socket, makeIo(), makeUser());
      await socket._fire('sfu:join', {
        channelId: 'ch-lost-lease', serverId: 'srv-1', rtpCapabilities: DEFAULT_RTP_CAPS,
      });
      const router = sfuRooms.get('ch-lost-lease')!.router;

      await jest.advanceTimersByTimeAsync(10 * 60 * 1_000);

      expect(sfuRooms.has('ch-lost-lease')).toBe(false);
      expect(sfuPeers.has('sock-lost-lease')).toBe(false);
      expect(router.close).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // P1 çok-düğüm: devralma artık sahibin 30 sn'lik canlılık kirasına bağlı.
  // Kirasını doğrulayamayan düğüm (Redis'ten kopuk) kira dolmadan yerel
  // router'ı kapatmalı; aksi halde devralan düğümle İKİ router olur.
  it('kalp atışı doğrulanamazsa yerel router düğüm kirası dolmadan kapanır; doğrulanan oda açık kalır', async () => {
    jest.useFakeTimers();
    try {
      const registry = require('../lib/sfuRegistry');
      registry.refreshRoom.mockRejectedValue(new Error('redis unreachable'));
      const lost = makeSocket('sock-fenced');
      registerSFUHandlers(lost, makeIo(), makeUser());
      await lost._fire('sfu:join', { channelId: 'ch-fenced', serverId: 'srv-1', rtpCapabilities: DEFAULT_RTP_CAPS });
      expect(sfuRooms.has('ch-fenced')).toBe(true);

      await jest.advanceTimersByTimeAsync(registry.NODE_LEASE_MS - 5_000 + 1);
      expect(sfuRooms.has('ch-fenced')).toBe(false);
      expect(sfuPeers.has('sock-fenced')).toBe(false);

      // Negatif kontrol: kalp atışı doğrulanıyorsa oda aynı süre sonra açıktır.
      registry.refreshRoom.mockReset();
      registry.refreshRoom.mockResolvedValue(true);
      const ok = makeSocket('sock-confirmed');
      registerSFUHandlers(ok, makeIo(), makeUser());
      await ok._fire('sfu:join', { channelId: 'ch-confirmed', serverId: 'srv-1', rtpCapabilities: DEFAULT_RTP_CAPS });
      await jest.advanceTimersByTimeAsync(registry.NODE_LEASE_MS * 3);
      expect(sfuRooms.has('ch-confirmed')).toBe(true);
    } finally {
      const registry = require('../lib/sfuRegistry');
      registry.refreshRoom.mockReset();
      registry.refreshRoom.mockResolvedValue(true);
      jest.useRealTimers();
    }
  });

  it('daha yeni join eski yavaş authorization sonucunu geçersiz kılar', async () => {
    const repositories = jest.requireMock('../db/repositories');
    let resolveSlow!: (value: unknown) => void;
    let slowStarted = false;
    (repositories.Channels.findById as jest.Mock).mockImplementation((channelId: string) => {
      // Only the slow join's first authorization read is held; later reads
      // (the P7 D2 liveness check) answer at once, as a real store would.
      if (channelId === 'ch-slow' && !slowStarted) {
        slowStarted = true;
        return new Promise(resolve => { resolveSlow = resolve; });
      }
      return Promise.resolve({ _id: channelId, serverId: 'srv-1', type: 'voice' });
    });

    const socket = makeSocket('sock-stale-join');
    const io = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    const slowJoin = socket._fire('sfu:join', {
      channelId: 'ch-slow', serverId: 'srv-1', rtpCapabilities: DEFAULT_RTP_CAPS,
    });
    const fastJoin = socket._fire('sfu:join', {
      channelId: 'ch-fast', serverId: 'srv-1', rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    await fastJoin;
    resolveSlow({ _id: 'ch-slow', serverId: 'srv-1', type: 'voice' });
    await slowJoin;

    expect(sfuPeers.get('sock-stale-join')?.channelId).toBe('ch-fast');
    expect(socket._activeRooms.has('voice:ch-slow')).toBe(false);
    expect(socket._activeRooms.has('voice:ch-fast')).toBe(true);
  });

  it('join sırasında mevcut peer temizlenerek yeniden kaydolur', async () => {
    const socket = makeSocket('sock-rejoin');
    const io     = makeIo();

    // İlk join
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-rejoin', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    // İkinci join — aynı socket farklı kanala
    await socket._fire('sfu:join', { channelId: 'ch-rejoin2', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    // Yeni oda oluştu ve eski Socket.IO voice room gerçekten bırakıldı.
    expect(sfuRooms.has('ch-rejoin2')).toBe(true);
    expect(socket._left).toContain('voice:ch-rejoin');
    expect(socket._activeRooms.has('voice:ch-rejoin')).toBe(false);
    expect(socket._activeRooms.has('voice:ch-rejoin2')).toBe(true);
    expect(sfuPeers.get('sock-rejoin')?.channelId).toBe('ch-rejoin2');
  });

  it('mevcut yerel router sahipliği başka node\'a geçmişse sfu:redirect emit edilir', async () => {
    const sfuRegistry = jest.requireMock('../lib/sfuRegistry');
    const socket = makeSocket('sock-redirect');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:get-rtp-capabilities', { channelId: 'ch-remote' });
    expect(sfuRooms.has('ch-remote')).toBe(true);

    (sfuRegistry.isLocalRoom as jest.Mock).mockResolvedValueOnce(false);
    (sfuRegistry.getRoomOwner as jest.Mock).mockResolvedValueOnce('node-remote');

    await socket._fire('sfu:join', {
      channelId:       'ch-remote',
      serverId:        'srv-1',
      rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    const redirect = socket._getEmit('sfu:redirect');
    expect(redirect).toBeDefined();
    expect((redirect!.data as RedirectPayload).ownerNodeId).toBe('node-remote');
    expect(socket._getEmit('sfu:joined')).toBeUndefined();
  });

  it('mevcut peer listesi yeni katılımcıya gönderilir', async () => {
    // Önce bir peer oluştur
    const socket1 = makeSocket('sock-existing');
    const io      = makeIo();
    registerSFUHandlers(socket1, io, makeUser({ _id: 'user-existing' }));
    await socket1._fire('sfu:join', { channelId: 'ch-peers', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket1._fire('voice:state-update', { channelId: 'ch-peers', muted: true, deafened: false, screensharing: false, video: false });

    // Yeni peer katıl
    const socket2 = makeSocket('sock-new');
    registerSFUHandlers(socket2, io, makeUser({ _id: 'user-new' }));
    await socket2._fire('sfu:join', { channelId: 'ch-peers', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    const joined = socket2._getEmit('sfu:joined');
    expect((joined!.data as JoinPayload).existingPeers).toHaveLength(1);
    expect((joined!.data as JoinPayload).existingPeers[0].userId).toBe('user-existing');
    // Sonradan giren, kimin mikrofonunun kapalı olduğunu da bilir.
    expect((joined!.data as JoinPayload).existingPeers[0]).toMatchObject({ muted: true, deafened: false });
  });
});

describe('sfu:join replacing a lost session (P2 media lab)', () => {
  it('drops the SAME user\'s stale peer named in `replaces` — no ghost after a network change', async () => {
    const io = makeIo();
    const stale = makeSocket('sock-before-handoff');
    registerSFUHandlers(stale, io, makeUser({ _id: 'user-moving' }));
    await stale._fire('sfu:join', { channelId: 'ch-move', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    expect(sfuPeers.has('sock-before-handoff')).toBe(true);

    const fresh = makeSocket('sock-after-handoff');
    registerSFUHandlers(fresh, io, makeUser({ _id: 'user-moving' }));
    await fresh._fire('sfu:join', { channelId: 'ch-move', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS, replaces: 'sock-before-handoff' });

    expect(sfuPeers.has('sock-before-handoff')).toBe(false);
    expect(sfuPeers.has('sock-after-handoff')).toBe(true);
    expect((fresh._getEmit('sfu:joined')!.data as JoinPayload).existingPeers).toHaveLength(0);
  });

  it('never removes ANOTHER user\'s peer, nor a peer in another room', async () => {
    const io = makeIo();
    const victim = makeSocket('sock-victim');
    registerSFUHandlers(victim, io, makeUser({ _id: 'user-victim' }));
    await victim._fire('sfu:join', { channelId: 'ch-shared', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    const own = makeSocket('sock-own-elsewhere');
    registerSFUHandlers(own, io, makeUser({ _id: 'user-attacker' }));
    await own._fire('sfu:join', { channelId: 'ch-elsewhere', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    const attacker = makeSocket('sock-attacker');
    registerSFUHandlers(attacker, io, makeUser({ _id: 'user-attacker' }));
    await attacker._fire('sfu:join', { channelId: 'ch-shared', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS, replaces: 'sock-victim' });
    expect(sfuPeers.has('sock-victim')).toBe(true);

    const again = makeSocket('sock-attacker-2');
    registerSFUHandlers(again, io, makeUser({ _id: 'user-attacker' }));
    await again._fire('sfu:join', { channelId: 'ch-shared', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS, replaces: 'sock-own-elsewhere' });
    expect(sfuPeers.has('sock-own-elsewhere')).toBe(true);
  });
});

describe('sfu:group-join', () => {
  it('_sfu:join-routed emit eder ve peer kaydolur', async () => {
    const socket = makeSocket('sock-group');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await socket._fire('sfu:group-join', {
      channelId:       'gdm-group',
      rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    expect(socket._getEmit('_sfu:join-routed')).toBeDefined();
    expect(sfuPeers.has('sock-group')).toBe(true);
  });

  it('GDM room için client-supplied serverId claim fail-closed olur', async () => {
    const socket = makeSocket('sock-group-claim');
    const io = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await socket._fire('sfu:group-join', {
      channelId: 'gdm-group',
      serverId: 'srv-forged',
      rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    expect(sfuPeers.has('sock-group-claim')).toBe(false);
    expect(socket._getEmit('sfu:error')).toBeDefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. sfu:create-transport
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:create-transport', () => {
  async function setupPeer(socketId = 'sock-transport', channelId = 'ch-transport') {
    const socket = makeSocket(socketId);
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId, serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    return { socket, io };
  }

  it('send transport oluşturur ve sfu:transport-created emit eder', async () => {
    const { socket } = await setupPeer();

    await socket._fire('sfu:create-transport', { channelId: 'ch-transport', direction: 'send' });

    const ev = socket._getEmit('sfu:transport-created');
    expect(ev).toBeDefined();
    expect((ev!.data as TransportPayload).direction).toBe('send');
    expect((ev!.data as TransportPayload).id).toBeDefined();
    expect((ev!.data as TransportPayload).iceParameters).toBeDefined();
    expect((ev!.data as TransportPayload).iceCandidates).toBeDefined();
    expect((ev!.data as TransportPayload).dtlsParameters).toBeDefined();
  });

  it('recv transport oluşturur', async () => {
    const { socket } = await setupPeer('sock-recv', 'ch-recv');

    await socket._fire('sfu:create-transport', { channelId: 'ch-recv', direction: 'recv' });

    const ev = socket._getEmit('sfu:transport-created');
    expect((ev!.data as TransportPayload).direction).toBe('recv');
  });

  it('aynı yönde ikinci transport oluşturarak worker kaynağı sızdıramaz', async () => {
    const { socket } = await setupPeer('sock-duplicate-transport', 'ch-duplicate-transport');
    await socket._fire('sfu:create-transport', { channelId: 'ch-duplicate-transport', direction: 'send' });
    await socket._fire('sfu:create-transport', { channelId: 'ch-duplicate-transport', direction: 'send' });

    const room = sfuRooms.get('ch-duplicate-transport')!;
    expect(room.router.createWebRtcTransport).toHaveBeenCalledTimes(1);
    expect(socket._getEmit('sfu:error')).toBeDefined();
  });

  it('bilinmeyen direction değerini recv olarak yorumlamaz', async () => {
    const { socket } = await setupPeer('sock-invalid-direction', 'ch-invalid-direction');
    await socket._fire('sfu:create-transport', { channelId: 'ch-invalid-direction', direction: 'sideways' });

    expect(sfuPeers.get('sock-invalid-direction')?.recvTransport).toBeNull();
    expect(socket._getEmit('sfu:error')).toBeDefined();
  });

  it('oda yoksa sfu:error emit eder', async () => {
    const socket = makeSocket('sock-noroom');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    // join yapılmadan transport isteniyor
    await socket._fire('sfu:create-transport', { channelId: 'ch-ghost', direction: 'send' });

    expect(socket._getEmit('sfu:error')).toBeDefined();
  });

  it('peer yoksa sfu:error emit eder', async () => {
    // join yapılmadan create-transport → oda yok → sfu:error
    const socket = makeSocket('sock-nopeer');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await socket._fire('sfu:create-transport', { channelId: 'ch-nopeer', direction: 'send' });
    expect(socket._getEmit('sfu:error')).toBeDefined();
  });

  it('transport provider failure leaves no half-attached transport', async () => {
    const { socket } = await setupPeer('sock-transport-provider-failure', 'ch-transport-provider-failure');
    const room = sfuRooms.get('ch-transport-provider-failure')!;
    (room.router.createWebRtcTransport as jest.Mock).mockRejectedValueOnce(new Error('worker transport failure'));
    await socket._fire('sfu:create-transport', { channelId: 'ch-transport-provider-failure', direction: 'send' });
    expect(sfuPeers.get('sock-transport-provider-failure')?.sendTransport).toBeNull();
    // KANONIK: istemciye SABIT, sinirli bir mesaj doner. Saglayicinin ic hata
    // metni ('worker transport failure') sokete SIZDIRILMAZ; teshis yalnizca
    // sunucu loguna gider.
    const emitted = socket._getEmit('sfu:error')?.data as { code?: string; message?: string };
    expect(emitted).toMatchObject({ code: 'TRANSPORT_FAILED', message: 'Medya bağlantısı oluşturulamadı.' });
    expect(JSON.stringify(emitted)).not.toContain('worker transport failure');
  });

  it('failed DTLS state closes and detaches the canonical transport', async () => {
    const { socket } = await setupPeer('sock-dtls-failure', 'ch-dtls-failure');
    await socket._fire('sfu:create-transport', { channelId: 'ch-dtls-failure', direction: 'send' });
    const peer = sfuPeers.get('sock-dtls-failure')!;
    const transport = peer.sendTransport as any;
    transport._trigger('dtlsstatechange', 'failed');
    expect(transport.close).toHaveBeenCalled();
    expect(peer.sendTransport).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. sfu:connect-transport
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:connect-transport', () => {
  const DTLS = { role: 'client', fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB' }] };

  it('send transport bağlar ve sfu:transport-connected emit eder', async () => {
    const socket = makeSocket('sock-connect');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-connect', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-connect', direction: 'send' });

    await socket._fire('sfu:connect-transport', { channelId: 'ch-connect', direction: 'send', dtlsParameters: DTLS });

    const ev = socket._getEmit('sfu:transport-connected');
    expect(ev).toBeDefined();
    expect((ev!.data as TransportPayload).direction).toBe('send');
  });

  it('recv transport bağlar', async () => {
    const socket = makeSocket('sock-connect-recv');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-conn-recv', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-conn-recv', direction: 'recv' });

    await socket._fire('sfu:connect-transport', { channelId: 'ch-conn-recv', direction: 'recv', dtlsParameters: DTLS });

    const ev = socket._getEmit('sfu:transport-connected');
    expect((ev!.data as TransportPayload).direction).toBe('recv');
  });

  it('peer yoksa sessizce dönüş yapar (hata fırlatmaz)', async () => {
    const socket = makeSocket('sock-no-peer-connect');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await expect(
      socket._fire('sfu:connect-transport', { direction: 'send', dtlsParameters: DTLS })
    ).resolves.not.toThrow();
  });

  it('membership revoked after allocation prevents transport connection', async () => {
    const socket = makeSocket('sock-connect-revoked');
    registerSFUHandlers(socket, makeIo(), makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-connect-revoked', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-connect-revoked', direction: 'send' });
    const transport = sfuPeers.get('sock-connect-revoked')!.sendTransport!;
    repositories.Members.findOne.mockResolvedValueOnce(null);
    await socket._fire('sfu:connect-transport', { channelId: 'ch-connect-revoked', direction: 'send', dtlsParameters: DTLS });
    expect(transport.connect).not.toHaveBeenCalled();
    expect(socket._getEmit('sfu:error')).toBeDefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. sfu:produce — ana producer akışı
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:produce', () => {
  const AUDIO_RTP: import('../socket/handlers/mediasoup/types').RtpParameters = {
    codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
  };

  async function setupWithTransport(socketId: string, channelId: string) {
    const socket = makeSocket(socketId);
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join',             { channelId, serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId, direction: 'send' });
    return { socket, io };
  }

  it('audio producer oluşturur ve sfu:produced emit eder', async () => {
    const { socket } = await setupWithTransport('sock-produce', 'ch-produce');

    await socket._fire('sfu:produce', {
      channelId:     'ch-produce',
      kind:          'audio',
      rtpParameters: AUDIO_RTP,
    });

    const ev = socket._getEmit('sfu:produced');
    expect(ev).toBeDefined();
    expect((ev!.data as ProducerPayload).kind).toBe('audio');
    expect((ev!.data as ProducerPayload).producerId).toBeDefined();
  });

  it('directive 13: a moderator mute keeps the microphone off until it is lifted', async () => {
    const { setServerMuted } = await import('../lib/voiceModeration');
    await setServerMuted('ch-muted', 'user-1', true);
    const { socket } = await setupWithTransport('sock-muted', 'ch-muted');
    await socket._fire('sfu:produce', { channelId: 'ch-muted', kind: 'audio', rtpParameters: AUDIO_RTP });
    expect(socket._getEmit('sfu:produced')).toBeUndefined();
    expect(JSON.stringify(socket._getEmit('sfu:error')?.data)).toContain('SERVER_MUTED');
    await setServerMuted('ch-muted', 'user-1', false);
    await socket._fire('sfu:produce', { channelId: 'ch-muted', kind: 'audio', rtpParameters: AUDIO_RTP });
    expect(socket._getEmit('sfu:produced')).toBeDefined();
  });

  it('sfu:new-producer broadcast edilir', async () => {
    const { socket } = await setupWithTransport('sock-broadcast', 'ch-broadcast');

    await socket._fire('sfu:produce', {
      channelId:     'ch-broadcast',
      kind:          'audio',
      rtpParameters: AUDIO_RTP,
    });

    const broadcast = socket._emitted.find(e => e.event.includes('sfu:new-producer'));
    expect(broadcast).toBeDefined();
  });

  it('video producer simulcast için normalised encodings alır', async () => {
    const { socket } = await setupWithTransport('sock-video', 'ch-video');

    const VIDEO_RTP: import('../socket/handlers/mediasoup/types').RtpParameters = {
      codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }],
      encodings: [{ rid: 'low' }, { rid: 'mid' }, { rid: 'high' }],
    };

    await socket._fire('sfu:produce', {
      channelId:     'ch-video',
      kind:          'video',
      rtpParameters: VIDEO_RTP,
    });

    const ev = socket._getEmit('sfu:produced');
    expect(ev).toBeDefined();
    expect((ev!.data as ProducerPayload).kind).toBe('video');

    // Asıl doğrulama: transport.produce()'a geçilen normalizedRtp içinde
    // her encoding'e maxBitrate ve scalabilityMode inject edilmiş olmalı.
    const peer = sfuPeers.get('sock-video');
    const sendTransport = present(peer?.sendTransport, 'gonderim tasiyicisi');

    const produceCall = jest.mocked(sendTransport.produce).mock.calls[0]?.[0];
    expect(produceCall).toBeDefined();
    expect(produceCall.kind).toBe('video');

    // `encodings` ISTEGE BAGLIdir (`RtpEncodingParameters[] | undefined`);
    // varligi bu testin IDDIASININ parcasi oldugu icin dogrulanir.
    const encodings = present(produceCall.rtpParameters.encodings, 'encodings');
    expect(encodings).toHaveLength(3);

    // rid korunsun, maxBitrate ve scalabilityMode eklensin
    expect(encodings[0]).toHaveProperty('rid', 'low');
    expect(encodings[1]).toHaveProperty('rid', 'mid');
    expect(encodings[2]).toHaveProperty('rid', 'high');
    encodings.forEach(enc => {
      expect(enc).toHaveProperty('maxBitrate');
      expect(typeof enc.maxBitrate).toBe('number');
      expect(enc.scalabilityMode).toBe('S1T3');
    });
  });

  it('screenshare appData ile track kind "screen" olarak kaydedilir', async () => {
    const { socket } = await setupWithTransport('sock-screen', 'ch-screen');

    await socket._fire('sfu:produce', {
      channelId:     'ch-screen',
      kind:          'video',
      rtpParameters: { codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }] },
      appData:       { screen: true },
    });

    const ev = socket._getEmit('sfu:produced');
    expect((ev!.data as ProducerPayload).kind).toBe('screen');
  });

  it('aynı track kind için ikinci producer oluşturarak kaynak sızdıramaz', async () => {
    const { socket } = await setupWithTransport('sock-duplicate-producer', 'ch-duplicate-producer');
    const payload = { channelId: 'ch-duplicate-producer', kind: 'audio', rtpParameters: AUDIO_RTP };
    await socket._fire('sfu:produce', payload);
    await socket._fire('sfu:produce', payload);

    const transport = sfuPeers.get('sock-duplicate-producer')!.sendTransport!;
    expect(transport.produce).toHaveBeenCalledTimes(1);
    expect(socket._getEmit('sfu:error')).toBeDefined();
  });

  it('peer veya sendTransport yoksa sessizce dönüş yapar', async () => {
    const socket = makeSocket('sock-no-send');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await expect(
      socket._fire('sfu:produce', { channelId: 'ch-x', kind: 'audio', rtpParameters: AUDIO_RTP })
    ).resolves.not.toThrow();

    expect(socket._getEmit('sfu:produced')).toBeUndefined();
  });

  it('producer lifecycle events are scoped to its canonical room and clean the peer map', async () => {
    const { socket } = await setupWithTransport('sock-producer-lifecycle', 'ch-producer-lifecycle');
    await socket._fire('sfu:produce', { channelId: 'ch-producer-lifecycle', kind: 'audio', rtpParameters: AUDIO_RTP });
    const peer = sfuPeers.get('sock-producer-lifecycle')!;
    const producer = peer.producers.get('audio') as any;
    producer._trigger('score', [{ score: 10 }]);
    producer._trigger('videoorientationchange', { rotation: 90 });
    expect(socket._getEmit('sfu:producer-score')).toBeDefined();
    expect(findEmitted(socket._emitted, 'to:voice:ch-producer-lifecycle:sfu:video-orientation')).toBeDefined();
    producer._trigger('transportclose');
    expect(peer.producers.has('audio')).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 6. sfu:consume — consumer akışı
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:consume', () => {
  const CONSUME_AUDIO_RTP: import('../socket/handlers/mediasoup/types').RtpParameters = {
    codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
  };

  /**
   * ── KANONİK SAHİPLİK: producer ODAYA AİT OLMALI ─────────────────────────
   * `sfu:consume` artık istemcinin bildirdiği `producerId`e GÜVENMİYOR;
   * producer'ın GERÇEKTEN o medya odasında bulunduğunu doğruluyor
   * (mediasoup/index.ts:332-337). Aksi hâlde bir istemci BAŞKA bir odadaki
   * producer'ı consume edebilirdi — doğrudan bir ses/görüntü sızıntısı.
   *
   * Bu yardımcı eskiden uydurma bir `'remote-producer-1'` kimliği kullanıyordu;
   * koruma eklendikten sonra istek doğru şekilde reddediliyor ve testler
   * düşüyordu. Artık odada GERÇEK bir producer üretilir ve consume o kimlikle
   * yapılır — yani mutlu yol gerçekten yürütülür.
   */
  async function setupConsumer(socketId: string, channelId: string) {
    // Odada yayın yapan bir akran oluştur.
    const producerSocket = makeSocket(socketId + '-producer');
    const producerIo     = makeIo();
    registerSFUHandlers(producerSocket, producerIo, makeUser());
    await producerSocket._fire('sfu:join',             { channelId, serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await producerSocket._fire('sfu:create-transport', { channelId, direction: 'send' });
    await producerSocket._fire('sfu:produce',          { channelId, kind: 'audio', rtpParameters: CONSUME_AUDIO_RTP });
    const producedEvent = producerSocket._getEmit('sfu:produced');
    const producerId = String((producedEvent!.data as ProducerPayload).producerId);

    const socket = makeSocket(socketId);
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join',             { channelId, serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId, direction: 'recv' });
    return { socket, io, producerId, producerSocket };
  }

  it('consumer oluşturur ve sfu:consumed emit eder', async () => {
    const { socket, producerId } = await setupConsumer('sock-consume', 'ch-consume');

    await socket._fire('sfu:consume', {
      channelId:       'ch-consume',
      producerId,
      rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    const ev = socket._getEmit('sfu:consumed');
    expect(ev).toBeDefined();
    expect((ev!.data as ProducerPayload).producerId).toBe(producerId);
    expect((ev!.data as ConsumerPayload).consumerId).toBeDefined();
    expect((ev!.data as ConsumerPayload).rtpParameters).toBeDefined();
  });

  // P8-03 (X-P8-C): the receiver can only ask for a simulcast layer that exists. The server therefore
  // reports, on every `sfu:consumed`, whether the consumer is simulcast and how many layers the producer
  // published, so a preference can be clamped instead of silently ignored by mediasoup.
  it('sfu:consumed simulcast bayrağını ve yayınlanan katman sayısını bildirir', async () => {
    const { socket, producerId } = await setupConsumer('sock-consume-layers', 'ch-consume-layers');
    const room = sfuRooms.get('ch-consume-layers')!;
    const transport = (room.router as any)._transport;
    transport._producer.rtpParameters = {
      codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }],
      encodings: [{ rid: 'q' }, { rid: 'h' }, { rid: 'f' }],
    };
    transport._consumer.type = 'simulcast';

    await socket._fire('sfu:consume', {
      channelId: 'ch-consume-layers', producerId, rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    const data = socket._getEmit('sfu:consumed')!.data as ConsumerPayload & {
      simulcast?: boolean; spatialLayers?: number;
    };
    expect(data.simulcast).toBe(true);
    expect(data.spatialLayers).toBe(3);
  });

  it('tek katmanlı ve ses akışlarında simulcast false ve spatialLayers 1 bildirilir', async () => {
    const { socket, producerId } = await setupConsumer('sock-consume-simple', 'ch-consume-simple');
    const room = sfuRooms.get('ch-consume-simple')!;
    const transport = (room.router as any)._transport;
    transport._producer.rtpParameters = { codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }] };
    transport._consumer.type = 'simple';

    await socket._fire('sfu:consume', {
      channelId: 'ch-consume-simple', producerId, rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    const data = socket._getEmit('sfu:consumed')!.data as ConsumerPayload & {
      simulcast?: boolean; spatialLayers?: number;
    };
    expect(data.simulcast).toBe(false);
    expect(data.spatialLayers).toBe(1);
  });

  it('recover yanıtı da katman meta verisini taşır', async () => {
    const { socket, producerId } = await setupConsumer('sock-consume-recover', 'ch-consume-recover');
    const room = sfuRooms.get('ch-consume-recover')!;
    const transport = (room.router as any)._transport;
    transport._producer.rtpParameters = { codecs: [], encodings: [{ rid: 'q' }, { rid: 'f' }] };
    transport._consumer.type = 'simulcast';

    await socket._fire('sfu:consume', {
      channelId: 'ch-consume-recover', producerId, rtpCapabilities: DEFAULT_RTP_CAPS,
    });
    const first = socket._getEmit('sfu:consumed')!.data as ConsumerPayload & {
      simulcast?: boolean; spatialLayers?: number;
    };
    expect(first.spatialLayers).toBe(2);

    // A repeated consume with `recover` returns the committed consumer, with the same layer facts.
    await socket._fire('sfu:consume', {
      channelId: 'ch-consume-recover', producerId, rtpCapabilities: DEFAULT_RTP_CAPS, recover: true,
    });
    const emits = socket._getAllEmits('sfu:consumed');
    expect(emits).toHaveLength(2);
    const recovered = emits.at(-1)!.data as ConsumerPayload & {
      simulcast?: boolean; spatialLayers?: number;
    };
    expect(recovered.consumerId).toBe(first.consumerId);
    expect(recovered.simulcast).toBe(true);
    expect(recovered.spatialLayers).toBe(2);
  });

  it('router canConsume false dönerse sfu:error emit eder', async () => {
    const { socket } = await setupConsumer('sock-cant-consume', 'ch-cant');

    // canConsume → false
    const room = sfuRooms.get('ch-cant');
    if (room) (room.router.canConsume as jest.Mock).mockReturnValueOnce(false);

    await socket._fire('sfu:consume', {
      channelId:       'ch-cant',
      producerId:      'remote-x',
      rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    expect(socket._getEmit('sfu:error')).toBeDefined();
  });

  it('oda veya peer yoksa sessizce dönüş yapar', async () => {
    const socket = makeSocket('sock-no-room-consume');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await expect(
      socket._fire('sfu:consume', { channelId: 'ch-ghost', producerId: 'p1', rtpCapabilities: DEFAULT_RTP_CAPS })
    ).resolves.not.toThrow();
  });

  it('consumer transport/producer closure callbacks retire canonical state and notify the socket', async () => {
    const { socket, producerId } = await setupConsumer('sock-consumer-lifecycle', 'ch-consumer-lifecycle');
    await socket._fire('sfu:consume', { channelId: 'ch-consumer-lifecycle', producerId, rtpCapabilities: DEFAULT_RTP_CAPS });
    const peer = sfuPeers.get('sock-consumer-lifecycle')!;
    const consumer = peer.consumers.get(producerId) as any;
    consumer._trigger('transportclose');
    expect(peer.consumers.has(producerId)).toBe(false);
    peer.consumers.set(producerId, consumer);
    consumer._trigger('producerclose');
    expect(peer.consumers.has(producerId)).toBe(false);
    expect(socket._getEmit('sfu:producer-closed')?.data).toEqual({ producerId });
  });
});


/**
 * Odada GERÇEK bir producer üretip kimliğini döndürür.
 *
 * `sfu:consume` artık producer'ın o medya odasına AİT olduğunu doğruluyor
 * (mediasoup/index.ts:332-337); uydurma kimlikler doğru şekilde reddediliyor.
 * Consumer gerektiren süitler bu yüzden önce gerçek bir yayın kurmalı.
 */
async function seedRoomProducer(channelId: string, tag: string): Promise<string> {
  const AUDIO: import('../socket/handlers/mediasoup/types').RtpParameters = {
    codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
  };
  const s = makeSocket(`producer-${tag}`);
  registerSFUHandlers(s, makeIo(), makeUser());
  await s._fire('sfu:join',             { channelId, serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
  await s._fire('sfu:create-transport', { channelId, direction: 'send' });
  await s._fire('sfu:produce',          { channelId, kind: 'audio', rtpParameters: AUDIO });
  return String((s._getEmit('sfu:produced')!.data as ProducerPayload).producerId);
}

// ═══════════════════════════════════════════════════════════════════════════
// 7. sfu:resume-consumer
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:resume-consumer', () => {
  it('consumer resume eder', async () => {
    const socket = makeSocket('sock-resume');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    const producerId = await seedRoomProducer('ch-resume', 'resume');
    await socket._fire('sfu:join',             { channelId: 'ch-resume', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-resume', direction: 'recv' });
    await socket._fire('sfu:consume',          { channelId: 'ch-resume', producerId, rtpCapabilities: DEFAULT_RTP_CAPS });

    const peer = sfuPeers.get('sock-resume');
    const consumerMock = peer?.consumers.get(producerId);
    expect(consumerMock).toBeDefined();

    await socket._fire('sfu:resume-consumer', { producerId });

    expect(consumerMock!.resume).toHaveBeenCalled();
  });

  it('peer yoksa hata fırlatmaz', async () => {
    const socket = makeSocket('sock-no-resume');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await expect(
      socket._fire('sfu:resume-consumer', { producerId: 'x' })
    ).resolves.not.toThrow();
  });

  it('membership revoked after consume prevents the paused consumer from resuming', async () => {
    const socket = makeSocket('sock-resume-revoked');
    registerSFUHandlers(socket, makeIo(), makeUser());
    const producerId = await seedRoomProducer('ch-resume-revoked', 'resume-revoked');
    await socket._fire('sfu:join', { channelId: 'ch-resume-revoked', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-resume-revoked', direction: 'recv' });
    await socket._fire('sfu:consume', { channelId: 'ch-resume-revoked', producerId, rtpCapabilities: DEFAULT_RTP_CAPS });
    const consumer = sfuPeers.get('sock-resume-revoked')!.consumers.get(producerId)!;
    repositories.Members.findOne.mockResolvedValueOnce(null);
    await socket._fire('sfu:resume-consumer', { producerId });
    expect(consumer.resume).not.toHaveBeenCalled();
    expect(socket._getEmit('sfu:error')).toBeDefined();
  });
});

describe('sfu:pause-consumer', () => {
  const consuming = async (name: string, kind: string) => {
    const socket = makeSocket(`sock-${name}`);
    registerSFUHandlers(socket, makeIo(), makeUser());
    const producerId = await seedRoomProducer(`ch-${name}`, name);
    await socket._fire('sfu:join',             { channelId: `ch-${name}`, serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: `ch-${name}`, direction: 'recv' });
    await socket._fire('sfu:consume',          { channelId: `ch-${name}`, producerId, rtpCapabilities: DEFAULT_RTP_CAPS });
    const consumer = sfuPeers.get(`sock-${name}`)!.consumers.get(producerId)! as any;
    consumer.kind = kind;
    consumer.pause = jest.fn().mockResolvedValue(undefined);
    return { socket, producerId, consumer };
  };

  it('pauses a picture nobody sees, and a resume brings it back', async () => {
    const { socket, producerId, consumer } = await consuming('pause', 'video');
    await socket._fire('sfu:pause-consumer', { producerId });
    expect(consumer.pause).toHaveBeenCalledTimes(1);
    await socket._fire('sfu:resume-consumer', { producerId });
    expect(consumer.resume).toHaveBeenCalled();
  });

  it('never pauses sound', async () => {
    const { socket, producerId, consumer } = await consuming('pause-audio', 'audio');
    await socket._fire('sfu:pause-consumer', { producerId });
    expect(consumer.pause).not.toHaveBeenCalled();
  });

  it('ignores what is not consumed and what is no request', async () => {
    const { socket, consumer } = await consuming('pause-odd', 'video');
    for (const payload of [{ producerId: 'other' }, { producerId: 7 }, {}, undefined, null]) {
      await expect(socket._fire('sfu:pause-consumer', payload)).resolves.not.toThrow();
    }
    expect(consumer.pause).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 8. sfu:close-producer
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:close-producer', () => {
  it('producer kapatılır ve map\'ten silinir', async () => {
    const socket = makeSocket('sock-close-prod');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join',             { channelId: 'ch-close-prod', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-close-prod', direction: 'send' });
    await socket._fire('sfu:produce',          { channelId: 'ch-close-prod', kind: 'audio', rtpParameters: { codecs: [] } });

    const peer = sfuPeers.get('sock-close-prod');
    expect(peer?.producers.size).toBeGreaterThan(0);

    await socket._fire('sfu:close-producer', { kind: 'audio' });
    expect(peer?.producers.has('audio')).toBe(false);
  });

  it('peer yoksa sessizce dönüş yapar', async () => {
    const socket = makeSocket('sock-no-close');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await expect(
      socket._fire('sfu:close-producer', { kind: 'audio' })
    ).resolves.not.toThrow();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 9. sfu:set-preferred-layer
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:set-preferred-layer', () => {
  it('consumer simulcast ise setPreferredLayers çağrılır', async () => {
    const socket = makeSocket('sock-layer');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    const producerId = await seedRoomProducer('ch-layer', 'layer');
    await socket._fire('sfu:join',             { channelId: 'ch-layer', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-layer', direction: 'recv' });
    await socket._fire('sfu:consume',          { channelId: 'ch-layer', producerId, rtpCapabilities: DEFAULT_RTP_CAPS });

    const peer = sfuPeers.get('sock-layer');
    const consumer = peer?.consumers.get(producerId);
    expect(consumer).toBeDefined();
    // type'ı simulcast yap
    Object.defineProperty(consumer!, 'type', { value: 'simulcast' });

    await socket._fire('sfu:set-preferred-layer', { producerId, spatialLayer: 2, temporalLayer: 2 });
    expect(consumer!.setPreferredLayers).toHaveBeenCalledWith({ spatialLayer: 2, temporalLayer: 2 });
  });

  it('consumer simple type ise setPreferredLayers çağrılmaz', async () => {
    const socket = makeSocket('sock-simple-layer');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    const producerId = await seedRoomProducer('ch-simple-layer', 'simple');
    await socket._fire('sfu:join',             { channelId: 'ch-simple-layer', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-simple-layer', direction: 'recv' });
    await socket._fire('sfu:consume',          { channelId: 'ch-simple-layer', producerId, rtpCapabilities: DEFAULT_RTP_CAPS });

    const peer = sfuPeers.get('sock-simple-layer');
    const consumer = peer?.consumers.get(producerId);
    expect(consumer).toBeDefined();

    await socket._fire('sfu:set-preferred-layer', { producerId, spatialLayer: 1, temporalLayer: 1 });
    expect(consumer!.setPreferredLayers).not.toHaveBeenCalled();
  });

  it('peer yoksa hata fırlatmaz', async () => {
    const socket = makeSocket('sock-no-peer-layer');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await expect(
      socket._fire('sfu:set-preferred-layer', { producerId: 'x', spatialLayer: 0, temporalLayer: 0 })
    ).resolves.not.toThrow();
  });

  it('revoked membership cannot keep changing consumer layers', async () => {
    const socket = makeSocket('sock-layer-revoked');
    registerSFUHandlers(socket, makeIo(), makeUser());
    const producerId = await seedRoomProducer('ch-layer-revoked', 'layer-revoked');
    await socket._fire('sfu:join', { channelId: 'ch-layer-revoked', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('sfu:create-transport', { channelId: 'ch-layer-revoked', direction: 'recv' });
    await socket._fire('sfu:consume', { channelId: 'ch-layer-revoked', producerId, rtpCapabilities: DEFAULT_RTP_CAPS });
    const consumer = sfuPeers.get('sock-layer-revoked')!.consumers.get(producerId)!;
    Object.defineProperty(consumer, 'type', { value: 'simulcast' });
    repositories.Members.findOne.mockResolvedValueOnce(null);
    await socket._fire('sfu:set-preferred-layer', { producerId, spatialLayer: 1, temporalLayer: 1 });
    expect(consumer.setPreferredLayers).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 10. sfu:leave
// ═══════════════════════════════════════════════════════════════════════════

describe('sfu:leave', () => {
  it('peer temizlenir', async () => {
    const socket = makeSocket('sock-leave');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-leave', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    expect(sfuPeers.has('sock-leave')).toBe(true);

    await socket._fire('sfu:leave', { channelId: 'ch-leave', serverId: null });

    expect(sfuPeers.has('sock-leave')).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 11. voice:state-update
// ═══════════════════════════════════════════════════════════════════════════

describe('voice:state-update', () => {
  it('peer durumu güncellenir ve diğer katılımcılara broadcast edilir', async () => {
    const socket = makeSocket('sock-state');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-state', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    await socket._fire('voice:state-update', {
      channelId:    'ch-state',
      muted:        true,
      deafened:     false,
      screensharing: false,
      video:        false,
    });

    await flushAsyncAuth();

    const peer = sfuPeers.get('sock-state');
    expect(peer?.muted).toBe(true);

    const broadcast = socket._emitted.find(e => e.event.includes('voice:peer-state'));
    expect(broadcast).toBeDefined();
  });

  it('peer yoksa broadcast yapılmaz ama hata fırlatmaz', async () => {
    const socket = makeSocket('sock-state-nopeer');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await expect(
      socket._fire('voice:state-update', { channelId: 'ch-x', muted: false, deafened: false, screensharing: false, video: false })
    ).resolves.not.toThrow();
  });

  it('rejects non-boolean state before mutating or broadcasting peer state', async () => {
    const socket = makeSocket('sock-state-malformed');
    registerSFUHandlers(socket, makeIo(), makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-state-malformed', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    const peer = sfuPeers.get('sock-state-malformed')!;
    await socket._fire('voice:state-update', {
      channelId: 'ch-state-malformed', muted: 'yes', deafened: false, screensharing: false, video: false,
    });
    expect(peer.muted).toBe(false);
    expect(socket._emitted.find(e => e.event.includes('voice:peer-state'))).toBeUndefined();
  });
});


/**
 * `voice:state-update` ve `voice:activity` dinleyicileri SENKRONdur ama içeride
 * `void authorizeMediaRoom(...).then(...)` çalıştırır: yetki çözümü bir sonraki
 * mikrogörev turunda tamamlanır. `_fire()` döndüğünde etki HENÜZ uygulanmamıştır.
 *
 * Bu, yetkilendirmenin asenkron hâle getirilmesinin bir sonucudur ve testlerin
 * "hiç yayın yapılmadı" gibi YANLIŞ bir sonuç görmesine yol açıyordu.
 */
const flushAsyncAuth = () => new Promise<void>((resolve) => setImmediate(resolve));

// ═══════════════════════════════════════════════════════════════════════════
// 12. voice:activity
// ═══════════════════════════════════════════════════════════════════════════

describe('voice:activity', () => {
  it('konuşma durumunu odaya broadcast eder', async () => {
    const socket = makeSocket('sock-activity');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser({ _id: 'user-activity' }));
    // ── ÖN KOŞUL: ODADA OLMAK ────────────────────────────────────────────
    // `voice:activity` artık `requireOwnPeerChannel(channelId)` ile başlıyor:
    // katılmamış bir soket, üyesi olmadığı kanala "konuşuyor" sinyali
    // YAYINLAYAMAZ. Test önce gerçekten katılır.
    await socket._fire('sfu:join', { channelId: 'ch-activity', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    await socket._fire('voice:activity', { channelId: 'ch-activity', speaking: true });
    await flushAsyncAuth();

    const broadcast = socket._emitted.find(e => e.event.includes('voice:activity'));
    expect(broadcast).toBeDefined();
    expect((broadcast!.data as ActivityPayload).speaking).toBe(true);
    expect((broadcast!.data as ActivityPayload).userId).toBe('user-activity');
  });

  it('GÜVENLİK: odada OLMAYAN soket aktivite yayınlayamaz', async () => {
    // Aksi hâlde herhangi bir istemci, üyesi olmadığı bir sesli kanala sahte
    // "konuşuyor" göstergesi enjekte edebilirdi.
    const socket = makeSocket('sock-activity-outsider');
    registerSFUHandlers(socket, makeIo(), makeUser({ _id: 'user-outsider' }));

    await socket._fire('voice:activity', { channelId: 'ch-activity', speaking: true });
    await flushAsyncAuth();

    expect(socket._emitted.find(e => e.event.includes('voice:activity'))).toBeUndefined();
  });

  it('malformed non-boolean speaking state is not broadcast', async () => {
    const socket = makeSocket('sock-activity-malformed');
    registerSFUHandlers(socket, makeIo(), makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-activity-malformed', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    await socket._fire('voice:activity', { channelId: 'ch-activity-malformed', speaking: 'true' });
    expect(socket._emitted.find(e => e.event.includes('voice:activity'))).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 13. disconnect
// ═══════════════════════════════════════════════════════════════════════════

describe('disconnect', () => {
  it('peer temizlenir ve map\'ten silinir', async () => {
    const socket = makeSocket('sock-disconnect');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-disconnect', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    expect(sfuPeers.has('sock-disconnect')).toBe(true);

    await socket._fire('disconnect', undefined);

    expect(sfuPeers.has('sock-disconnect')).toBe(false);
  });

  it('peer yoksa hata fırlatmaz', async () => {
    const socket = makeSocket('sock-no-peer-disconnect');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await expect(
      socket._fire('disconnect', undefined)
    ).resolves.not.toThrow();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 14. MEDIA-11 — geçici sinyal kaybı oturumu yıkmaz (disconnect grace + resume)
// ═══════════════════════════════════════════════════════════════════════════
//
// ÖLÇÜLEN GERÇEK KUSUR (paired-10/3.31.0 yavaş çevrimler; lab-second çevrim 4):
// 64 kbit/s sıkışma yalnızca Socket.IO kalp atışını öldürüyor — ICE/DTLS/SRTP
// medya yolu sağlıklı kalıyor ve A→B yoklaması temizleme sonrası ~1 s'de B'ye
// ulaşıyor (firstProbeAtB=1020ms). Ama sunucu disconnect'te peer'i ANINDA
// yıkıyor (cleanupPeer), istemci de oturumu sıfırdan kuruyor; video ancak
// 12-20 s'de dönüyor. Geçici nedenlerde ('ping timeout', 'transport close',
// 'transport error') cleanup bir grace penceresine ertelenir; istemci pencere
// içinde RESUME join ile dönerse sağ kalan peer yeni sokete re-key edilir ve
// transport/producer/consumer state'i hiç yeniden başlamaz.
describe('MEDIA-11 disconnect grace', () => {
  it('ping timeout peer\'i hemen yıkmaz; grace penceresi sonunda temizler', async () => {
    const socket = makeSocket('sock-grace-ping');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-grace', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    expect(sfuPeers.has('sock-grace-ping')).toBe(true);

    jest.useFakeTimers();
    try {
      await socket._fire('disconnect', 'ping timeout');
      expect(sfuPeers.has('sock-grace-ping')).toBe(true);
      expect(io._find('sfu:peer-left')).toBeUndefined();

      await jest.advanceTimersByTimeAsync(SFU_DISCONNECT_GRACE_MS + 1);
      expect(sfuPeers.has('sock-grace-ping')).toBe(false);
      expect(io._find('sfu:peer-left')).toBeDefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['transport close', 'transport error'])('%s da geçici sayılır ve grace uygular', async (reason) => {
    const socket = makeSocket(`sock-grace-${reason.replace(/\s+/g, '-')}`);
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-grace-reasons', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    jest.useFakeTimers();
    try {
      await socket._fire('disconnect', reason);
      expect(sfuPeers.has(socket.id)).toBe(true);

      await jest.advanceTimersByTimeAsync(SFU_DISCONNECT_GRACE_MS + 1);
      expect(sfuPeers.has(socket.id)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('istemci kaynaklı kopuş grace beklemeden anında temizlenir', async () => {
    const socket = makeSocket('sock-grace-client');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-grace-client', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    await socket._fire('disconnect', 'client namespace disconnect');

    expect(sfuPeers.has('sock-grace-client')).toBe(false);
  });

  it('grace sürerken çağrılan cleanupPeer (tahliye yolu) peer\'i hemen kaldırır', async () => {
    const socket = makeSocket('sock-grace-evict');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());
    await socket._fire('sfu:join', { channelId: 'ch-grace-evict', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    jest.useFakeTimers();
    try {
      await socket._fire('disconnect', 'ping timeout');
      expect(sfuPeers.has('sock-grace-evict')).toBe(true);

      // Tahliye (voice:evicted), oda değişimi ve sahiplik devri cleanupPeer'ı
      // doğrudan çağırır; grace bunu geciktiremez.
      await cleanupPeer('sock-grace-evict', io, 'ch-grace-evict', undefined);
      expect(sfuPeers.has('sock-grace-evict')).toBe(false);

      await jest.advanceTimersByTimeAsync(SFU_DISCONNECT_GRACE_MS + 1);
      expect(sfuPeers.has('sock-grace-evict')).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

// A closed tab or a reload drops the socket as 'transport close', so the old peer
// waits out the grace window. When the same person joins the same room again on a
// fresh page (which cannot name the old socket), that disconnected peer is superseded.
// Otherwise everyone hears and sees them twice for up to 15 s.
describe("a fresh join supersedes the same user's disconnected peer", () => {
  const join = { channelId: 'ch-reload', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS };

  it("retires the same user's peer that is waiting out its grace window", async () => {
    const io = makeIo();
    const closedTab = makeSocket('sock-closed-tab');
    registerSFUHandlers(closedTab, io, makeUser({ _id: 'user-reload' }));
    await closedTab._fire('sfu:join', join);
    await closedTab._fire('disconnect', 'transport close');
    expect(sfuPeers.has('sock-closed-tab')).toBe(true);

    const reloaded = makeSocket('sock-reloaded');
    registerSFUHandlers(reloaded, io, makeUser({ _id: 'user-reload' }));
    await reloaded._fire('sfu:join', join);

    expect(sfuPeers.has('sock-closed-tab')).toBe(false);
    expect([...sfuRooms.get('ch-reload')!.peers.keys()]).toEqual(['sock-reloaded']);
    expect(io._find('sfu:peer-left')).toBeDefined();
  });

  it("keeps a live second device of the same user, another user's disconnected peer, and other rooms", async () => {
    const io = makeIo();
    const liveDevice = makeSocket('sock-live-device');
    registerSFUHandlers(liveDevice, io, makeUser({ _id: 'user-two-devices' }));
    await liveDevice._fire('sfu:join', join);
    const otherUser = makeSocket('sock-other-user');
    registerSFUHandlers(otherUser, io, makeUser({ _id: 'user-other' }));
    await otherUser._fire('sfu:join', join);
    await otherUser._fire('disconnect', 'transport close');
    const elsewhere = makeSocket('sock-elsewhere');
    registerSFUHandlers(elsewhere, io, makeUser({ _id: 'user-two-devices' }));
    await elsewhere._fire('sfu:join', { ...join, channelId: 'ch-other-room' });
    await elsewhere._fire('disconnect', 'transport close');

    const second = makeSocket('sock-second-device');
    registerSFUHandlers(second, io, makeUser({ _id: 'user-two-devices' }));
    await second._fire('sfu:join', join);

    expect(sfuPeers.has('sock-live-device')).toBe(true);
    expect(sfuPeers.has('sock-other-user')).toBe(true);
    expect(sfuPeers.has('sock-elsewhere')).toBe(true);
  });

  it('a resume of that peer after it was superseded is refused, so it cannot come back as a duplicate', async () => {
    const io = makeIo();
    const closedTab = makeSocket('sock-superseded');
    registerSFUHandlers(closedTab, io, makeUser({ _id: 'user-reload-2' }));
    await closedTab._fire('sfu:join', join);
    const { resumeToken } = closedTab._getEmit('sfu:joined')!.data as { resumeToken: string };
    await closedTab._fire('disconnect', 'ping timeout');
    const reloaded = makeSocket('sock-new-page');
    registerSFUHandlers(reloaded, io, makeUser({ _id: 'user-reload-2' }));
    await reloaded._fire('sfu:join', join);

    const late = makeSocket('sock-late-resume');
    registerSFUHandlers(late, io, makeUser({ _id: 'user-reload-2' }));
    await late._fire('sfu:join', { ...join, resume: true, replaces: 'sock-superseded', resumeToken });

    expect(late._getEmit('sfu:error')!.data).toMatchObject({ code: 'RESUME_UNAVAILABLE' });
    expect([...sfuRooms.get('ch-reload')!.peers.keys()]).toEqual(['sock-new-page']);
  });
});

describe('MEDIA-11 resume join', () => {
  it('redirects a resume on the app node to the existing room owner without allocating a router', async () => {
    const socket = makeSocket('sock-resume-app-node');
    const registry = jest.requireMock('../lib/sfuRegistry');
    registry.isLocalRoom.mockResolvedValueOnce(false);
    registry.getRoomOwner.mockResolvedValueOnce('room-owner');
    registerSFUHandlers(socket, makeIo(), makeUser());

    await socket._fire('sfu:join', {
      channelId: 'ch-remote-resume', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS,
      requestId: 'resume-request', replaces: 'prior-owner-socket', resume: true, resumeToken: 'prior-token',
    });

    expect(socket._getEmit('sfu:redirect')?.data).toMatchObject({
      channelId: 'ch-remote-resume', requestId: 'resume-request', ownerNodeId: 'room-owner',
    });
    expect(sfuRooms.has('ch-remote-resume')).toBe(false);
    expect(sfuPeers.has(socket.id)).toBe(false);
    expect(socket._joined).toHaveLength(0);
  });

  it('accepts only one replacement when the same disconnected call reconnects concurrently', async () => {
    const original = makeSocket('sock-resume-source');
    const replacements = [makeSocket('sock-resume-first'), makeSocket('sock-resume-second')];
    const io = makeIo();
    for (const socket of [original, ...replacements]) registerSFUHandlers(socket, io, makeUser());
    const join = { channelId: 'ch-resume-conflict', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS };
    await original._fire('sfu:join', join);
    const peer = sfuPeers.get(original.id);
    const { resumeToken } = original._getEmit('sfu:joined')!.data as { resumeToken: string };
    await original._fire('disconnect', 'transport close');

    await Promise.all(replacements.map(socket => socket._fire('sfu:join', {
      ...join, resume: true, replaces: original.id, resumeToken,
    })));

    const committed = replacements.filter(socket => socket._getEmit('sfu:joined'));
    expect(committed).toHaveLength(1);
    const refused = replacements.find(socket => socket !== committed[0])!;
    expect(refused._getEmit('sfu:error')!.data).toMatchObject({ code: 'RESUME_UNAVAILABLE' });
    expect(refused._activeRooms.has('voice:ch-resume-conflict')).toBe(false);
    expect(sfuPeers.get(committed[0]!.id)).toBe(peer);
    expect([...sfuRooms.get(join.channelId)!.peers.keys()]).toEqual([committed[0]!.id]);
  });

  it('grace içinde resume join peer\'i yeni sokete re-key eder ve medya state\'ini korur', async () => {
    const oldSocket = makeSocket('sock-resume-old');
    const io        = makeIo();
    registerSFUHandlers(oldSocket, io, makeUser());
    await oldSocket._fire('sfu:join', { channelId: 'ch-resume', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    const peer = sfuPeers.get('sock-resume-old');
    expect(peer).toBeDefined();
    const { resumeToken } = oldSocket._getEmit('sfu:joined')!.data as { resumeToken: string };
    expect(resumeToken).toMatch(/^[A-Za-z0-9_-]{32}$/);

    jest.useFakeTimers();
    try {
      await oldSocket._fire('disconnect', 'ping timeout');

      const newSocket = makeSocket('sock-resume-new');
      registerSFUHandlers(newSocket, io, makeUser());
      await newSocket._fire('sfu:join', {
        channelId: 'ch-resume', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS,
        replaces: 'sock-resume-old', resume: true, resumeToken,
      });

      // AYNI peer nesnesi: transport/producer/consumer hiç yeniden kurulmadı.
      expect(sfuPeers.get('sock-resume-new')).toBe(peer);
      expect(sfuPeers.has('sock-resume-old')).toBe(false);
      const joined = newSocket._getEmit('sfu:joined');
      expect(joined).toBeDefined();
      expect((joined!.data as { resumed?: boolean }).resumed).toBe(true);
      expect((joined!.data as { resumeToken: string }).resumeToken).not.toBe(resumeToken);
      // Odadaki diğer katılımcılar kimlik değişimini yeniden eşleme olarak alır.
      expect(newSocket._getEmit('to:voice:ch-resume:sfu:peer-reattached')).toBeDefined();
      // Grace iptal edildi: pencere geçse de oturum yaşamaya devam eder.
      await jest.advanceTimersByTimeAsync(SFU_DISCONNECT_GRACE_MS + 1);
      expect(sfuPeers.get('sock-resume-new')).toBe(peer);
    } finally {
      jest.useRealTimers();
    }
  });

  it('eski peer bulunamazsa resume RESUME_UNAVAILABLE ile reddedilir', async () => {
    const socket = makeSocket('sock-resume-gone');
    const io     = makeIo();
    registerSFUHandlers(socket, io, makeUser());

    await socket._fire('sfu:join', {
      channelId: 'ch-resume-gone', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS,
      replaces: 'sock-never-existed', resume: true,
    });

    const err = socket._getEmit('sfu:error');
    expect(err).toBeDefined();
    expect((err!.data as { code?: string }).code).toBe('RESUME_UNAVAILABLE');
    // Reddedilen resume yeni bir peer bırakmaz; istemci tam yeniden kurulumla
    // geri dönmelidir.
    expect(sfuPeers.has('sock-resume-gone')).toBe(false);
  });

  it('başka bir kullanıcının oturumu resume edilemez', async () => {
    const owner = makeSocket('sock-resume-owner');
    const io    = makeIo();
    registerSFUHandlers(owner, io, makeUser({ _id: 'user-owner' }));
    await owner._fire('sfu:join', { channelId: 'ch-resume-user', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });
    const ownerPeer = sfuPeers.get('sock-resume-owner');
    expect(ownerPeer).toBeDefined();
    const { resumeToken } = owner._getEmit('sfu:joined')!.data as { resumeToken: string };

    await owner._fire('disconnect', 'ping timeout');

    const other = makeSocket('sock-resume-other');
    registerSFUHandlers(other, io, makeUser({ _id: 'user-other', displayName: 'Diğer' }));
    await other._fire('sfu:join', {
      channelId: 'ch-resume-user', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS,
      replaces: 'sock-resume-owner', resume: true, resumeToken,
    });

    expect((other._getEmit('sfu:error')!.data as { code?: string }).code).toBe('RESUME_UNAVAILABLE');
    // Sahibin oturumu dokunulmadan kalır.
    expect(sfuPeers.get('sock-resume-owner')).toBe(ownerPeer);
  });

  it('resume olmadan replaces hâlâ eski usul değiştirme temizliği yapar', async () => {
    const stale = makeSocket('sock-replace-stale');
    const io    = makeIo();
    registerSFUHandlers(stale, io, makeUser());
    await stale._fire('sfu:join', { channelId: 'ch-replace', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS });

    const fresh = makeSocket('sock-replace-fresh');
    registerSFUHandlers(fresh, io, makeUser());
    await fresh._fire('sfu:join', {
      channelId: 'ch-replace', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS,
      replaces: 'sock-replace-stale',
    });

    // Klasik sözleşme: eski peer yok edilir, yeni bağımsız peer kurulur.
    expect(sfuPeers.has('sock-replace-stale')).toBe(false);
    expect(sfuPeers.has('sock-replace-fresh')).toBe(true);
    expect(sfuPeers.get('sock-replace-fresh')).not.toBe(sfuPeers.get('sock-replace-stale'));
    const joined = fresh._getEmit('sfu:joined');
    expect((joined!.data as { resumed?: boolean }).resumed).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ÇOK-NODE SAHİPLİK YARIŞI — KAYBEDEN YÖNLENDİRİR, İKİNCİ ODA AÇMAZ
// ═══════════════════════════════════════════════════════════════════════════
// `isLocalRoom()` kontrolü ile oda oluşturma arasında BAŞKA bir node odayı
// sahiplenebilir (kontrol-et-sonra-davran). Eskiden kayıt koşulsuz `SETEX`
// kullandığı için iki node aynı kanal için AYRI odalar açıyor ve
// katılımcılar birbirini duyamıyordu.
//
// Artık talep atomiktir; kaybeden node yerel oda AÇMAZ ve istemciyi kanonik
// node'a yönlendirir. Bu davranış ölçülmezse düzeltme sessizce geri alınabilir.
describe('sfu:join — oda başka node tarafından sahiplenilmişse', () => {
  const registry = require('../lib/sfuRegistry');

  afterEach(() => {
    registry.claimRoom.mockImplementation(async (channelId: string) => ({ owned: true, owner: 'test-node', leaseToken: `lease:${channelId}` }));
    registry.isLocalRoom.mockImplementation(async () => true);
  });

  it('YEREL ODA AÇMAZ ve sfu:redirect emit eder', async () => {
    // Kayıt "boş" göründü (isLocalRoom true) ama talep anında başka node kazandı.
    registry.isLocalRoom.mockImplementation(async () => true);
    registry.claimRoom.mockImplementation(async () => ({ owned: false, owner: 'other-node' }));

    const socket = makeSocket('sock-claim-lost');
    registerSFUHandlers(socket, makeIo(), makeUser());

    await socket._fire('sfu:join', {
      channelId: 'ch-claim-lost', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    const redirect = socket._getEmit('sfu:redirect');
    expect(redirect).toBeDefined();
    expect((redirect!.data as { ownerNodeId: string }).ownerNodeId).toBe('other-node');

    // EN ÖNEMLİ İDDİA: ikinci bir yerel oda OLUŞMAMALI.
    expect(sfuRooms.has('ch-claim-lost')).toBe(false);
    expect(socket._getEmit('sfu:joined')).toBeUndefined();
  });

  it('YANLIŞ POZİTİF KONTROLÜ: talep kazanılırsa normal katılım sürer', async () => {
    registry.claimRoom.mockImplementation(async (channelId: string) => ({ owned: true, owner: 'test-node', leaseToken: `lease:${channelId}` }));

    const socket = makeSocket('sock-claim-won');
    registerSFUHandlers(socket, makeIo(), makeUser());

    await socket._fire('sfu:join', {
      channelId: 'ch-claim-won', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    expect(socket._getEmit('sfu:redirect')).toBeUndefined();
    expect(socket._getEmit('sfu:joined')).toBeDefined();
    expect(sfuRooms.has('ch-claim-won')).toBe(true);
  });

  it('registry claim hatasında yerel oda açmaz ve SFU katılımını fail-closed reddeder', async () => {
    registry.claimRoom.mockRejectedValueOnce(new Error('redis ownership unavailable'));

    const socket = makeSocket('sock-claim-error');
    registerSFUHandlers(socket, makeIo(), makeUser());

    await socket._fire('sfu:join', {
      channelId: 'ch-claim-error', serverId: null, rtpCapabilities: DEFAULT_RTP_CAPS,
    });

    expect(sfuRooms.has('ch-claim-error')).toBe(false);
    expect(socket._getEmit('sfu:joined')).toBeUndefined();
    expect(socket._getEmit('sfu:error')).toBeDefined();
  });
});
