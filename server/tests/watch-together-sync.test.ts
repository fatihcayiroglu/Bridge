// server/tests/watch-together-sync.test.ts
// ════════════════════════════════════════════════════════════════════════════
// WATCH TOGETHER SUNUCU SENKRONU (Round 9, Birim 2) — GERÇEK socket.io
// düzeneğiyle (chess-socket.test.ts deseni) wt:* sözleşme testleri.
// ════════════════════════════════════════════════════════════════════════════
//
// Kapsam:
//   · wt:join  — kanal yetkisi (voice odası + canViewChannel), oturum
//                snapshot'ı (wt:state), katılımcı duyurusu
//   · wt:load / wt:play / wt:pause / wt:seek — YALNIZ host; otoriter durum
//                (positionMs + updatedAt + revision) yayınlanır
//   · wt:sync-request — her katılımcı; otoriter anlık görüntü (sapma düzeltmesi)
//   · ayrılma — host devri (wt:host-changed), son katılımcıda oturum sonu
//
// Güvenlik sözleşmeleri (draw-together tenancy dersinin tekrarı):
//   · ses odası üyeliği + canViewChannel KATILMADA; sonrası oda üyeliği
//   · oda üyesi olmayan soketin wt:load'u YOK SAYILIR (inWatchRoom)
//   · konak olmayan play/pause/seek/load reddedilir
//   · yanlış sessionId başka canlı oturuma katılamaz
//
// Bu birim YALNIZ sunucu arka ucudur: istemci montajı sahibin kasıtlı
// kararıyla kapalıdır (watch-together sayfası YouTube gömer; CSP frame-src
// 'self' istisnası yok — Round 8 kaydı). Handler istemci bağlanana kadar
// hareketsizdir (doğal özellik anahtarı).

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
const uniqueChannel = () => `ch-wt-${Date.now()}-${++_n}`;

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

describe('wt:join', () => {
  it('ses odası üyeliği OLMAYAN soket wt:state ALMAZ (kiracı sınırı)', async () => {
    const ch = uniqueChannel();
    const stateP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: 'sess-x' });
    // Kısa bekleme: state gelmemeli. Beklenen yerde mesaj gelmezse
    // waitFor asılı kalır — bunu kısa bir yarışla reddediyoruz.
    const winner = await Promise.race([
      stateP.then(() => 'STATE_GELDI' as const),
      new Promise<'ZAMAN_ASIMI'>(r => setTimeout(() => r('ZAMAN_ASIMI' as const), 400)),
    ]);
    expect(winner).toBe('ZAMAN_ASIMI');
  });

  it('yetkili katılma → wt:state (boş durum) + diğerine wt:participant-joined', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;

    await grantVoiceMembership(clientA, ch);
    const stateP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    const state = await stateP as { videoId: null; playing: boolean; revision: number; sessionId: string; hostUserId: string };
    expect(state).toMatchObject({ videoId: null, playing: false, sessionId: sess, hostUserId: 'userA' });

    // İkinci katılımcı: A'ya katılım duyurusu gider.
    const joinedP = waitFor(clientA, 'wt:participant-joined');
    await grantVoiceMembership(clientB, ch);
    clientB.emit('wt:join', { channelId: ch, sessionId: sess });
    const joined = await joinedP as { userId: string; displayName: string };
    expect(joined).toMatchObject({ userId: 'userB', displayName: 'Ad-userB' });
  });

  it('yanlış sessionId başka canlı oturuma katılamaz (wt:state gelmez)', async () => {
    const ch = uniqueChannel();
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: 'sess-gercek' });
    await waitFor(clientA, 'wt:state');

    await grantVoiceMembership(clientB, ch);
    const errorP = waitFor(clientB, 'error:message');
    const stateOrError = Promise.race([
      waitFor(clientB, 'wt:state').then(() => 'STATE_GELDI' as const),
      errorP.then(() => 'REDDEDILDI' as const),
      new Promise<'ZAMAN_ASIMI'>(r => setTimeout(() => r('ZAMAN_ASIMI' as const), 400)),
    ]);
    clientB.emit('wt:join', { channelId: ch, sessionId: 'sess-yanlis' });
    expect(await stateOrError).toBe('REDDEDILDI');

    // B gerçekten katılmadı: oturum hâlâ yalnız A.
    const stateP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:sync-request', { channelId: ch });
    const state = await stateP as { participants: Array<{ userId: string }> };
    expect(state.participants.map(p => p.userId)).toEqual(['userA']);
  });
});

// ══════════════════════════════════════════════════════════════
// wt:load / wt:play / wt:pause / wt:seek — host yetkisi + otoriter durum
// ══════════════════════════════════════════════════════════════

describe('host kontrolleri', () => {
  async function joinBoth(ch: string): Promise<void> {
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: `sess-${ch}` });
    await waitFor(clientA, 'wt:state');
    await grantVoiceMembership(clientB, ch);
    clientB.emit('wt:join', { channelId: ch, sessionId: `sess-${ch}` });
    await waitFor(clientB, 'wt:state');
  }

  it('wt:load KONAK OLMAYAN tarafından reddedilir (wt:error, yayın yok)', async () => {
    const ch = uniqueChannel();
    await joinBoth(ch);
    const errP = waitFor(clientB, 'wt:error');
    clientB.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    const err = await errP as { message: string };
    expect(err.message).toContain('host');
  });

  it('wt:load host → wt:load yayını (revision 1, playing false)', async () => {
    const ch = uniqueChannel();
    await joinBoth(ch);
    const loadP = waitFor(clientB, 'wt:load');
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    const load = await loadP as { videoId: string; revision: number };
    expect(load).toMatchObject({ videoId: 'dQw4w9WgXcQ', revision: 1 });
  });

  it('geçersiz videoId biçimi reddedilir (11 karakter kuralı)', async () => {
    const ch = uniqueChannel();
    await joinBoth(ch);
    const errP = waitFor(clientA, 'wt:error');
    clientA.emit('wt:load', { channelId: ch, videoId: 'kisa-1' });
    const err = await errP as { message: string };
    expect(err.message).toContain('video');
  });

  it('wt:play host → wt:play yayını positionMs + updatedAt + revision taşır', async () => {
    const ch = uniqueChannel();
    await joinBoth(ch);
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    await waitFor(clientB, 'wt:load');
    const playP = waitFor(clientB, 'wt:play');
    clientA.emit('wt:play', { channelId: ch, positionMs: 12_500 });
    const play = await playP as { positionMs: number; updatedAt: number; revision: number };
    expect(play.positionMs).toBe(12_500);
    expect(play.revision).toBe(2);
    expect(typeof play.updatedAt).toBe('number');
  });

  it('wt:play KONAK OLMAYAN tarafından reddedilir', async () => {
    const ch = uniqueChannel();
    await joinBoth(ch);
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    await waitFor(clientB, 'wt:load');
    const errP = waitFor(clientB, 'wt:error');
    clientB.emit('wt:play', { channelId: ch, positionMs: 0 });
    const err = await errP as { message: string };
    expect(err.message).toContain('host');
  });

  it('wt:seek sınır dışı positionMs reddedilir; geçerli değer yayınlanır', async () => {
    const ch = uniqueChannel();
    await joinBoth(ch);
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    await waitFor(clientB, 'wt:load');

    const errP = waitFor(clientA, 'wt:error');
    clientA.emit('wt:seek', { channelId: ch, positionMs: -1 });
    const err = await errP as { message: string };
    expect(err.message).toContain('position');

    const seekP = waitFor(clientB, 'wt:seek');
    clientA.emit('wt:seek', { channelId: ch, positionMs: 90_000 });
    const seek = await seekP as { positionMs: number; revision: number };
    expect(seek).toMatchObject({ positionMs: 90_000, revision: 2 });
  });

  it('wt:sync-request her katılımcıya otoriter anlık görüntü verir (sapma düzeltmesi)', async () => {
    const ch = uniqueChannel();
    await joinBoth(ch);
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    await waitFor(clientB, 'wt:load');
    clientA.emit('wt:play', { channelId: ch, positionMs: 5_000 });
    await waitFor(clientB, 'wt:play');

    const syncP = waitFor(clientB, 'wt:state');
    clientB.emit('wt:sync-request', { channelId: ch });
    const state = await syncP as { videoId: string; playing: boolean; positionMs: number; updatedAt: number; revision: number };
    expect(state).toMatchObject({ videoId: 'dQw4w9WgXcQ', playing: true, positionMs: 5_000, revision: 2 });
  });
});

// ══════════════════════════════════════════════════════════════
// Ayrılma / bağlantı kopması
// ══════════════════════════════════════════════════════════════

describe('ayrılma ve host devri', () => {
  beforeEach(async () => {
    await ensureConnected(clientA);
    await ensureConnected(clientB);
  });

  it('host ayrılınca wt:host-changed devri ve wt:participant-left duyurusu', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientA, 'wt:state');
    await grantVoiceMembership(clientB, ch);
    clientB.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientB, 'wt:state');

    const hostChangedP = waitFor(clientB, 'wt:host-changed');
    const leftP = waitFor(clientB, 'wt:participant-left');
    clientA.disconnect();
    const hostChanged = await hostChangedP as { newHostUserId: string };
    expect(hostChanged.newHostUserId).toBe('userB');
    const left = await leftP as { userId: string };
    expect(left.userId).toBe('userA');
    // Sonraki testler bu istemciyi yeniden kullanır — yeniden bağlanmasını BEKLE.
    await ensureConnected(clientA);
  });

  it('son katılımcı ayrılınca oturum depoda bırakılmaz (yeni katılım taze başlar)', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientA, 'wt:state');
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    clientA.disconnect();

    // Soket yok edilene kadar bekle (socket.io gerçek zamanlı)
    await new Promise(r => setTimeout(r, 150));
    expect(watchSessions.has(ch)).toBe(false);
    await ensureConnected(clientA);
  });
});

// ══════════════════════════════════════════════════════════════
// Oda sınırı: üye olmayan soketin mutasyonu yok sayılır
// ══════════════════════════════════════════════════════════════

describe('oda sınırı', () => {
  it('wt odasına katılmamış soketin wt:load u YOK SAYILIR', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientA, 'wt:state');

    // B ses odasındadır ama wt odasına KATILMADI (wt:join yaymadı):
    // bekleme başlat, sonra B'nin mutasyonunu gönder — A'ya yayın DÖNMEMELİ.
    const noBroadcastP = Promise.race([
      waitFor(clientA, 'wt:load').then(() => 'YAYIN_GELDI' as const),
      new Promise<'ZAMAN_ASIMI'>(r => setTimeout(() => r('ZAMAN_ASIMI' as const), 400)),
    ]);
    clientB.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    const winner = await noBroadcastP;
    expect(winner).toBe('ZAMAN_ASIMI');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Yeniden bağlanma, geç gelen komutlar ve eşzamanlı kontrol yarışları
// ─────────────────────────────────────────────────────────────────────────────

describe('yeniden bağlanma ve yarış durumları', () => {
  beforeEach(async () => {
    await ensureConnected(clientA);
    await ensureConnected(clientB);
  });

  async function joinBothAndStartPlayback(ch: string): Promise<void> {
    const sess = `sess-${ch}`;
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientA, 'wt:state');

    await grantVoiceMembership(clientB, ch);
    clientB.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientB, 'wt:state');

    const loadP = waitFor(clientB, 'wt:load');
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    await loadP;

    const playP = waitFor(clientB, 'wt:play');
    clientA.emit('wt:play', { channelId: ch, positionMs: 5_000 });
    await playP;
  }

  it('oynatma sürerken katılan kullanıcı otoriter durumu alır', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientA, 'wt:state');

    const loadP = waitFor(clientA, 'wt:load');
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    await loadP;
    const playP = waitFor(clientA, 'wt:play');
    clientA.emit('wt:play', { channelId: ch, positionMs: 7_500 });
    await playP;

    await grantVoiceMembership(clientB, ch);
    const stateP = waitFor(clientB, 'wt:state');
    clientB.emit('wt:join', { channelId: ch, sessionId: sess });
    const state = await stateP as {
      videoId: string; playing: boolean; positionMs: number; revision: number; hostUserId: string;
      participants: Array<{ userId: string }>;
    };
    expect(state).toMatchObject({
      videoId: 'dQw4w9WgXcQ', playing: true, positionMs: 7_500, revision: 2, hostUserId: 'userA',
    });
    expect(state.participants.map(p => p.userId).sort()).toEqual(['userA', 'userB']);
  });

  it('kopan katılımcı yeniden katıldığında durumu geri alır, host değişmez', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    await joinBothAndStartPlayback(ch);

    // A, B'nin ayrıldığını görmeden yeniden katılım olmamalı: önce temizliği bekle.
    const leftP = waitFor(clientA, 'wt:participant-left');
    clientB.disconnect();
    const left = await leftP as { userId: string };
    expect(left.userId).toBe('userB');

    await ensureConnected(clientB);
    await grantVoiceMembership(clientB, ch);
    const stateP = waitFor(clientB, 'wt:state');
    clientB.emit('wt:join', { channelId: ch, sessionId: sess });
    const state = await stateP as {
      videoId: string; playing: boolean; positionMs: number; revision: number; hostUserId: string;
      participants: Array<{ userId: string }>;
    };
    expect(state).toMatchObject({
      videoId: 'dQw4w9WgXcQ', playing: true, positionMs: 5_000, revision: 2, hostUserId: 'userA',
    });
    // Hayalet katılımcı yok: eski soket temizlendi, yeni soket tek kayıt.
    expect(state.participants.map(p => p.userId).sort()).toEqual(['userA', 'userB']);

    // Host devri YOK: yeniden bağlanan kullanıcı hâlâ konak değildir.
    const errP = waitFor(clientB, 'wt:error');
    clientB.emit('wt:play', { channelId: ch, positionMs: 1_000 });
    const err = await errP as { message: string };
    expect(err.message).toContain('host');

    const syncP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:sync-request', { channelId: ch });
    const synced = await syncP as { participants: Array<{ userId: string }> };
    expect(synced.participants.map(p => p.userId).sort()).toEqual(['userA', 'userB']);
  });

  it('host devrinden sonra eski host un geç komutu reddedilir', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    await joinBothAndStartPlayback(ch);

    const hostChangedP = waitFor(clientB, 'wt:host-changed');
    const leftP = waitFor(clientB, 'wt:participant-left');
    clientA.disconnect();
    expect((await hostChangedP as { newHostUserId: string }).newHostUserId).toBe('userB');
    await leftP;

    await ensureConnected(clientA);
    await grantVoiceMembership(clientA, ch);
    const stateP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    await stateP;

    const errP = waitFor(clientA, 'wt:error');
    clientA.emit('wt:play', { channelId: ch, positionMs: 1_000 });
    expect((await errP as { message: string }).message).toContain('host');

    // Yeni host B'nin komutu geçerlidir (revision: load=1, play=2, B play=3).
    const playP = waitFor(clientA, 'wt:play');
    clientB.emit('wt:play', { channelId: ch, positionMs: 42_000 });
    const play = await playP as { positionMs: number; revision: number };
    expect(play).toMatchObject({ positionMs: 42_000, revision: 3 });

    // Yetki devri istemciye USER kimliğiyle bildirilir (socket id sızmaz).
    const syncP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:sync-request', { channelId: ch });
    const synced = await syncP as { hostUserId: string };
    expect(synced.hostUserId).toBe('userB');
  });

  it('hızlı ardışık host komutları kilit altında sıralanır (revision monoton)', async () => {
    const ch = uniqueChannel();
    await joinBothAndStartPlayback(ch);

    const playP = waitFor(clientB, 'wt:play');
    const pauseP = waitFor(clientB, 'wt:pause');
    clientA.emit('wt:play', { channelId: ch, positionMs: 10_000 });
    clientA.emit('wt:pause', { channelId: ch, positionMs: 20_000 });
    const [play, pause] = await Promise.all([playP, pauseP]) as Array<{ positionMs: number; revision: number }>;

    expect(play.revision).toBeGreaterThan(2);
    expect(pause.revision).toBe(play.revision + 1);
    expect(pause.positionMs).toBe(20_000);

    const syncP = waitFor(clientB, 'wt:state');
    clientB.emit('wt:sync-request', { channelId: ch });
    const state = await syncP as { playing: boolean; positionMs: number; revision: number };
    expect(state).toMatchObject({ playing: false, positionMs: 20_000, revision: pause.revision });
  });

  it('video yüklenmeden play/pause reddedilir (wt:error)', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientA, 'wt:state');

    const playErrP = waitFor(clientA, 'wt:error');
    clientA.emit('wt:play', { channelId: ch, positionMs: 0 });
    expect((await playErrP as { message: string }).message).toContain('video');

    const pauseErrP = waitFor(clientA, 'wt:error');
    clientA.emit('wt:pause', { channelId: ch, positionMs: 0 });
    expect((await pauseErrP as { message: string }).message).toContain('video');
  });

  it('geçersiz play/pause positionMs reddedilir (wt:error)', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    await grantVoiceMembership(clientA, ch);
    clientA.emit('wt:join', { channelId: ch, sessionId: sess });
    await waitFor(clientA, 'wt:state');
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    await waitFor(clientA, 'wt:load');

    const playErrP = waitFor(clientA, 'wt:error');
    clientA.emit('wt:play', { channelId: ch, positionMs: -1 });
    expect((await playErrP as { message: string }).message).toContain('position');

    const pauseErrP = waitFor(clientA, 'wt:error');
    clientA.emit('wt:pause', { channelId: ch, positionMs: 86_400_001 });
    expect((await pauseErrP as { message: string }).message).toContain('position');
  });
});

// ══════════════════════════════════════════════════════════════
// Girdi doğrulama ve yetki kenar durumları
// ══════════════════════════════════════════════════════════════

describe('girdi doğrulama ve yetki kenarları', () => {
  beforeEach(async () => {
    await ensureConnected(clientA);
    await ensureConnected(clientB);
  });

  it('geçersiz/eksik yükler yanıt üretmez (join ve tüm kontrol olayları)', async () => {
    const ch = uniqueChannel();
    await grantVoiceMembership(clientA, ch);
    const joinedP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: `sess-${ch}` });
    await joinedP;

    const noError = expectNoEvent(clientA, 'wt:error');
    const noState = expectNoEvent(clientA, 'wt:state');
    const oversized = 'x'.repeat(129);
    const payloads: unknown[] = [null, undefined, 'metin', 42, []];
    for (const payload of payloads) {
      clientA.emit('wt:join', payload);
      clientA.emit('wt:load', payload);
      clientA.emit('wt:play', payload);
      clientA.emit('wt:pause', payload);
      clientA.emit('wt:seek', payload);
      clientA.emit('wt:sync-request', payload);
    }
    clientA.emit('wt:join', { channelId: oversized, sessionId: 's' });
    clientA.emit('wt:join', { channelId: ch });
    clientA.emit('wt:load', { channelId: oversized, videoId: 'dQw4w9WgXcQ' });
    clientA.emit('wt:play', { channelId: oversized, positionMs: 0 });
    clientA.emit('wt:pause', { channelId: oversized, positionMs: 0 });
    clientA.emit('wt:seek', { channelId: oversized, positionMs: 0 });
    clientA.emit('wt:sync-request', { channelId: oversized });

    await Promise.all([noError, noState]);
    expect(watchSessions.get(ch)?.revision).toBe(0);
  });

  it('kanal yoksa / görüntüleme izni yoksa / yetki okuması düşerse katılım sessizce reddedilir', async () => {
    const channels = Channels as unknown as { findById: jest.Mock };
    const view = canViewChannel as unknown as jest.Mock;
    try {
      const missingChannel = uniqueChannel();
      channels.findById.mockResolvedValueOnce(null);
      await grantVoiceMembership(clientA, missingChannel);
      const noStateMissing = expectNoEvent(clientA, 'wt:state');
      clientA.emit('wt:join', { channelId: missingChannel, sessionId: `sess-${missingChannel}` });
      await noStateMissing;

      const noViewChannel = uniqueChannel();
      view.mockResolvedValueOnce(false);
      await grantVoiceMembership(clientA, noViewChannel);
      const noStateView = expectNoEvent(clientA, 'wt:state');
      clientA.emit('wt:join', { channelId: noViewChannel, sessionId: `sess-${noViewChannel}` });
      await noStateView;

      channels.findById.mockRejectedValueOnce(new Error('db down'));
      const dbDownChannel = uniqueChannel();
      await grantVoiceMembership(clientA, dbDownChannel);
      const noStateDb = expectNoEvent(clientA, 'wt:state');
      clientA.emit('wt:join', { channelId: dbDownChannel, sessionId: `sess-${dbDownChannel}` });
      await noStateDb;

      view.mockRejectedValueOnce(new Error('permission backend down'));
      const permDownChannel = uniqueChannel();
      await grantVoiceMembership(clientA, permDownChannel);
      const noStatePerm = expectNoEvent(clientA, 'wt:state');
      clientA.emit('wt:join', { channelId: permDownChannel, sessionId: `sess-${permDownChannel}` });
      await noStatePerm;

      expect(watchSessions.has(missingChannel)).toBe(false);
      expect(watchSessions.has(noViewChannel)).toBe(false);
      expect(watchSessions.has(dbDownChannel)).toBe(false);
      expect(watchSessions.has(permDownChannel)).toBe(false);
    } finally {
      channels.findById.mockResolvedValue({ _id: 'c', serverId: 's' });
      view.mockResolvedValue(true);
    }
  });

  it('depodan oturum silinmişse host komutu ve sync sessizce yok sayılır', async () => {
    const ch = uniqueChannel();
    await grantVoiceMembership(clientA, ch);
    const joinedP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: `sess-${ch}` });
    await joinedP;
    const loadP = waitFor(clientA, 'wt:load');
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    await loadP;
    watchSessions.delete(ch);

    const noLoad = expectNoEvent(clientA, 'wt:load');
    const noError = expectNoEvent(clientA, 'wt:error');
    const noState = expectNoEvent(clientA, 'wt:state');
    clientA.emit('wt:load', { channelId: ch, videoId: 'dQw4w9WgXcQ' });
    clientA.emit('wt:sync-request', { channelId: ch });
    await Promise.all([noLoad, noError, noState]);
  });

  it('wt odasına katılmamış soket ne hata ne sync state alır', async () => {
    const ch = uniqueChannel();
    await grantVoiceMembership(clientB, ch);
    const noError = expectNoEvent(clientB, 'wt:error');
    const noState = expectNoEvent(clientB, 'wt:state');
    clientB.emit('wt:load', { channelId: ch, videoId: 'kisa-1' });
    clientB.emit('wt:sync-request', { channelId: ch });
    await Promise.all([noError, noState]);
  });

  it('video yüklenmeden seek reddedilir', async () => {
    const ch = uniqueChannel();
    await grantVoiceMembership(clientA, ch);
    const joinedP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: `sess-${ch}` });
    await joinedP;

    const errP = waitFor(clientA, 'wt:error');
    clientA.emit('wt:seek', { channelId: ch, positionMs: 0 });
    expect((await errP as { message: string }).message).toContain('video');
  });

  it('hostUserId, host soketi katılımcı değilse null döner; katılımcı olmayan sync state almaz', async () => {
    const ch = uniqueChannel();
    await grantVoiceMembership(clientA, ch);
    const joinedP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:join', { channelId: ch, sessionId: `sess-${ch}` });
    await joinedP;

    const session = watchSessions.get(ch);
    if (!session) throw new Error('test oturumu oluşmadı');
    session.hostSocketId = 'missing-host';

    const stateP = waitFor(clientA, 'wt:state');
    clientA.emit('wt:sync-request', { channelId: ch });
    const state = await stateP as { hostUserId: string | null };
    expect(state.hostUserId).toBeNull();

    const serverSocket = serverSocketFor(clientA);
    session.participants.delete(serverSocket.id);
    const noState = expectNoEvent(clientA, 'wt:state');
    clientA.emit('wt:sync-request', { channelId: ch });
    await noState;
  });
});

describe('katılım sınırları', () => {
  beforeEach(async () => {
    await ensureConnected(clientA);
    await ensureConnected(clientB);
  });

  it('50 katılımcı sınırı dolu oturuma yeni soket katılamaz', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    const participants = new Map<string, { userId: string; displayName: string }>();
    for (let i = 0; i < 50; i++) {
      participants.set(`seed-${i}`, { userId: `u-${i}`, displayName: `U${i}` });
    }
    const full: WatchSession = {
      sessionId: sess, channelId: ch, videoId: null, playing: false,
      positionMs: 0, updatedAt: 1, revision: 0, participants,
      hostSocketId: 'seed-0', queue: [], handedOver: false, createdAt: 1,
    };
    watchSessions.set(ch, full);

    await grantVoiceMembership(clientB, ch);
    const errorP = waitFor(clientB, 'error:message');
    const stateOrError = Promise.race([
      waitFor(clientB, 'wt:state').then(() => 'STATE_GELDI' as const),
      errorP.then(() => 'REDDEDILDI' as const),
      new Promise<'ZAMAN_ASIMI'>(r => setTimeout(() => r('ZAMAN_ASIMI' as const), 400)),
    ]);
    clientB.emit('wt:join', { channelId: ch, sessionId: sess });
    expect(await stateOrError).toBe('REDDEDILDI');
    expect(watchSessions.get(ch)?.participants.size).toBe(50);
  });

  it('katılım sonrası yetki düşerse soket oturumdan geri çıkarılır', async () => {
    const ch = uniqueChannel();
    const sess = `sess-${ch}`;
    // İlk mayJoinWatch true, odaya girdikten sonraki yeniden doğrulama false.
    const view = canViewChannel as unknown as jest.Mock;
    view.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    try {
      await grantVoiceMembership(clientA, ch);
      const stateOrTimeout = Promise.race([
        waitFor(clientA, 'wt:state').then(() => 'STATE_GELDI' as const),
        new Promise<'ZAMAN_ASIMI'>(r => setTimeout(() => r('ZAMAN_ASIMI' as const), 400)),
      ]);
      clientA.emit('wt:join', { channelId: ch, sessionId: sess });
      expect(await stateOrTimeout).toBe('ZAMAN_ASIMI');
      expect(watchSessions.has(ch)).toBe(false);
    } finally {
      view.mockResolvedValue(true);
    }
  });
});
