// server/tests/pg-integration/login-limits-redis.pgtest.ts
//
// Directive 27 §3 on a real Redis: what one instance counts holds at the others, tries sent to both at the same moment
// win nothing, a restart or a lost connection forgets nothing, and without Redis nobody gets a try.
// Needs only REDIS_TEST_URL; names and addresses are of this run alone, so no other counter is touched.
const REDIS_URL = process.env.REDIS_TEST_URL;
const RUN = REDIS_URL ? describe : describe.skip;

interface ServerNode {
  adapter: typeof import('../../lib/redisAdapter');
  captcha: typeof import('../../lib/captcha');
  guard: typeof import('../../lib/loginGuard');
  limiter: typeof import('../../middleware/rateLimit');
}
const ENV: Record<string, string> = {
  REDIS_URL: REDIS_URL ?? '', MAX_FAILED_LOGINS: '5', LOGIN_LOCKOUT_MS: '900000', LOGIN_ACCOUNT_MAX_FAILURES: '20', LOGIN_ACCOUNT_WINDOW_SEC: '60',
};

async function boot(): Promise<ServerNode> {
  const saved = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, ENV);
  let node!: ServerNode;
  try {
    jest.isolateModules(() => {
      node = {
        adapter: require('../../lib/redisAdapter'), captcha: require('../../lib/captcha'),
        guard: require('../../lib/loginGuard'), limiter: require('../../middleware/rateLimit'),
      };
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await node.adapter.applyAdapter({} as never);
  await until(() => node.adapter.isRedisAvailable());
  return node;
}
async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error('waited in vain');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const RUN_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let made = 0;
const fresh = (what: string): string => { made += 1; return `${what}-${RUN_ID}-${made}`; };

RUN('limits of signing in, shared by several instances', () => {
  const nodes: ServerNode[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let raw: any;

  beforeAll(async () => {
    nodes.push(await boot(), await boot());
    raw = require('redis').createClient({ url: REDIS_URL });
    await raw.connect();
  }, 60_000);
  afterAll(async () => {
    for (const node of nodes) await node.adapter.disconnect().catch(() => undefined);
    await raw.quit();
  });

  it('forty tries of one address at two instances at once: five are looked at', async () => {
    const ip = fresh('ip');
    const waits = await Promise.all(Array.from({ length: 40 }, (_, i) => nodes[i % 2]!.captcha.takeLoginTry(ip, `name${i}`)));
    expect(waits.filter((wait) => wait === 0)).toHaveLength(5);
    expect(waits.filter((wait) => wait > 890 && wait <= 900)).toHaveLength(35);
  }, 30_000);

  it('three hundred tries at one name at once: twenty are looked at, and one of them tells the owner', async () => {
    const name = fresh('name');
    const tries = await Promise.all(Array.from({ length: 300 }, (_, i) => nodes[i % 2]!.guard.tryPasswordOf(name)));
    expect(tries.filter((one) => !one.over)).toHaveLength(20);
    expect(tries.filter((one) => one.last)).toHaveLength(1);
    expect(await nodes[1]!.guard.isNameUnderAttack(name)).toBe(true);
    const left = await tries[0]!.secondsLeft();
    expect(left).toBeGreaterThan(50);
    expect(left).toBeLessThanOrEqual(60);
  }, 30_000);

  it('the time runs out in Redis, and giving back afterwards makes no counter without an end', async () => {
    const name = fresh('name');
    const one = await nodes[0]!.guard.tryPasswordOf(name);
    const [key] = (await raw.keys('bridge:cache:login:failures:*') as string[]).filter((k) => k.endsWith(require('crypto').createHash('sha256').update(name).digest('hex').slice(0, 32)));
    expect(await raw.ttl(key)).toBeGreaterThan(50);
    await raw.pExpire(key, 40);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await nodes[1]!.guard.isNameUnderAttack(name)).toBe(false);
    await one.right();
    expect(await raw.exists(key)).toBe(0);
    expect(await nodes[1]!.guard.tryPasswordOf(name)).toMatchObject({ over: false });
    expect(await raw.ttl(key)).toBeGreaterThan(50);
  });

  it('an instance that has just started, or lost its connection for a moment, knows of the lock', async () => {
    const ip = fresh('ip');
    for (let i = 0; i < 5; i += 1) await nodes[0]!.captcha.takeLoginTry(ip, 'somebody');
    const third = await boot();
    try {
      expect(await third.captcha.takeLoginTry(ip, 'somebody')).toBeGreaterThan(890);
      expect(await third.captcha.isLoginLocked(ip)).toBe(true);
    } finally {
      await third.adapter.disconnect();
    }
    await raw.sendCommand(['CLIENT', 'KILL', 'TYPE', 'normal', 'SKIPME', 'yes']);
    // Whether it answers at once or refuses meanwhile: never a try.
    const meanwhile = await nodes[1]!.captcha.takeLoginTry(ip, 'somebody').catch(() => 'refused');
    expect(meanwhile).not.toBe(0);
    await until(() => nodes.every((node) => node.adapter.isRedisAvailable()));
    expect(await nodes[1]!.captcha.takeLoginTry(ip, 'somebody')).toBeGreaterThan(880);
  }, 60_000);

  it('the window of the limiter tells when the oldest request leaves it', async () => {
    const limited = nodes[0]!.limiter.rateLimit(2, 3_000, fresh('window'));
    const ask = async (): Promise<{ status: number; wait: number }> => new Promise((resolve) => {
      const headers: Record<string, string> = {};
      const res = {
        set: (key: string, value: string) => { headers[key] = value; return res; }, setHeader: (key: string, value: string) => { headers[key] = value; },
        status: (status: number) => ({ json: () => resolve({ status, wait: Number(headers['Retry-After']) }) }),
      };
      void limited({ headers: {}, ip: '203.0.113.77', socket: { remoteAddress: '203.0.113.77' }, path: '/', method: 'POST' } as never, res as never, () => resolve({ status: 200, wait: 0 }));
    });
    expect([(await ask()).status, (await ask()).status]).toEqual([200, 200]);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    // Half of the window has gone by: the whole of it was told before.
    expect(await ask()).toEqual({ status: 429, wait: 2 });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await ask()).status).toBe(200);
  }, 20_000);

  it('without Redis nobody gets a try, and nothing is counted beside it', async () => {
    const lost = await boot();
    const [ip, name] = [fresh('ip'), fresh('name')];
    await lost.adapter.disconnect();
    await expect(lost.captcha.takeLoginTry(ip, name)).rejects.toThrow();
    await expect(lost.guard.tryPasswordOf(name)).rejects.toThrow();
    await expect(lost.guard.tryCodeOf(name)).rejects.toThrow();
    await expect(lost.guard.isNameUnderAttack(name)).rejects.toThrow();
  }, 30_000);
});

export {}; // A module: its names are its own.
