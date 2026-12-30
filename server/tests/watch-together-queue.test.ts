// server/tests/watch-together-sync.test.ts
// server/tests/watch-together-queue.test.ts — what plays next and who controls it (D10-21-09, D10-21-12), with real
// socket.io: anyone watching adds to the queue, up to ten each and fifty in all; the host removes or moves any item,
// others only their own; the host loads the next one; the host hands control to another watcher, and the activity
// host does not take it back by rejoining. Someone not in the watch room is not heard.
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { Server as IOServer, type Socket as ServerSocket } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { registerWatchTogetherHandlers, type WatchSession } from '../socket/handlers/activities/watch-together';
import { watchSessions } from '../socket/handlers/activities/watch-store';
import { canViewChannel } from '../lib/permissions';
import { Channels } from '../db/repositories';

jest.mock('../lib/permissions', () => ({
  ...jest.requireActual('../lib/permissions'),
  canViewChannel: jest.fn().mockResolvedValue(true),
}));
jest.mock('../db/repositories', () => ({
  ...jest.requireActual('../db/repositories'),
  Channels: { findById: jest.fn().mockResolvedValue({ _id: 'c', serverId: 's' }) },
}));

// ── Helpers ───────────────────────────────────────────────────

function waitFor(socket: ClientSocket, event: string): Promise<unknown> {
  return new Promise((resolve) => socket.once(event, resolve));
}

/** disconnect() sonrası socket.io istemcisi OTOMATİK yeniden bağlanır;
 *  sonraki testler bağlantı (ve id) hazır olana dek beklemelidir. */
async function ensureConnected(client: ClientSocket): Promise<void> {
  if (client.connected) return;
  // socket.io-client.disconnect() closes the connection AND stops automatic
  // reconnection; re-open it explicitly so the remaining tests can run.
  client.connect();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), 2_000);
    client.once('connect', () => { clearTimeout(timer); resolve(); });
  });
}

/** Üretim yığında ses odası üyeliği voice:join ile kurulur; bu izole
 *  düzende katılımdan ÖNCE sunucu soketini voice odasına koyarız.
 *  Sunucu soketi handshake auth userId'den bulunur — istemci disconnect()
 *  sonrası yeniden bağlanırken `client.id` tanımsız olabilir; userId
 *  kimliği bağlantı ömrü boyunca değişmez. */
function serverSocketFor(emitter: ClientSocket): ServerSocket {
  // İstemci disconnect() sonrası yeniden bağlanırken `client.id` tanımsız
  // olabilir; handshake auth userId bağlantı ömrü boyunca değişmez.
  const wanted = emitter === clientA ? 'userA' : 'userB';
  for (const s of ioServer.sockets.sockets.values()) {
    if (s.handshake.auth?.userId === wanted) return s;
  }
  throw new Error(`Sunucu soketi bulunamadı: ${wanted}`);
}

async function grantVoiceMembership(emitter: ClientSocket, channelId: string): Promise<void> {
  serverSocketFor(emitter).join(`voice:${channelId}`);
}

/** Verilen olay kısa süre içinde GELMEMELİ; gelirse testi açıkça düşürür. */
function expectNoEvent(socket: ClientSocket, event: string, ms = 300): Promise<void> {
  return new Promise((resolve, reject) => {
    const onEvent = (payload: unknown) => {
      clearTimeout(timer);
      socket.off(event, onEvent);
      reject(new Error(`Beklenmeyen ${event}: ${JSON.stringify(payload)}`));
    };
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      resolve();
    }, ms);
    socket.on(event, onEvent);
  });
}

let _n = 0;
const uniqueChannel = () => `ch-wq-${Date.now()}-${++_n}`;

// ── Setup ─────────────────────────────────────────────────────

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
});

// ══════════════════════════════════════════════════════════════
// wt:join
// ══════════════════════════════════════════════════════════════

const V = (n: number) => `video${String(n).padStart(6, '0')}`; // 11 characters, as YouTube's ids

async function bothWatching(): Promise<{ ch: string; sess: string }> {
  const ch = uniqueChannel();
  const sess = `sess-${ch}`;
  await grantVoiceMembership(clientA, ch);
  const a = waitFor(clientA, 'wt:state');
  clientA.emit('wt:join', { channelId: ch, sessionId: sess });
  await a;
  await grantVoiceMembership(clientB, ch);
  const b = waitFor(clientB, 'wt:state');
  clientB.emit('wt:join', { channelId: ch, sessionId: sess });
  await b;
  return { ch, sess };
}
type Queue = { queue: Array<{ id: string; videoId: string; addedBy: string; addedByName: string }>; revision: number };

describe('the queue', () => {
  beforeEach(async () => { await ensureConnected(clientA); await ensureConnected(clientB); });

  it('anyone watching adds; everyone hears it; the state carries it', async () => {
    const { ch } = await bothWatching();
    const heard = waitFor(clientA, 'wt:queue');
    clientB.emit('wt:queue-add', { channelId: ch, videoId: V(1) });
    const q = await heard as Queue;
    expect(q.queue).toEqual([{ id: expect.any(String), videoId: V(1), addedBy: 'userB', addedByName: 'Ad-userB' }]);
    const state = waitFor(clientB, 'wt:state');
    clientB.emit('wt:sync-request', { channelId: ch });
    expect(((await state) as { queue: unknown[] }).queue).toHaveLength(1);
  });

  it('refuses an id that is not a video, and someone not watching is not heard', async () => {
    const { ch } = await bothWatching();
    const err = waitFor(clientA, 'wt:error');
    clientA.emit('wt:queue-add', { channelId: ch, videoId: 'https://example.com' });
    expect(await err).toEqual({ message: 'Geçersiz video kimliği.' });
    serverSocketFor(clientB).leave(`wt:${ch}`);
    const none = expectNoEvent(clientA, 'wt:queue');
    clientB.emit('wt:queue-add', { channelId: ch, videoId: V(2) });
    await none;
    for (const bad of [null, 'x', { channelId: 5 }]) clientA.emit('wt:queue-add', bad);
    clientA.emit('wt:queue-remove', { channelId: ch });
    clientA.emit('wt:queue-move', { channelId: ch, itemId: 'x', toIndex: -1 });
    clientA.emit('wt:next', null);
    clientA.emit('wt:handover', { channelId: ch });
    await expectNoEvent(clientA, 'wt:queue');
  });

  it('ten each, and fifty in all', async () => {
    const { ch } = await bothWatching();
    for (let i = 0; i < 10; i += 1) {
      const heard = waitFor(clientA, 'wt:queue');
      clientA.emit('wt:queue-add', { channelId: ch, videoId: V(i) });
      await heard;
    }
    const err = waitFor(clientA, 'wt:error');
    clientA.emit('wt:queue-add', { channelId: ch, videoId: V(99) });
    expect(await err).toEqual({ message: 'Sıraya en fazla 10 video ekleyebilirsin.' });
    const session = watchSessions.get(ch)!;
    for (let i = 0; i < 40; i += 1) session.queue.push({ id: `x${i}`, videoId: V(i), addedBy: `u${i}`, addedByName: 'n' });
    const full = waitFor(clientB, 'wt:error');
    clientB.emit('wt:queue-add', { channelId: ch, videoId: V(98) });
    expect(await full).toEqual({ message: 'Sıra dolu.' });
  });

  it('the host removes or moves any item; others remove only their own and move none', async () => {
    const { ch } = await bothWatching();
    const ids: string[] = [];
    for (const [who, n] of [[clientA, 1], [clientB, 2], [clientB, 3]] as const) {
      const heard = waitFor(clientA, 'wt:queue');
      who.emit('wt:queue-add', { channelId: ch, videoId: V(n) });
      ids.push((await heard as Queue).queue.at(-1)!.id);
    }
    let err = waitFor(clientB, 'wt:error');
    clientB.emit('wt:queue-remove', { channelId: ch, itemId: ids[0] });
    expect(await err).toEqual({ message: 'Yalnız kendi eklediğini çıkarabilirsin.' });
    err = waitFor(clientB, 'wt:error');
    clientB.emit('wt:queue-move', { channelId: ch, itemId: ids[2], toIndex: 0 });
    expect(await err).toEqual({ message: 'Bu eylem için host yetkisi gerekli.' });

    let heard = waitFor(clientA, 'wt:queue');
    clientB.emit('wt:queue-remove', { channelId: ch, itemId: ids[1] });
    expect((await heard as Queue).queue.map((q) => q.videoId)).toEqual([V(1), V(3)]);
    heard = waitFor(clientA, 'wt:queue');
    clientA.emit('wt:queue-move', { channelId: ch, itemId: ids[2], toIndex: 0 });
    expect((await heard as Queue).queue.map((q) => q.videoId)).toEqual([V(3), V(1)]);
    heard = waitFor(clientA, 'wt:queue');
    clientA.emit('wt:queue-move', { channelId: ch, itemId: ids[2], toIndex: 99 });
    expect((await heard as Queue).queue.map((q) => q.videoId)).toEqual([V(1), V(3)]);
    heard = waitFor(clientA, 'wt:queue');
    clientA.emit('wt:queue-remove', { channelId: ch, itemId: ids[2] });
    expect((await heard as Queue).queue.map((q) => q.videoId)).toEqual([V(1)]);
    for (const event of ['wt:queue-remove', 'wt:queue-move']) {
      err = waitFor(clientA, 'wt:error');
      clientA.emit(event, { channelId: ch, itemId: 'gone', toIndex: 0 });
      expect(await err).toEqual({ message: 'Bu video artık sırada değil.' });
    }
  });

  it('the host loads the next one, which leaves the queue; with none, it says so', async () => {
    const { ch } = await bothWatching();
    for (const n of [1, 2]) {
      const heard = waitFor(clientA, 'wt:queue');
      clientB.emit('wt:queue-add', { channelId: ch, videoId: V(n) });
      await heard;
    }
    let err = waitFor(clientB, 'wt:error');
    clientB.emit('wt:next', { channelId: ch });
    expect(await err).toEqual({ message: 'Bu eylem için host yetkisi gerekli.' });
    const loaded = waitFor(clientB, 'wt:load');
    clientA.emit('wt:next', { channelId: ch });
    expect(await loaded).toEqual(expect.objectContaining({ videoId: V(1), byUserId: 'userA', queue: [expect.objectContaining({ videoId: V(2) })] }));
    expect(watchSessions.get(ch)).toEqual(expect.objectContaining({ videoId: V(1), playing: false, positionMs: 0 }));
    clientA.emit('wt:next', { channelId: ch });
    await waitFor(clientB, 'wt:load');
    err = waitFor(clientA, 'wt:error');
    clientA.emit('wt:next', { channelId: ch });
    expect(await err).toEqual({ message: 'Sırada video yok.' });
  });
});

describe('requests that do not fit', () => {
  beforeEach(async () => { await ensureConnected(clientA); await ensureConnected(clientB); });

  it('a malformed request, one from outside the watch room or one after the session ended changes nothing and gets no answer', async () => {
    const { ch } = await bothWatching();
    const heard = waitFor(clientA, 'wt:queue');
    clientA.emit('wt:queue-add', { channelId: ch, videoId: V(1) });
    const itemId = ((await heard) as Queue).queue[0]!.id;
    const before = JSON.stringify(watchSessions.get(ch)!.queue);

    // Not an object at all.
    for (const event of ['wt:queue-remove', 'wt:queue-move', 'wt:next', 'wt:handover']) {
      clientA.emit(event, null);
      clientA.emit(event, 'x');
    }
    // A well-formed request from someone who left the watch room.
    serverSocketFor(clientB).leave(`wt:${ch}`);
    clientB.emit('wt:queue-move', { channelId: ch, itemId, toIndex: 0 });
    clientB.emit('wt:next', { channelId: ch });
    clientB.emit('wt:handover', { channelId: ch, toUserId: 'userA' });
    await Promise.all([expectNoEvent(clientA, 'wt:queue'), expectNoEvent(clientB, 'wt:error'), expectNoEvent(clientA, 'wt:host-changed')]);
    expect(JSON.stringify(watchSessions.get(ch)!.queue)).toBe(before);

    // The session ended while the host is still in the room: nothing is answered.
    watchSessions.delete(ch);
    clientA.emit('wt:queue-add', { channelId: ch, videoId: V(2) });
    clientA.emit('wt:handover', { channelId: ch, toUserId: 'userB' });
    await Promise.all([expectNoEvent(clientA, 'wt:queue'), expectNoEvent(clientA, 'wt:error'), expectNoEvent(clientB, 'wt:host-changed')]);
    expect(watchSessions.has(ch)).toBe(false);
  });
});

describe('handing control over', () => {
  beforeEach(async () => { await ensureConnected(clientA); await ensureConnected(clientB); });

  it('the host hands control to another watcher, who then controls playback; rejoining does not take it back', async () => {
    const { ch, sess } = await bothWatching();
    let err = waitFor(clientB, 'wt:error');
    clientB.emit('wt:handover', { channelId: ch, toUserId: 'userA' });
    expect(await err).toEqual({ message: 'Bu eylem için host yetkisi gerekli.' });
    for (const [to, words] of [['userA', 'Denetim zaten sende.'], ['nobody', 'Bu kişi izlemiyor.']] as const) {
      err = waitFor(clientA, 'wt:error');
      clientA.emit('wt:handover', { channelId: ch, toUserId: to });
      expect(await err).toEqual({ message: words });
    }
    const changed = waitFor(clientA, 'wt:host-changed');
    clientA.emit('wt:handover', { channelId: ch, toUserId: 'userB' });
    expect(await changed).toEqual({ newHostUserId: 'userB', byUserId: 'userA' });

    err = waitFor(clientA, 'wt:error');
    clientA.emit('wt:load', { channelId: ch, videoId: V(5) });
    expect(await err).toEqual({ message: 'Bu eylem için host yetkisi gerekli.' });
    const loaded = waitFor(clientA, 'wt:load');
    clientB.emit('wt:load', { channelId: ch, videoId: V(5) });
    expect(await loaded).toEqual(expect.objectContaining({ videoId: V(5), byUserId: 'userB' }));

    // userA is the host of the activity: rejoining does not take control back once it was handed over.
    const { activityStore } = require('../socket/handlers/activity-store');
    jest.spyOn(activityStore, 'get').mockResolvedValueOnce({ sessionId: sess, hostUserId: 'userA' });
    const state = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    expect(((await state) as { hostUserId: string }).hostUserId).toBe('userB');
  });
});

describe('the play history (D10-21-08)', () => {
  beforeEach(async () => { await ensureConnected(clientA); await ensureConnected(clientB); });

  it('a video that starts is offered to the history of everyone watching, once each; a refused load is not', async () => {
    const { MediaLibrary } = jest.requireActual('../db/repositories/MediaLibraryRepository') as typeof import('../db/repositories/MediaLibraryRepository');
    const record = jest.spyOn(MediaLibrary, 'record').mockResolvedValue(2);
    try {
      const { ch } = await bothWatching();
      const loaded = waitFor(clientB, 'wt:load');
      clientA.emit('wt:load', { channelId: ch, videoId: V(5) });
      await loaded;
      await new Promise((r) => setTimeout(r, 20));
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0]!.slice(1)).toEqual(['watch', V(5), null]);
      expect([...record.mock.calls[0]![0]].sort()).toEqual(['userA', 'userB']);
      const err = waitFor(clientB, 'wt:error');
      clientB.emit('wt:load', { channelId: ch, videoId: V(6) });
      await err;
      record.mockRejectedValueOnce(new Error('down'));
      const next = waitFor(clientB, 'wt:load');
      clientA.emit('wt:load', { channelId: ch, videoId: V(7) });
      await next;
      await new Promise((r) => setTimeout(r, 20));
      expect(record).toHaveBeenCalledTimes(2);
    } finally { record.mockRestore(); }
  });
});
