// server/tests/draw-together-lifecycle.test.ts
// ════════════════════════════════════════════════════════════════════════════
// DRAW TOGETHER YAŞAM DÖNGÜSÜ (Round 9 / Birim 4) — GERÇEK socket.io düzeneği
// ════════════════════════════════════════════════════════════════════════════
//
// Watch Together ile aynı sınıf borç: draw oturumu otoriter depoda
// (`draw-store`) yaşıyor ama yalnız soket `disconnect` olayında temizleniyordu.
// Activity yaşam döngüsü (host ayrıldı, bitti, yeni activity başladı) draw
// deposuna dokunmuyordu:
//
//   · yetim Redis kaydı (6 saat TTL) — yeni oturum "Draw session id mismatch"
//     ile reddediliyordu,
//   · eski soketler yeni oturumun yayınlarını alıyordu,
//   · istemci açıkça ayrılamıyordu (`draw:leave` yoktu).
//
// Bu dosya ÖNCE yazıldı; düzeltme öncesi koşuda kırmızıydı.
//
// KAPSAM NOTU (korunur): istemci montajı sahibi kararına dek kapalıdır; bu
// dosya YALNIZ sunucu sözleşmesini doğrular.

import { createServer } from 'http';
import { AddressInfo } from 'net';
import { Server as IOServer, type Socket as ServerSocket } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import {
  registerDrawTogetherHandlers,
  detachDrawSocket,
  endDrawSession,
  type DrawSession,
} from '../socket/handlers/activities/draw-together';
import { drawSessions, drawStore } from '../socket/handlers/activities/draw-store';
import { registerActivityHandlers } from '../socket/handlers/activities';
import { activityStore } from '../socket/handlers/activity-store';
import { canViewChannel } from '../lib/permissions';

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

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('koşul zaman aşımına uğradı');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function ensureConnected(client: ClientSocket): Promise<void> {
  if (client.connected) return;
  client.connect();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), 2_000);
    client.once('connect', () => { clearTimeout(timer); resolve(); });
  });
}

function serverSocketFor(emitter: ClientSocket): ServerSocket {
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

async function grantChannelMembership(emitter: ClientSocket, channelId: string): Promise<void> {
  const serverSocket = serverSocketFor(emitter);
  serverSocket.join(`voice:${channelId}`);
  serverSocket.join(`channel:${channelId}`);
}

let _n = 0;
const uniqueChannel = () => `ch-dtl-${Date.now()}-${++_n}`;

function seededSession(channelId: string, sessionId: string): DrawSession {
  return {
    sessionId, channelId, strokes: [], activeStrokes: new Map(),
    participants: new Map([['stale-socket', { userId: 'stale-user', displayName: 'Eski', color: '#fff' }]]),
    createdAt: 1, hostSocketId: 'stale-socket',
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
    registerDrawTogetherHandlers(socket, ioServer, {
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
  drawSessions.clear();
  activityStore._localSessions_TEST_ONLY.clear();
});

async function startActivity(client: ClientSocket, channelId: string): Promise<string> {
  await grantChannelMembership(client, channelId);
  const startedP = waitFor(client, 'activity:started');
  client.emit('activity:start', { activityId: 'draw-together', channelId, serverId: 'srv-1' });
  const started = await startedP as { sessionId: string };
  return started.sessionId;
}

async function joinBoth(clientHost: ClientSocket, clientGuest: ClientSocket, channelId: string) {
  const sessionId = await startActivity(clientHost, channelId);

  await grantChannelMembership(clientGuest, channelId);
  const joinedP = waitFor(clientGuest, 'activity:join_ok');
  clientGuest.emit('activity:join', { channelId, sessionId });
  await joinedP;

  const hostStateP = waitFor(clientHost, 'draw:state');
  clientHost.emit('draw:join', { channelId, sessionId });
  await hostStateP;

  const guestStateP = waitFor(clientGuest, 'draw:state');
  clientGuest.emit('draw:join', { channelId, sessionId });
  await guestStateP;

  return sessionId;
}

it('includes strokes committed while a guest waits for final canvas authorization', async () => {
  const channelId = uniqueChannel();
  const sessionId = await startActivity(clientA, channelId);
  await grantChannelMembership(clientB, channelId);
  const hostState = waitFor(clientA, 'draw:state');
  clientA.emit('draw:join', { channelId, sessionId });
  await hostState;

  let releaseAuthorization!: () => void;
  const authorization = new Promise<void>(resolve => { releaseAuthorization = resolve; });
  const canView = jest.mocked(canViewChannel);
  const original = canView.getMockImplementation();
  const get = drawStore.get.bind(drawStore);
  const storeRead = jest.spyOn(drawStore, 'get').mockImplementation(async (id) => {
    // A Redis read returns a separate snapshot from the next mutation.
    return structuredClone(await get(id));
  });
  let checkingGuest = false;
  canView.mockImplementation(async (userId) => {
    if (userId === 'userB' && serverSocketFor(clientB).rooms.has(`draw:${channelId}`)) {
      checkingGuest = true;
      await authorization;
    }
    return true;
  });

  try {
    const guestState = waitFor(clientB, 'draw:state');
    clientB.emit('draw:join', { channelId, sessionId });
    await waitUntil(() => checkingGuest);

    const complete = waitFor(clientB, 'draw:stroke-end');
    const stroke = { channelId, tool: 'pen', color: '#000000', size: 4, opacity: 1, points: [{ x: 10, y: 20 }] };
    clientA.emit('draw:stroke', { ...stroke, id: 'completed-stroke' });
    await waitUntil(() => drawSessions.get(channelId)?.activeStrokes.size === 1);
    clientA.emit('draw:stroke-end', { channelId, strokeId: 'completed-stroke' });
    await complete;

    const points = Array.from({ length: 9 }, (_, i) => ({ x: 10 + i, y: 20 }));
    const dragging = waitFor(clientB, 'draw:stroke');
    clientA.emit('draw:stroke', { ...stroke, id: 'in-progress-stroke' });
    await dragging;
    for (let end = 2; end <= points.length; end++) {
      const update = waitFor(clientB, 'draw:stroke');
      const window = points.slice(Math.max(0, end - 5), end);
      clientA.emit('draw:stroke', { channelId, strokeId: 'in-progress-stroke', points: window });
      expect(await update).toMatchObject({ id: 'in-progress-stroke', points: window });
    }

    releaseAuthorization();
    expect(await guestState).toMatchObject({ strokes: [
      { id: 'completed-stroke', complete: true },
      { id: 'in-progress-stroke', complete: false, points },
    ] });

    const finished = waitFor(clientB, 'draw:stroke-end');
    clientA.emit('draw:stroke-end', { channelId, strokeId: 'in-progress-stroke' });
    await finished;
    expect(drawSessions.get(channelId)?.strokes[1]).toMatchObject({
      id: 'in-progress-stroke', complete: true, points,
    });
  } finally {
    releaseAuthorization();
    canView.mockImplementation(original ?? (async () => true));
    storeRead.mockRestore();
  }
});

it('refuses draw:join beyond the participant cap (watch-together parity)', async () => {
  const channelId = uniqueChannel();
  const sessionId = await startActivity(clientA, channelId);
  const hostState = waitFor(clientA, 'draw:state');
  clientA.emit('draw:join', { channelId, sessionId });
  await hostState;

  const session = drawSessions.get(channelId);
  expect(session).toBeTruthy();
  for (let i = session!.participants.size; i < 50; i++) {
    session!.participants.set(`filler-${i}`, { userId: `filler-user-${i}`, displayName: 'Dolg', color: '#fff' });
  }
  expect(session!.participants.size).toBe(50);

  await grantChannelMembership(clientB, channelId);
  const errorP = waitFor(clientB, 'error:message');
  let gotState = false;
  clientB.once('draw:state', () => { gotState = true; });
  clientB.emit('draw:join', { channelId, sessionId });
  const error = await errorP as { event?: string };
  expect(error.event).toBe('draw:join');
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(gotState).toBe(false);
  expect([...drawSessions.get(channelId)!.participants.values()].some((p) => p.userId === 'userB')).toBe(false);
});

// ══════════════════════════════════════════════════════════════
// draw:leave — açık ayrılma
// ══════════════════════════════════════════════════════════════

describe('draw:leave', () => {
  it('son katılımcı draw:leave edince oturum depodan silinir ve draw:ended yayınlanır', async () => {
    const ch = uniqueChannel();
    await grantChannelMembership(clientA, ch);
    const stateP = waitFor(clientA, 'draw:state');
    clientA.emit('draw:join', { channelId: ch, sessionId: `sess-${ch}` });
    await stateP;

    const endedP = waitFor(clientA, 'draw:ended');
    clientA.emit('draw:leave', { channelId: ch });
    const ended = await endedP as { channelId: string };

    expect(ended.channelId).toBe(ch);
    expect(drawSessions.has(ch)).toBe(false);
    expect(serverSocketFor(clientA).rooms.has(`draw:${ch}`)).toBe(false);
  });

  it('bir katılımcı ayrılınca oturum sürer, kalan katılımcı participant-left alır', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);

    const leftP = waitFor(clientA, 'draw:participant-left');
    clientB.emit('draw:leave', { channelId: ch });
    const left = await leftP as { userId: string };
    expect(left.userId).toBe('userB');

    expect(drawSessions.get(ch)?.participants.size).toBe(1);
    expect([...drawSessions.get(ch)!.participants.values()].map(p => p.userId)).toEqual(['userA']);
  });

  it('ayrılan soket kendi draw:participant-left yankısını almaz', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);

    // The remaining participant must be told; the leaver must not be told about
    // its own departure (it is no longer in the session).
    const guestEchoes: string[] = [];
    clientB.on('draw:participant-left', (payload: { userId?: string }) => guestEchoes.push(String(payload?.userId)));
    const guestLeftP = waitFor(clientA, 'draw:participant-left');
    clientB.emit('draw:leave', { channelId: ch });
    expect((await guestLeftP as { userId: string }).userId).toBe('userB');

    await new Promise(resolve => setTimeout(resolve, 150));
    expect(guestEchoes).toEqual([]);
  });

  it('host ayrılınca kalan katılımcı host-changed alır; ayrılan host kendi yankısını almaz', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);

    const hostEchoes: Array<{ newHostUserId?: string }> = [];
    const hostLeftEchoes: string[] = [];
    clientA.on('draw:host-changed', (payload: { newHostUserId?: string }) => hostEchoes.push(payload));
    clientA.on('draw:participant-left', (payload: { userId?: string }) => hostLeftEchoes.push(String(payload?.userId)));

    const hostChangedP = waitFor(clientB, 'draw:host-changed');
    clientA.emit('draw:leave', { channelId: ch });
    const changed = await hostChangedP as { newHostUserId?: string };
    expect(changed.newHostUserId).toBe('userB');

    await new Promise(resolve => setTimeout(resolve, 150));
    expect(hostEchoes).toEqual([]);
    expect(hostLeftEchoes).toEqual([]);
  });

  it('draw:leave yalnız gönderen soketi çıkarır (aynı kullanıcının diğer sekmesi korunur)', async () => {
    const ch = uniqueChannel();
    const secondTab = ioc(`http://localhost:${port}`, { auth: { userId: 'userA' }, forceNew: true });
    await new Promise<void>(resolve => secondTab.once('connect', () => resolve()));
    try {
      await grantChannelMembership(clientA, ch);
      await grantChannelMembership(secondTab, ch);
      const sess = `sess-${ch}`;

      const stateP = waitFor(clientA, 'draw:state');
      clientA.emit('draw:join', { channelId: ch, sessionId: sess });
      await stateP;
      const secondStateP = waitFor(secondTab, 'draw:state');
      secondTab.emit('draw:join', { channelId: ch, sessionId: sess });
      await secondStateP;

      expect(drawSessions.get(ch)?.participants.size).toBe(2);

      const leftP = waitFor(secondTab, 'draw:participant-left');
      clientA.emit('draw:leave', { channelId: ch });
      await leftP;

      expect(drawSessions.get(ch)?.participants.size).toBe(1);
      expect(serverSocketFor(secondTab).rooms.has(`draw:${ch}`)).toBe(true);
      expect(serverSocketFor(clientA).rooms.has(`draw:${ch}`)).toBe(false);
    } finally {
      secondTab.disconnect();
    }
  });

  it('bozuk draw:leave yükü yok sayılır; oturum değişmez', async () => {
    const ch = uniqueChannel();
    await grantChannelMembership(clientA, ch);
    const stateP = waitFor(clientA, 'draw:state');
    clientA.emit('draw:join', { channelId: ch, sessionId: `sess-${ch}` });
    await stateP;

    const noEnded = new Promise<'ZAMAN_ASIMI'>(resolve => setTimeout(() => resolve('ZAMAN_ASIMI'), 300));
    clientA.emit('draw:leave', null);
    clientA.emit('draw:leave', { channelId: 42 });
    clientA.emit('draw:leave', { channelId: 'x'.repeat(129) });
    const raced = await Promise.race([
      waitFor(clientA, 'draw:ended').then(() => 'ENDED_GELDI' as const),
      noEnded,
    ]);
    expect(raced).toBe('ZAMAN_ASIMI');
    expect(drawSessions.get(ch)?.participants.size).toBe(1);
  });
});

// ══════════════════════════════════════════════════════════════
// activity yaşam döngüsü → draw temizliği
// ══════════════════════════════════════════════════════════════

describe('activity yaşam döngüsü → draw temizliği', () => {
  beforeEach(async () => {
    await ensureConnected(clientA);
    await ensureConnected(clientB);
  });

  it('SIRADAN katılımcı activity:leave edince yalnız o soket draw oturumundan çıkar', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);
    expect(drawSessions.get(ch)?.participants.size).toBe(2);

    const leftP = waitFor(clientA, 'draw:participant-left');
    clientB.emit('activity:leave', { channelId: ch });
    const left = await leftP as { userId: string };
    expect(left.userId).toBe('userB');

    const remaining = drawSessions.get(ch);
    expect(remaining?.participants.size).toBe(1);
    expect([...remaining!.participants.values()].map(p => p.userId)).toEqual(['userA']);
    expect(serverSocketFor(clientB).rooms.has(`draw:${ch}`)).toBe(false);
    expect(activityStore._localSessions_TEST_ONLY.has(ch)).toBe(true);
  });

  it('HOST activity:leave edince kanalın draw oturumu tamamen biter ve soketler odadan çıkar', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);

    const endedP = waitFor(clientB, 'draw:ended');
    clientA.emit('activity:leave', { channelId: ch });
    const ended = await endedP as { channelId: string };

    expect(ended.channelId).toBe(ch);
    expect(drawSessions.has(ch)).toBe(false);
    expect(serverSocketFor(clientA).rooms.has(`draw:${ch}`)).toBe(false);
    expect(serverSocketFor(clientB).rooms.has(`draw:${ch}`)).toBe(false);
  });

  it('bağlantı kopması draw katılımını temizler; son sokette oturum silinir', async () => {
    const ch = uniqueChannel();
    await joinBoth(clientA, clientB, ch);

    const leftP = waitFor(clientA, 'draw:participant-left');
    clientB.disconnect();
    await leftP;
    expect(drawSessions.get(ch)?.participants.size).toBe(1);

    // `draw:ended` ayrılan sokete ulaşamaz; otoriter depodan gözlenir.
    clientA.disconnect();
    await waitUntil(() => !drawSessions.has(ch));

    await ensureConnected(clientA);
    await ensureConnected(clientB);
  });

  it('activity:start bayat draw oturumunu temizler', async () => {
    const ch = uniqueChannel();
    drawSessions.set(ch, seededSession(ch, 'old-session'));
    expect(drawSessions.has(ch)).toBe(true);

    await startActivity(clientA, ch);
    expect(drawSessions.has(ch)).toBe(false);
  });

  it('activity:start sırasında Redis temizliği düşse bile aktivite başlar (fail-safe)', async () => {
    const ch = uniqueChannel();
    drawSessions.set(ch, seededSession(ch, 'old-session'));
    const spy = jest.spyOn(drawSessions, 'delete').mockImplementationOnce(() => {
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

type DrawCtx = NonNullable<Parameters<typeof detachDrawSocket>[2]>;

function twoParticipantSession(ch: string): DrawSession {
  const session = seededSession(ch, `sess-${ch}`);
  session.participants = new Map([
    ['host-sock', { userId: 'hostUser', displayName: 'Host', color: '#111' }],
    ['guest-sock', { userId: 'guestUser', displayName: 'Guest', color: '#222' }],
  ]);
  session.hostSocketId = 'host-sock';
  return session;
}

function recordingIo(sink: string[]): DrawCtx['io'] {
  return {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        sink.push(`${room}|${event}|${JSON.stringify(payload)}`);
        return true;
      },
    }),
    in: () => ({ socketsLeave: (room: string) => { sink.push(`${room}|leave`); } }),
  } as unknown as DrawCtx['io'];
}

describe('dışa açık draw temizlik yardımcıları', () => {
  it('geçersiz girdiler sessizce yok sayılır (sözleşme ihlali fırlatmaz)', async () => {
    await expect(detachDrawSocket('', 'sock')).resolves.toBe(false);
    await expect(detachDrawSocket('ch-x', '')).resolves.toBe(false);
    await expect(detachDrawSocket('ch-x', 42 as unknown as string)).resolves.toBe(false);
    await expect(endDrawSession('')).resolves.toBeUndefined();
  });

  it('soket bağlamı olmadan katılımcıyı çıkarır ve host devrini io üzerinden yayınlar', async () => {
    const ch = uniqueChannel();
    drawSessions.set(ch, twoParticipantSession(ch));
    const sink: string[] = [];

    const removed = await detachDrawSocket(ch, 'host-sock', { io: recordingIo(sink) });

    expect(removed).toBe(true);
    expect([...drawSessions.get(ch)!.participants.keys()]).toEqual(['guest-sock']);
    expect(drawSessions.get(ch)!.hostSocketId).toBe('guest-sock');
    expect(sink.some(entry => entry.includes('draw:host-changed'))).toBe(true);
    expect(sink.some(entry => entry.includes('draw:participant-left'))).toBe(true);
  });

  it('oturum tamamen biter; oda tahliyesi adaptör hatasında bile yutulur', async () => {
    const ch = uniqueChannel();
    drawSessions.set(ch, twoParticipantSession(ch));
    const sink: string[] = [];

    await endDrawSession(ch, { io: recordingIo(sink) });

    expect(drawSessions.has(ch)).toBe(false);
    expect(sink.some(entry => entry.includes('draw:ended'))).toBe(true);
    expect(sink.some(entry => entry.includes('|leave'))).toBe(true);

    const brokenIo = {
      to: () => ({ emit: () => true }),
      in: () => { throw new Error('adapter down'); },
    } as unknown as DrawCtx['io'];
    await expect(endDrawSession(uniqueChannel(), { io: brokenIo })).resolves.toBeUndefined();
  });
});
