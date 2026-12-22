// server/tests/graceful-shutdown-ordering.test.ts
//
// MEDIA-11 / netchange:crash — ölçülen kusur (2026-11-16, gerçek medya laboratuvarı,
// node-A.log): SIGTERM 13:18:50.546 → "Graceful shutdown zaman aşımı — zorla çıkılıyor"
// 13:19:01.375 (KOD 1). İstemcilerin ağ arayüzü kaybolduktan sonra (Wi-Fi→hücresel devir)
// sunucuda eşi YOK OLMUŞ WebSocket bağlantıları kalır. `io.close()` her birine kapanış
// çerçevesi yollar; `ws` el sıkışmayı 30 sn bekler ve HTTP sunucusu bu bağlantılar bitmeden
// kapanmaz. Kapanış her seferinde 10 sn'lik zorlamaya düşer.
//
// İkinci kusur aynı kayıtlarda: Redis kendi SIGTERM dinleyicisiyle kapanışla EŞ ZAMANLI
// koparılıyordu. Soket ayrılma temizliği (ses odası, presence, WS kira bırakma) Redis'e
// muhtaç olduğu halde "Redis authoritative cache unavailable" ile başarısız oluyor ve
// paylaşılan durumda bayat kayıt bırakıyordu.
//
// Bu süit GERÇEK HTTP + Socket.IO sunucusu ve GERÇEK istemcilerle iki sözleşmeyi kilitler:
//   1. Eşi kaybolmuş bağlantı varken kapanış KOD 0 ile ve harness sınırı (5 sn) içinde biter.
//   2. Bağımlılıklar (Redis) yalnızca ayrılma temizlikleri BİTTİKTEN sonra kapatılır.

import { createServer, type Server as HttpServer } from 'http';
import net, { type AddressInfo, type Socket as NetSocket } from 'net';
import { Server as IOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';
import { createGracefulShutdown, trackServerConnections } from '../lib/gracefulShutdown';
import { drainShutdownWork, pendingShutdownWork, trackShutdownWork } from '../lib/shutdownDrain';
import { isolateSocketHandler } from '../socket/handlerIsolation';

const log = { info: jest.fn(), warn: jest.fn() };
const FORCED = 'Graceful shutdown zaman aşımı — zorla çıkılıyor';

async function liveServer(): Promise<{ http: HttpServer; io: IOServer; port: number }> {
  const http = createServer((_req, res) => { res.end('ok'); });
  const io = new IOServer(http);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  return { http, io, port: (http.address() as AddressInfo).port };
}

/** TCP relay whose path can be black-holed: the peer "vanishes" without FIN/RST. */
async function relay(targetPort: number): Promise<{ url: string; blackhole: () => void; destroy: () => void }> {
  const pairs: Array<[NetSocket, NetSocket]> = [];
  const srv = net.createServer((down) => {
    const up = net.connect(targetPort, '127.0.0.1');
    down.pipe(up); up.pipe(down);
    pairs.push([down, up]);
    down.on('error', () => undefined); up.on('error', () => undefined);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    blackhole: () => {
      for (const [down, up] of pairs) {
        down.unpipe(up); up.unpipe(down);
        down.pause(); up.pause();          // nothing is relayed, nothing is closed
      }
    },
    destroy: () => { for (const [d, u] of pairs) { d.destroy(); u.destroy(); } srv.close(); },
  };
}

async function connected(url: string): Promise<ClientSocket> {
  const client = ioc(url, { transports: ['websocket'], reconnection: false });
  await new Promise<void>((resolve, reject) => { client.once('connect', () => resolve()); client.once('connect_error', reject); });
  return client;
}

beforeEach(() => { log.info.mockClear(); log.warn.mockClear(); });

describe('graceful shutdown — vanished peers (MEDIA-11 netchange:crash)', () => {
  it('CONTROL: http.Server.closeAllConnections alone does NOT release an upgraded, vanished peer', async () => {
    const { http, io, port } = await liveServer();
    const path = await relay(port);
    const client = await connected(path.url);
    path.blackhole();
    let closed = false;
    io.close(() => { closed = true; });
    await new Promise((r) => setTimeout(r, 300));
    http.closeAllConnections();                // what the runtime would naively use
    await new Promise((r) => setTimeout(r, 1_500));
    expect(closed).toBe(false);                // the WebSocket is not an HTTP-tracked connection
    client.close(); path.destroy();
    http.closeAllConnections();
  }, 10_000);

  it('exits 0 within the 5 s harness bound although a peer vanished without closing', async () => {
    const { http, io, port } = await liveServer();
    const connections = trackServerConnections(http);
    const path = await relay(port);
    const client = await connected(path.url);
    path.blackhole();                          // the client's network is gone

    const result = await new Promise<{ code: number; ms: number }>((resolve) => {
      const t0 = Date.now();
      createGracefulShutdown({
        io, stopJobs: () => undefined, log, timeoutMs: 10_000,
        forceCloseConnections: connections.destroyAll,
        exit: (code) => resolve({ code, ms: Date.now() - t0 }),
      })('SIGTERM');
    });

    expect(result.code).toBe(0);
    expect(result.ms).toBeLessThan(5_000);
    expect(log.warn).not.toHaveBeenCalledWith(FORCED);
    client.close(); path.destroy();
  }, 15_000);

  it('still keeps the 10 s forced exit (code 1) when even force-closing cannot finish', async () => {
    jest.useFakeTimers();
    try {
      const exit = jest.fn();
      createGracefulShutdown({
        io: { close: () => undefined }, stopJobs: () => undefined, log, exit,
        forceCloseConnections: () => undefined,
      })('SIGTERM');
      jest.advanceTimersByTime(9_999);
      expect(exit).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('graceful shutdown — dependency ordering', () => {
  it('closes dependencies only AFTER in-flight disconnect cleanup has finished', async () => {
    const { io, port } = await liveServer();
    let dependencyOpen = true;
    const cleanupSawDependency: boolean[] = [];
    io.on('connection', (socket) => {
      socket.on('disconnect', isolateSocketHandler(socket, 'disconnect', async () => {
        await new Promise((r) => setTimeout(r, 150));     // e.g. Redis voice/presence release
        cleanupSawDependency.push(dependencyOpen);
      }));
    });
    const client = await connected(`http://127.0.0.1:${port}`);
    const order: string[] = [];

    const code = await new Promise<number>((resolve) => {
      createGracefulShutdown({
        io, stopJobs: () => undefined, log, timeoutMs: 5_000,
        drain: async () => { await drainShutdownWork(); order.push('drained'); },
        closeDependencies: async () => { order.push('dependencies'); dependencyOpen = false; },
        exit: resolve,
      })('SIGTERM');
    });

    expect(code).toBe(0);
    expect(cleanupSawDependency).toEqual([true]);
    expect(order).toEqual(['drained', 'dependencies']);
    expect(pendingShutdownWork()).toBe(0);
    client.close();
  });

  it('a failing dependency close is logged and the process still exits 0 once', async () => {
    const { io } = await liveServer();
    const exit = jest.fn();
    await new Promise<void>((resolve) => {
      createGracefulShutdown({
        io, stopJobs: () => undefined, log, timeoutMs: 5_000,
        closeDependencies: async () => { throw new Error('quit failed'); },
        exit: (c) => { exit(c); resolve(); },
      })('SIGTERM');
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(log.warn).toHaveBeenCalledWith({ err: 'quit failed' }, expect.any(String));
  });

  it('isolated disconnect listeners are tracked until settled; other events are not', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const socket = { emit: jest.fn() };
    const before = pendingShutdownWork();
    void isolateSocketHandler(socket, 'message:send', async () => { await gate; })();
    expect(pendingShutdownWork()).toBe(before);
    void isolateSocketHandler(socket, 'disconnect', async () => { await gate; })();
    expect(pendingShutdownWork()).toBe(before + 1);
    const drained = drainShutdownWork();
    release();
    await drained;
    expect(pendingShutdownWork()).toBe(0);
  });

  it('trackShutdownWork never turns a rejection into an unhandled one and returns the original promise result', async () => {
    await expect(trackShutdownWork(Promise.resolve(7))).resolves.toBe(7);
    const failing = trackShutdownWork(Promise.reject(new Error('x')));
    await expect(failing).rejects.toThrow('x');
    await drainShutdownWork();
    expect(pendingShutdownWork()).toBe(0);
  });
});

describe('Redis signal hook ownership', () => {
  it('the runtime can take over SIGTERM/SIGINT ordering from the Redis adapter', async () => {
    const redis = await import('../lib/redisAdapter');
    const hasHook = (): boolean => process.listeners('SIGTERM').includes(redis.disconnect as never)
      && process.listeners('SIGINT').includes(redis.disconnect as never);
    expect(hasHook()).toBe(true);              // default for scripts/tools: self-managed
    redis.releaseRedisSignalHooks();
    expect(process.listeners('SIGTERM')).not.toContain(redis.disconnect);
    expect(process.listeners('SIGINT')).not.toContain(redis.disconnect);
    redis.releaseRedisSignalHooks();           // idempotent
    expect(process.listeners('SIGTERM')).not.toContain(redis.disconnect);
  });
});
