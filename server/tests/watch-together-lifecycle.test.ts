// server/tests/watch-together-lifecycle.test.ts
// ════════════════════════════════════════════════════════════════════════════
// WATCH TOGETHER YAŞAM DÖNGÜSÜ (Round 9) — GERÇEK socket.io düzeneği
// ════════════════════════════════════════════════════════════════════════════
//
// Watch oturumu (wt:*) activity yaşam döngüsünden (activity:*) AYRI bir
// otoriter durumdur. Bu dosya iki katmanın birlikte doğru temizlendiğini
// pinler:
//
//   · `wt:leave` — katılımcı kendi soketiyle ayrılır; son katılımcıda
//     oturum depodan silinir ve `wt:ended` duyurulur.
//   · `activity:leave` (SIRADAN katılımcı) — yalnız o SOKET watch
//     oturumundan çıkarılır; diğer sekmelerin katılımı korunur.
//   · `activity:leave` (HOST → activity:ended) — kanalın watch oturumu
//     tamamen biter, depodan silinir, `wt:ended` yayınlanır ve soketler
//     `wt:<channelId>` odasından çıkarılır.
//   · `disconnect` — aynı temizlik sunucu tarafından yapılır (istemci
//     `wt:leave` göndermeden bağlantı kopabilir).
//   · `activity:start` — önceki oturumdan kalan bayat watch durumu yeni
//     aktivite başlamadan önce temizlenir.
//
// Bu testler ÖNCE yazıldı: düzeltme öncesi `wt:leave` bilinmiyordu,
// activity:leave/ended watch deposuna dokunmuyordu.
//
// KAPSAM NOTU (korunur): istemci montajı YouTube CSP frame-src kararına dek
// kapalıdır; bu dosya YALNIZ sunucu sözleşmesini doğrular.

import { createServer } from 'http';
import { AddressInfo } from 'net';
import { Server as IOServer, type Socket as ServerSocket } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { registerWatchTogetherHandlers, detachWatchSocket, endWatchSession, type WatchSession } from '../socket/handlers/activities/watch-together';
import { watchSessions } from '../socket/handlers/activities/watch-store';
import { registerActivityHandlers } from '../socket/handlers/activities';
import { activityStore } from '../socket/handlers/activity-store';
import { canViewChannel, resolvePermissions, hasPermission } from '../lib/permissions';
import { Channels } from '../db/repositories';

jest.mock('../lib/permissions', () => ({
  ...jest.requireActual('../lib/permissions'),
  canViewChannel: jest.fn().mockResolvedValue(true),
  resolvePermissions: jest.fn().mockResolvedValue(0xffffffff),
  hasPermission: jest.fn().mockReturnValue(true),
}));
jest.mock('../db/repositories', () => ({
  ...jest.requireActual('../db/repositories'),
  Channels: { findById: jest.fn().mockResolvedValue({ _id: 'c', serverId: 'srv-1' }) },
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function waitFor(socket: ClientSocket, event: string): Promise<unknown> {
  return new Promise((resolve) => socket.once(event, resolve));
}

async function ensureConnected(client: ClientSocket): Promise<void> {
  if (client.connected) return;
  client.connect();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), 2_000);
    client.once('connect', () => { clearTimeout(timer); resolve(); });
  });
}

/** Sunucu tarafı asenkron temizliği gözlemlemek için kısa yoklama. */
async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('koşul zaman aşımına uğradı');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function serverSocketFor(emitter: ClientSocket): ServerSocket {
  // Aynı kullanıcının iki sekmesi olabilir; `client.id` sunucu soketinin
  // kimliğidir ve sekmeler arasında tekildir. Yeniden bağlanma sırasında
  // tanımsız olabileceği için userId yedeği korunur.
  const byId = typeof emitter.id === 'string' && emitter.id
    ? ioServer.sockets.sockets.get(emitter.id)
    : undefined;
  if (byId) return byId;
  const wanted = (emitter.auth as { userId?: string }).userId ?? '';
  for (const s of ioServer.sockets.sockets.values()) {
    if (s.handshake.auth?.userId === wanted) return s;
  }
  throw new Error(`Sunucu soketi bulunamadı: ${wanted}`);
}

/** Ses odası + kanal odası üyeliğini kur (üretimde voice:join sonrası olur). */
async function grantChannelMembership(emitter: ClientSocket, channelId: string): Promise<void> {
  const serverSocket = serverSocketFor(emitter);
  serverSocket.join(`voice:${channelId}`);
  serverSocket.join(`channel:${channelId}`);
}

let _n = 0;
const uniqueChannel = () => `ch-wtl-${Date.now()}-${++_n}`;

function seededSession(channelId: string, sessionId: string): WatchSession {
  return {
    sessionId, channelId, videoId: 'dQw4w9WgXcQ', playing: false,
    positionMs: 0, updatedAt: 1, revision: 3,
    participants: new Map([['stale-socket', { userId: 'stale-user', displayName: 'Eski' }]]),
    hostSocketId: 'stale-socket', createdAt: 1, queue: [], handedOver: false,
  };
}

// ── Setup ─────────────────────────────────────────────────────────────────────

let httpServer: ReturnType<typeof createServer>;
let ioServer: IOServer;
let clientA: ClientSocket;
let clientB: ClientSocket;
let port: number;

beforeAll((done) => {
  httpServer = createServer();
  ioServer = new IOServer(httpServer);

  ioServer.on('connection', (socket) => {
    const userId = socket.handshake.auth.userId as string;
    registerActivityHandlers(socket, ioServer, userId);
    registerWatchTogetherHandlers(socket, ioServer, {
      _id: userId,
      displayName: `Ad-${userId}`,
      avatarColor: '#2d9cdb',
    });
  });

  httpServer.listen(0, () => {
    port = (httpServer.address() as AddressInfo).port;
    clientA = ioc(`http://localhost:${port}`, { auth: { userId: 'userA' }, forceNew: true });
    clientB = ioc(`http://localhost:${port}`, { auth: { userId: 'userB' }, forceNew: true });
    let connected = 0;
    const onConnect = () => { if (++connected === 2) done(); };
    clientA.on('connect', onConnect);
    clientB.on('connect', onConnect);
  });
});

afterAll((done) => {
  clientA?.disconnect();
  clientB?.disconnect();
  ioServer.close(() => {
    if (httpServer.listening) httpServer.close(done);
    else done();
  });
});

beforeEach(() => {
  watchSessions.clear();
  activityStore._localSessions_TEST_ONLY.clear();
});

/** A host olarak activity başlatır; sessionId döner. */
async function startActivity(client: ClientSocket, channelId: string): Promise<string> {
  await grantChannelMembership(client, channelId);
  const startedP = waitFor(client, 'activity:started');
  client.emit('activity:start', { activityId: 'watch-together', channelId, serverId: 'srv-1' });
  const started = await startedP as { sessionId: string };
  return started.sessionId;
}

/** İki istemciyi activity + watch oturumuna yerleştirir. */
async function joinBoth(clientHost: ClientSocket, clientGuest: ClientSocket, channelId: string) {
  const sessionId = await startActivity(clientHost, channelId);

  await grantChannelMembership(clientGuest, channelId);
  const joinedP = waitFor(clientGuest, 'activity:join_ok');
  clientGuest.emit('activity:join', { channelId, sessionId });
  await joinedP;

  const hostStateP = waitFor(clientHost, 'wt:state');
  clientHost.emit('wt:join', { channelId, sessionId });
  await hostStateP;

  const guestStateP = waitFor(clientGuest, 'wt:state');
  clientGuest.emit('wt:join', { channelId, sessionId });
  await guestStateP;

  return sessionId;
}

// ══════════════════════════════════════════════════════════════
// wt:leave — açık ayrılma
// ══════════════════════════════════════════════════════════════

describe('wt:leave', () => {
  it('son katılımcı wt:leave edince oturum depodan silinir ve wt:ended yayınlanır', async () => {
    const ch = uniqueChannel();
    await grantChannelMembership(clientA, ch);
    const stateP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: `sess-${ch}` });
    await stateP;

    const endedP = waitFor(clientA, 'wt:ended');
    clientA.emit('wt:leave', { channelId: ch });
    const ended = await endedP as { channelId: string };

    expect(ended.channelId).toBe(ch);
    expect(watchSessions.has(ch)).toBe(false);
    expect(serverSocketFor(clientA).rooms.has(`wt:${ch}`)).toBe(false);
  });

  it('bir katılımcı ayrılınca oturum sürer, kalan katılımcı participant-left alır', async () => {
    const ch = uniqueChannel();
    const sess = await joinBoth(clientA, clientB, ch);

    const leftP = waitFor(clientA, 'wt:participant-left');
    clientB.emit('wt:leave', { channelId: ch });
    const left = await leftP as { userId: string };
    expect(left.userId).toBe('userB');

    expect(watchSessions.get(ch)?.participants.size).toBe(1);
    expect([...watchSessions.get(ch)!.participants.values()].map(p => p.userId)).toEqual(['userA']);

    // Ayrılan soket artık otoriter durum istese de state almaz.
    const noState = new Promise<'ZAMAN_ASIMI'>(resolve => setTimeout(() => resolve('ZAMAN_ASIMI'), 300));
    const raced = await Promise.race([
      waitFor(clientB, 'wt:state').then(() => 'STATE_GELDI' as const),
      noState,
    ]);
    clientB.emit('wt:sync-request', { channelId: ch, sessionId: sess });
    expect(raced).toBe('ZAMAN_ASIMI');
  });

  it('wt:leave yalnız gönderen soketi çıkarır (aynı kullanıcının diğer sekmesi korunur)', async () => {
    const ch = uniqueChannel();
    const secondTab = ioc(`http://localhost:${port}`, { auth: { userId: 'userA' }, forceNew: true });
    await new Promise<void>(resolve => secondTab.once('connect', () => resolve()));
    try {
      await grantChannelMembership(clientA, ch);
      await grantChannelMembership(secondTab, ch);
      const sess = `sess-${ch}`;

      const stateP = waitFor(clientA, 'wt:state');
      clientA.emit('wt:join', { channelId: ch, sessionId: sess });
      await stateP;
      const secondStateP = waitFor(secondTab, 'wt:state');
      secondTab.emit('wt:join', { channelId: ch, sessionId: sess });
      await secondStateP;

      expect(watchSessions.get(ch)?.participants.size).toBe(2);

      const leftP = waitFor(secondTab, 'wt:participant-left');
      clientA.emit('wt:leave', { channelId: ch });
      await leftP;

      const remaining = watchSessions.get(ch);
      expect(remaining?.participants.size).toBe(1);
      expect(serverSocketFor(secondTab).rooms.has(`wt:${ch}`)).toBe(true);
      expect(serverSocketFor(clientA).rooms.has(`wt:${ch}`)).toBe(false);
    } finally {
      secondTab.disconnect();
    }
  });

  it('bozuk wt:leave yükü yok sayılır; oturum değişmez', async () => {
    const ch = uniqueChannel();
    await grantChannelMembership(clientA, ch);
    const stateP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: `sess-${ch}` });
    await stateP;

    const noEnded = new Promise<'ZAMAN_ASIMI'>(resolve => setTimeout(() => resolve('ZAMAN_ASIMI'), 300));
    clientA.emit('wt:leave', null);
    clientA.emit('wt:leave', { channelId: 42 });
    clientA.emit('wt:leave', { channelId: 'x'.repeat(129) });
    const raced = await Promise.race([
      waitFor(clientA, 'wt:ended').then(() => 'ENDED_GELDI' as const),
      noEnded,
    ]);
    expect(raced).toBe('ZAMAN_ASIMI');
    expect(watchSessions.get(ch)?.participants.size).toBe(1);
  });

  it('watch odasında olmayan soketin wt:leave çağrısı oturumu etkilemez', async () => {
    const joined = uniqueChannel();
    const foreign = uniqueChannel();
    await grantChannelMembership(clientA, joined);
    watchSessions.set(foreign, seededSession(foreign, 'foreign-session'));

    clientA.emit('wt:leave', { channelId: foreign });
    await new Promise(resolve => setTimeout(resolve, 150));

    expect(watchSessions.get(foreign)?.participants.size).toBe(1);
    expect(watchSessions.get(foreign)?.sessionId).toBe('foreign-session');
  });
});

// ══════════════════════════════════════════════════════════════
// activity:leave / activity:ended bağlantısı
// ══════════════════════════════════════════════════════════════

describe('activity yaşam döngüsü → watch temizliği', () => {
  beforeEach(async () => {
    await ensureConnected(clientA);
    await ensureConnected(clientB);
  });

  it('SIRADAN katılımcı activity:leave edince yalnız o soket watch oturumundan çıkar', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);
    expect(watchSessions.get(ch)?.participants.size).toBe(2);

    const leftP = waitFor(clientA, 'wt:participant-left');
    clientB.emit('activity:leave', { channelId: ch });
    const left = await leftP as { userId: string };
    expect(left.userId).toBe('userB');

    const remaining = watchSessions.get(ch);
    expect(remaining?.participants.size).toBe(1);
    expect([...remaining!.participants.values()].map(p => p.userId)).toEqual(['userA']);
    expect(serverSocketFor(clientB).rooms.has(`wt:${ch}`)).toBe(false);
    // Activity sürüyor (host kaldı) → watch oturumu da sürmeli.
    expect(activityStore._localSessions_TEST_ONLY.has(ch)).toBe(true);
  });

  it('HOST activity:leave edince kanalın watch oturumu tamamen biter ve soketler odadan çıkar', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);

    const endedP = waitFor(clientB, 'wt:ended');
    clientA.emit('activity:leave', { channelId: ch });
    const ended = await endedP as { channelId: string };

    expect(ended.channelId).toBe(ch);
    expect(watchSessions.has(ch)).toBe(false);
    expect(serverSocketFor(clientA).rooms.has(`wt:${ch}`)).toBe(false);
    expect(serverSocketFor(clientB).rooms.has(`wt:${ch}`)).toBe(false);
  });

  it('bağlantı kopması watch katılımını temizler; son sokette oturum silinir', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);

    const leftP = waitFor(clientA, 'wt:participant-left');
    clientB.disconnect();
    await leftP;
    expect(watchSessions.get(ch)?.participants.size).toBe(1);

    // `wt:ended` ayrılan sokete ulaşamaz (socket.io kopan soketi odadan önce
    // çıkarır); bu yüzden son-soket temizliği OTORİTER DEPODAN gözlenir.
    clientA.disconnect();
    await waitUntil(() => !watchSessions.has(ch));

    await ensureConnected(clientA);
    await ensureConnected(clientB);
  });

  it('activity:start bayat watch oturumunu temizler', async () => {
    const ch = uniqueChannel();
    watchSessions.set(ch, seededSession(ch, 'old-session'));
    expect(watchSessions.has(ch)).toBe(true);

    await startActivity(clientA, ch);
    expect(watchSessions.has(ch)).toBe(false);
  });

  it('activity:start sırasında Redis temizliği düşse bile aktivite başlar (fail-safe)', async () => {
    const ch = uniqueChannel();
    watchSessions.set(ch, seededSession(ch, 'old-session'));
    const spy = jest.spyOn(watchSessions, 'delete').mockImplementationOnce(() => {
      throw new Error('redis down');
    });
    try {
      const sessionId = await startActivity(clientA, ch);
      expect(typeof sessionId).toBe('string');
      expect(activityStore._localSessions_TEST_ONLY.has(ch)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

// ══════════════════════════════════════════════════════════════
// Dışa açık temizlik yardımcıları — doğrudan sözleşme
// ══════════════════════════════════════════════════════════════
// Bu yardımcılar `activity:*` yolundan da çağrılır; soket bağlamı olmadan
// (yalnız `io` veya hiç bağlam olmadan) güvenle çalışmalıdır.

type WatchCtx = NonNullable<Parameters<typeof detachWatchSocket>[2]>;

function twoParticipantSession(ch: string): WatchSession {
  const session = seededSession(ch, `sess-${ch}`);
  session.participants = new Map([
    ['host-sock', { userId: 'hostUser', displayName: 'Host' }],
    ['guest-sock', { userId: 'guestUser', displayName: 'Guest' }],
  ]);
  session.hostSocketId = 'host-sock';
  return session;
}

function recordingIo(sink: string[]): WatchCtx['io'] {
  return {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        sink.push(`${room}|${event}|${JSON.stringify(payload)}`);
        return true;
      },
    }),
    in: () => ({ socketsLeave: (room: string) => { sink.push(`${room}|leave`); } }),
  } as unknown as WatchCtx['io'];
}

describe('dışa açık temizlik yardımcıları', () => {
  it('geçersiz girdiler sessizce yok sayılır (sözleşme ihlali fırlatmaz)', async () => {
    await expect(detachWatchSocket('', 'sock')).resolves.toBe(false);
    await expect(detachWatchSocket('ch-x', '')).resolves.toBe(false);
    await expect(detachWatchSocket('ch-x', 42 as unknown as string)).resolves.toBe(false);
    await expect(endWatchSession('')).resolves.toBeUndefined();
  });

  it('soket bağlamı olmadan katılımcıyı çıkarır ve host devrini io üzerinden yayınlar', async () => {
    const ch = uniqueChannel();
    watchSessions.set(ch, twoParticipantSession(ch));
    const sink: string[] = [];

    const removed = await detachWatchSocket(ch, 'host-sock', { io: recordingIo(sink) });

    expect(removed).toBe(true);
    expect([...watchSessions.get(ch)!.participants.keys()]).toEqual(['guest-sock']);
    expect(watchSessions.get(ch)!.hostSocketId).toBe('guest-sock');
    expect(sink.some(entry => entry.includes('wt:host-changed'))).toBe(true);
    expect(sink.some(entry => entry.includes('wt:participant-left'))).toBe(true);
  });

  it('oturum tamamen biter; oda tahliyesi adaptör hatasında bile yutulur', async () => {
    const ch = uniqueChannel();
    watchSessions.set(ch, twoParticipantSession(ch));
    const sink: string[] = [];

    await endWatchSession(ch, { io: recordingIo(sink) });

    expect(watchSessions.has(ch)).toBe(false);
    expect(sink.some(entry => entry.includes('wt:ended'))).toBe(true);
    expect(sink.some(entry => entry.includes('|leave'))).toBe(true);

    // Oturum yokken de oda tahliyesi denenir; adaptör fırlatsa da dışarı sızmaz.
    const brokenIo = {
      to: () => ({ emit: () => true }),
      in: () => { throw new Error('adapter down'); },
    } as unknown as WatchCtx['io'];
    await expect(endWatchSession(uniqueChannel(), { io: brokenIo })).resolves.toBeUndefined();
  });
});
