// server/tests/pg-integration/sfu-graceful-shutdown-ownership.pgtest.ts
//
// ════════════════════════════════════════════════════════════════════════════
// GERÇEK REDIS — DÜZENLİ KAPANIŞTA SFU SAHİPLİK DEVRİ (MEDIA-11 FO-04)
// ════════════════════════════════════════════════════════════════════════════
// Ölçülen (gerçek medya laboratuvarı, mediasoup 3.31.0, aynı worker/harness/tanılama):
//   eski derleme      : SIGTERM'de oda bırakma süreç çıkışıyla yarışı kaybetti → bayat sahip kaydı →
//                       istemciler ölü düğüme yönlendirildi; B ancak düğüm kirası dolunca (+24,9…+26,1 sn)
//                       devraldı; gerçek medya boşluğu 28,9…30,0 sn (4 koşu).
//   düzeltilmiş derleme: bırakma tamamlandı → B odayı +0,33 sn'de kurdu; gerçek boşluk 4,2…5,2 sn (3 koşu).
// Bu süit zinciri GERÇEK Lua betikleri ve GERÇEK Redis ile kilitler:
//   düzenli kapanış → mediasoup `workerclose` → releaseRoom Redis'e ulaşır → çıkış → B anında sahiplenir.
// Ayrıca: eski BOOT_NONCE/kira kayıtları yeni sahipliği bozamaz; tekrarlanan kapanış/bırakma güvenlidir.
// Yalnızca `REDIS_TEST_URL` gerektirir (PostgreSQL kullanmaz). CI PG işi REDIS_TEST_URL verir ve
// atlanan testi reddeder (scripts/require-no-skipped-tests.js).

const REDIS_URL = process.env.REDIS_TEST_URL;
const RUN = REDIS_URL ? describe : describe.skip;

type Registry = typeof import('../../lib/sfuRegistry');
type Rooms = typeof import('../../socket/handlers/mediasoup/rooms');
type Drain = typeof import('../../lib/shutdownDrain');
type Shutdown = typeof import('../../lib/gracefulShutdown');

RUN('gerçek Redis — düzenli kapanışta SFU oda sahipliği devri (FO-04)', () => {
  const KEY_PREFIX = 'bridge:sfu:room:';
  const NODE_PREFIX = 'bridge:sfu:node:';
  const EPOCH_KEY = 'bridge:sfu:registry-epoch';
  const NODES = ['fo04-A', 'fo04-B'];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let raw: any;
  let savedEpoch: string | null = null;
  const channels: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  const channel = (name: string): string => {
    const id = `fo04-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    channels.push(id);
    return id;
  };

  /** A fresh registry instance = a fresh process (own INSTANCE_ID + BOOT_NONCE + Redis client). */
  function loadRegistry(instanceId: string): Registry {
    let mod!: Registry;
    jest.isolateModules(() => {
      process.env.INSTANCE_ID = instanceId;
      process.env.REDIS_URL = REDIS_URL;
      process.env.SFU_NODE_LEASE_MS = '3000';
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require('../../lib/sfuRegistry');
    });
    closers.push(async () => { try { await mod._closeForTest(); } catch { /* closed */ } });
    return mod;
  }

  /**
   * One "node process": the REAL rooms.ts + REAL sfuRegistry (real Lua on real Redis) + the REAL shutdown
   * drain and graceful shutdown. Only the native mediasoup worker/router is faked (it cannot run in Jest).
   */
  function loadNodeProcess(instanceId: string): { rooms: Rooms; drain: Drain; shutdown: Shutdown; registry: Registry; routers: Array<{ emitWorkerClose(): void }> } {
    const routers: Array<{ emitWorkerClose(): void; close(): void }> = [];
    let rooms!: Rooms; let drain!: Drain; let shutdown!: Shutdown; let registry!: Registry;
    jest.isolateModules(() => {
      process.env.INSTANCE_ID = instanceId;
      process.env.REDIS_URL = REDIS_URL;
      process.env.SFU_NODE_LEASE_MS = '3000';
      const worker = {
        closed: false,
        async createRouter() {
          const handlers = new Map<string, () => void>();
          const router = {
            closed: false, rtpCapabilities: { codecs: [] },
            on(event: string, cb: () => void) { handlers.set(event, cb); },
            close() { this.closed = true; },
            emitWorkerClose() { handlers.get('workerclose')?.(); },
          };
          routers.push(router);
          return router;
        },
      };
      jest.doMock('../../socket/handlers/mediasoup/workers', () => ({
        getNextWorkerWithIndex: () => ({ worker, index: 0 }),
        incrementWorkerLoad: () => undefined,
        decrementWorkerLoad: () => undefined,
        isWorkerAvailableForRoom: () => true,
      }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      registry = require('../../lib/sfuRegistry');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      rooms = require('../../socket/handlers/mediasoup/rooms');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      drain = require('../../lib/shutdownDrain');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      shutdown = require('../../lib/gracefulShutdown');
    });
    closers.push(async () => {
      try { rooms._resetRoomsForTest(); } catch { /* reset */ }
      try { await registry._closeForTest(); } catch { /* closed */ }
    });
    return { rooms, drain, shutdown, registry, routers };
  }

  /**
   * Graceful shutdown (io.close completes at once: no live sockets). `retire` adds the node-lease
   * retirement runtime.ts runs in `closeDependencies`; without it the lease outlives the exit.
   */
  function gracefulExit(node: ReturnType<typeof loadNodeProcess>, { retire = false } = {}): Promise<number> {
    return new Promise<number>((resolve) => {
      node.shutdown.createGracefulShutdown({
        io: { close: (cb?: (err?: Error) => void) => { setImmediate(() => cb?.()); } },
        stopJobs: () => undefined,
        log: { info: () => undefined, warn: () => undefined },
        timeoutMs: 10_000,
        drain: node.drain.drainShutdownWork,
        closeDependencies: async () => { if (retire) await node.registry.retireNodeLease(); },
        exit: resolve,
      })('SIGTERM');
    });
  }

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createClient } = require('redis');
    raw = createClient({ url: REDIS_URL });
    await raw.connect();
    savedEpoch = await raw.get(EPOCH_KEY);
    await raw.set(EPOCH_KEY, String(Date.now() - 10 * 60_000));   // a long-running, settled registry
  });

  beforeEach(async () => { await raw.del(NODES.map(n => NODE_PREFIX + n)); });

  afterAll(async () => {
    for (const close of closers) await close();
    try { await raw.del([...channels.map(c => KEY_PREFIX + c), ...NODES.map(n => NODE_PREFIX + n)]); } catch { /* gone */ }
    try { if (savedEpoch === null) await raw.del(EPOCH_KEY); else await raw.set(EPOCH_KEY, savedEpoch); } catch { /* gone */ }
    try { await raw.quit(); } catch { /* closed */ }
  });

  it('FO-04 zinciri: düzenli kapanış çıkmadan ÖNCE oda sahipliğini Redis\'te bırakır; B ANINDA sahiplenir', async () => {
    const ch = channel('chain');
    const nodeA = loadNodeProcess('fo04-A');
    const nodeB = loadRegistry('fo04-B');
    await nodeA.rooms.getOrCreateRoom(ch);
    expect(JSON.parse((await raw.get(KEY_PREFIX + ch))!).n).toBe('fo04-A');
    expect(await raw.exists(NODE_PREFIX + 'fo04-A')).toBe(1);        // A's node lease is still alive

    // A real Redis round trip is ~1 ms on loopback, so an untracked release would usually win the race
    // by luck. CLIENT PAUSE WRITE holds every write (the release is an EVAL) for 400 ms — a slow network
    // round trip — while reads stay possible. Untracked: exit happens first, the key is still there (RED).
    // Tracked by the shutdown drain: exit waits for the release (bounded by the 2 s command timeout).
    await raw.sendCommand(['CLIENT', 'PAUSE', '400', 'WRITE']);
    // SIGTERM: mediasoup's own handler closes the worker (Worker.js: process.once('SIGTERM')) ...
    for (const r of nodeA.routers) r.emitWorkerClose();
    // ... and Bridge's graceful shutdown runs to exit.
    const code = await gracefulExit(nodeA);
    expect(code).toBe(0);

    // At the moment of exit the room must already be released in Redis.
    expect(await raw.get(KEY_PREFIX + ch)).toBeNull();
    // A's node lease has NOT expired, yet B can take the room at once (no 25 s takeover wait).
    expect(await raw.exists(NODE_PREFIX + 'fo04-A')).toBe(1);
    const t = Date.now();
    const claim = await nodeB.claimRoom(ch);
    expect(claim).toMatchObject({ owned: true, owner: 'fo04-B' });
    expect(Date.now() - t).toBeLessThan(1_000);
  });

  it('NEGATİF KONTROL: bırakma olmadan A\'nın kirası canlıyken B yalnız ölü sahibe yönlendirilir', async () => {
    // This is the old-build state the lab measured (stale owner until lease expiry).
    const ch = channel('no-release');
    const nodeA = loadRegistry('fo04-A');
    const nodeB = loadRegistry('fo04-B');
    expect((await nodeA.claimRoom(ch)).owned).toBe(true);
    expect(await nodeB.claimRoom(ch)).toEqual({ owned: false, owner: 'fo04-A' });
    await raw.del(NODE_PREFIX + 'fo04-A');                              // lease expiry (3 s in prod: 30 s)
    expect(await nodeB.claimRoom(ch)).toMatchObject({ owned: true, owner: 'fo04-B' });
  });

  it('eski süreç: yeni BOOT_NONCE ile yeniden başlayan A, eski kira canlıyken hiçbir odayı talep edemez', async () => {
    const ch = channel('boot-nonce');
    const oldA = loadRegistry('fo04-A');
    expect((await oldA.claimRoom(ch)).owned).toBe(true);
    const restartedA = loadRegistry('fo04-A');                          // same INSTANCE_ID, new BOOT_NONCE
    await expect(restartedA.claimRoom(channel('boot-nonce-other'))).rejects.toThrow(/SFU_NODE_ID_CONFLICT/);
    await expect(restartedA.claimRoom(ch)).rejects.toThrow(/SFU_NODE_ID_CONFLICT/);
    expect(JSON.parse((await raw.get(KEY_PREFIX + ch))!).n).toBe('fo04-A');
  });

  // Measured 2026-12-02 (official matrix, failover FO-05 setup): SIGTERM + restart of node A, a join
  // pinned to A 13 s later failed with SfuError:UNAVAILABLE (SFU_NODE_ID_CONFLICT, old lease alive).
  it('düzenli kapanış düğüm kirasını bırakır: aynı kimlikle yeniden başlayan A odaları hemen talep eder', async () => {
    const ch = channel('rolling-restart');
    const oldA = loadNodeProcess('fo04-A');
    await oldA.rooms.getOrCreateRoom(ch);
    expect(await raw.exists(NODE_PREFIX + 'fo04-A')).toBe(1);
    for (const r of oldA.routers) r.emitWorkerClose();
    expect(await gracefulExit(oldA, { retire: true })).toBe(0);
    expect(await raw.get(KEY_PREFIX + ch)).toBeNull();
    expect(await raw.exists(NODE_PREFIX + 'fo04-A')).toBe(0);              // lease retired at exit
    // The exited process can no longer claim or re-assert (no late lease rewrite).
    await expect(oldA.registry.claimRoom(channel('late-claim'))).rejects.toThrow(/shutting down/);
    expect(await raw.exists(NODE_PREFIX + 'fo04-A')).toBe(0);

    const restartedA = loadRegistry('fo04-A');                              // same INSTANCE_ID, new BOOT_NONCE
    const t = Date.now();
    await expect(restartedA.claimRoom(ch)).resolves.toMatchObject({ owned: true, owner: 'fo04-A' });
    await expect(restartedA.claimRoom(channel('rolling-restart-other'))).resolves.toMatchObject({ owned: true });
    expect(Date.now() - t).toBeLessThan(1_000);
  });

  it('kira bırakma yalnız kendi BOOT_NONCE\'ını siler: aynı kimlikli canlı başka süreç korunur', async () => {
    const ch = channel('retire-foreign');
    const liveA = loadRegistry('fo04-A');
    expect((await liveA.claimRoom(ch)).owned).toBe(true);
    const duplicateA = loadRegistry('fo04-A');                              // misconfigured duplicate id
    await expect(duplicateA.retireNodeLease()).resolves.toBe(false);
    expect(await raw.exists(NODE_PREFIX + 'fo04-A')).toBe(1);
    await expect(liveA.refreshRoom(ch, (await liveA.claimRoom(ch)).leaseToken!)).resolves.toBe(true);
  });

  it('eski sahibin GEÇ gelen bırakma ve kalp atışı, devralan B\'nin sahipliğini bozamaz', async () => {
    const ch = channel('stale-after-takeover');
    const oldA = loadRegistry('fo04-A');
    const nodeB = loadRegistry('fo04-B');
    const aClaim = await oldA.claimRoom(ch);
    expect(aClaim.owned).toBe(true);
    await raw.del(NODE_PREFIX + 'fo04-A');                              // A's lease gone
    const bClaim = await nodeB.claimRoom(ch);
    expect(bClaim).toMatchObject({ owned: true, owner: 'fo04-B' });
    const bValue = await raw.get(KEY_PREFIX + ch);

    await oldA.releaseRoom(ch, aClaim.leaseToken!);                     // late release from the old process
    expect(await raw.get(KEY_PREFIX + ch)).toBe(bValue);
    await expect(oldA.refreshRoom(ch, aClaim.leaseToken!)).resolves.toBe(false);   // late heartbeat
    expect(await raw.get(KEY_PREFIX + ch)).toBe(bValue);
    await expect(nodeB.refreshRoom(ch, bClaim.leaseToken!)).resolves.toBe(true);
  });

  it('tekrarlanan kapanış güvenlidir: ikinci sinyal yok sayılır, bırakma bir kez yapılır, tekrar bırakma etkisizdir', async () => {
    const ch = channel('repeat');
    const nodeA = loadNodeProcess('fo04-A');
    const nodeB = loadRegistry('fo04-B');
    const room = await nodeA.rooms.getOrCreateRoom(ch);
    for (const r of nodeA.routers) { r.emitWorkerClose(); r.emitWorkerClose(); }   // duplicate workerclose
    const exits: number[] = [];
    const done = new Promise<void>((resolve) => {
      const shutdown = nodeA.shutdown.createGracefulShutdown({
        io: { close: (cb?: (err?: Error) => void) => { setImmediate(() => cb?.()); } },
        stopJobs: () => undefined, log: { info: () => undefined, warn: () => undefined }, timeoutMs: 10_000,
        drain: nodeA.drain.drainShutdownWork, closeDependencies: async () => undefined,
        exit: (c) => { exits.push(c); resolve(); },
      });
      shutdown('SIGTERM'); shutdown('SIGINT'); shutdown('SIGTERM');
    });
    await done;
    await new Promise(r => setTimeout(r, 100));
    expect(exits).toEqual([0]);
    expect(await raw.get(KEY_PREFIX + ch)).toBeNull();
    // B takes over; a repeated release of the old lease after that changes nothing.
    expect((await nodeB.claimRoom(ch)).owned).toBe(true);
    const bValue = await raw.get(KEY_PREFIX + ch);
    await nodeA.registry.releaseRoom(ch, room._leaseToken);
    await nodeA.registry.releaseRoom(ch, room._leaseToken);
    expect(await raw.get(KEY_PREFIX + ch)).toBe(bValue);
  });
});

export {};
