// server/tests/pg-integration/job-lease-redis.pgtest.ts
//
// P9-D on a REAL Redis: lib/leasedJob.ts over RedisLeaseStore and the authoritative
// Lua primitive. Two "nodes" are two isolated copies of the modules on one Redis
// (same technique as presence-reaper-redis.pgtest.ts). Runs only with REDIS_TEST_URL.

export {};

const REDIS_URL = process.env.REDIS_TEST_URL;
const RUN = REDIS_URL ? describe : describe.skip;

type LeaseJobModule = typeof import('../../lib/leasedJob');
type AdapterModule = typeof import('../../lib/redisAdapter');
interface Node { jobs: LeaseJobModule; adapter: AdapterModule; id: string }

function loadNode(redisUrl: string, instanceId: string): Node {
  const saved = { REDIS_URL: process.env.REDIS_URL, INSTANCE_ID: process.env.INSTANCE_ID, BRIDGE_JOB_LEASES: process.env.BRIDGE_JOB_LEASES };
  process.env.REDIS_URL = redisUrl;
  process.env.INSTANCE_ID = instanceId;
  process.env.BRIDGE_JOB_LEASES = '1';
  let node!: Node;
  try {
    jest.isolateModules(() => {
      node = { id: instanceId, adapter: require('../../lib/redisAdapter'), jobs: require('../../lib/leasedJob') };
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  return node;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

RUN('gerçek Redis — iş kiralaması (P9-D)', () => {
  const nodes: Node[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let raw: any;
  const resources: string[] = [];
  const resource = (label: string) => { const r = `job:pgtest-${label}-${Date.now()}`; resources.push(r); return r; };

  // getJobLeaseStore()/runScheduledJob read process.env when they are CALLED, so the suite keeps these set.
  const savedEnv = { REDIS_URL: process.env.REDIS_URL, BRIDGE_JOB_LEASES: process.env.BRIDGE_JOB_LEASES };

  beforeAll(async () => {
    process.env.REDIS_URL = REDIS_URL;
    process.env.BRIDGE_JOB_LEASES = '1';
    for (const id of ['job-node-a', 'job-node-b']) {
      const node = loadNode(REDIS_URL!, id);
      await node.adapter.applyAdapter({});
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !node.adapter.isRedisAvailable()) await wait(100);
      expect(node.adapter.isRedisAvailable()).toBe(true);
      nodes.push(node);
    }
    const { createClient } = require('redis');
    raw = createClient({ url: REDIS_URL });
    await raw.connect();
  }, 60_000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    for (const r of resources) {
      try { await raw.del([`bridge:cache:job:lease:${r}`, `bridge:cache:job:lease-token:${r}`]); } catch { /* yok */ }
    }
    for (const n of nodes) { try { await n.adapter.disconnect(); } catch { /* kapalı */ } }
    try { await raw.quit(); } catch { /* kapalı */ }
  });

  it('one node runs the job; the other is skipped while it runs, then can run with a larger token', async () => {
    const [a, b] = nodes;
    const res = resource('exclusive');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let aRan = 0; let bRan = 0;

    const first = a.jobs.runScheduledJob(res, 30_000, async () => { aRan += 1; await gate; });
    await wait(200);
    expect(await b.jobs.runScheduledJob(res, 30_000, async () => { bRan += 1; })).toBe(false);
    expect(bRan).toBe(0);

    release();
    expect(await first).toBe(true);
    expect(aRan).toBe(1);

    expect(await b.jobs.runScheduledJob(res, 30_000, async () => { bRan += 1; })).toBe(true);
    expect(bRan).toBe(1);
  });

  it('tokens strictly increase across owners and the counter has no expiry', async () => {
    const [a, b] = nodes;
    const res = resource('tokens');
    const seen: number[] = [];
    const run = async (n: Node) => (await n.jobs.runLeased(
      { store: await n.jobs.getJobLeaseStore(), resource: res, owner: n.id, ttlMs: 5_000 },
      async ({ lease }) => lease.token,
    ));
    for (const n of [a, b, a]) { const r = await run(n); if (r.ran) seen.push(r.token); }
    expect(seen).toEqual([1, 2, 3]);
    expect(await raw.pTTL(`bridge:cache:job:lease-token:${res}`)).toBe(-1);
    expect(await raw.exists(`bridge:cache:job:lease:${res}`)).toBe(0); // released
  });

  it('a crashed owner (never renews, never releases) is replaced after the ttl, with a larger token; its late release is refused', async () => {
    const [a, b] = nodes;
    const res = resource('crash');
    const storeA = await a.jobs.getJobLeaseStore();
    const storeB = await b.jobs.getJobLeaseStore();
    const leaseA = await storeA.acquire(res, a.id, 300);
    expect(leaseA).not.toBeNull();
    expect(await storeB.acquire(res, b.id, 300)).toBeNull(); // still held
    await wait(450);
    const leaseB = await storeB.acquire(res, b.id, 5_000);
    expect(leaseB).not.toBeNull();
    expect(leaseB!.token).toBeGreaterThan(leaseA!.token);
    expect(await storeA.release(leaseA!)).toBe(false);      // stale owner cannot free B's lease
    expect(await storeA.renew(leaseA!, 5_000)).toBeNull();  // nor extend it
    expect(await storeB.release(leaseB!)).toBe(true);
  });

  it('renewal keeps a long job the owner past its original ttl', async () => {
    const [a, b] = nodes;
    const res = resource('renew');
    let bGot: unknown = 'unset';
    const r = await a.jobs.runLeased(
      { store: await a.jobs.getJobLeaseStore(), resource: res, owner: a.id, ttlMs: 400, renewEveryMs: 100 },
      async (ctx) => {
        await wait(900); // more than two original ttls
        bGot = await (await b.jobs.getJobLeaseStore()).acquire(res, b.id, 1_000);
        return ctx.isLeaseLost();
      },
    );
    expect(r).toMatchObject({ ran: true, value: false, leaseLost: false });
    expect(bGot).toBeNull();
  });
});
