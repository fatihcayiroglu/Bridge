// Redis behind sentinels: which server a client is sent to, against sentinels that answer over a real socket.
import { createServer, type Server, type Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import { currentMaster, followMaster, leaveSilentMaster } from '../lib/redisSentinel';
import { sentinelsOf } from '../lib/redisSentinelSettings';

const servers: Server[] = [];
const open = new Set<Socket>();
/** A sentinel that names `master`, or knows none (null), or never answers (undefined). */
async function sentinel(master: () => [string, number] | null | undefined): Promise<string> {
  const server = createServer((socket: Socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => { /* the asking client has gone */ });
    socket.on('data', data => {
      const text = data.toString();
      if (text.toLowerCase().includes('get-master-addr-by-name')) {
        const at = master();
        if (at === undefined) return;
        const bulk = (value: string) => `$${value.length}\r\n${value}\r\n`;
        socket.write(at ? `*2\r\n${bulk(at[0])}${bulk(String(at[1]))}` : '*-1\r\n');
        return;
      }
      // The greeting of the client: a map for HELLO, OK for CLIENT SETINFO.
      for (const command of text.split(/(?:^|\r\n)\*\d+\r\n/).slice(1)) socket.write(command.includes('HELLO') ? '%0\r\n' : '+OK\r\n');
    });
  });
  servers.push(server);
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', done); });
  return `127.0.0.1:${(server.address() as { port: number }).port}`;
}
const env = (sentinels: string[], more: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({ REDIS_URL: 'redis://bridge-redis:6379', REDIS_SENTINELS: sentinels.join(','), ...more }) as unknown as NodeJS.ProcessEnv;
const resolve = (from: NodeJS.ProcessEnv, all = false): Promise<unknown> => new Promise((done, fail) => {
  followMaster(from).socket!.lookup('bridge-redis', { all }, (err, address, family) => (err ? fail(err) : done(all ? address : [address, family])));
});

afterEach(async () => {
  for (const socket of open) socket.destroy();
  await Promise.all(servers.splice(0).map(server => new Promise(done => { server.close(done); })));
});

describe('settings', () => {
  it('without sentinels a client connects as before', () => {
    expect(sentinelsOf({} as NodeJS.ProcessEnv)).toBeNull();
    expect(followMaster({ REDIS_URL: 'redis://127.0.0.1:6379' } as unknown as NodeJS.ProcessEnv)).toEqual({});
  });
  it('reads hosts, addresses and default ports, and refuses anything else', () => {
    expect(sentinelsOf(env(['s1', '10.0.0.2:1234', '[::1]:5'], { REDIS_SENTINEL_PASSWORD: 'x' }))).toEqual({
      nodes: [{ host: 's1', port: 26379 }, { host: '10.0.0.2', port: 1234 }, { host: '::1', port: 5 }], master: 'mymaster', password: 'x',
    });
    for (const bad of ['redis://a:1', 'a:0', 'a:70000', 'a,,b', 'a b']) expect(() => sentinelsOf(env([bad]))).toThrow('host:port');
    expect(() => sentinelsOf(env(['a'], { REDIS_SENTINEL_MASTER: 'a b' }))).toThrow('not a name');
  });
  it('needs a name in REDIS_URL, since an address would be used without asking', () => {
    for (const url of ['redis://127.0.0.1:6379', 'redis://[::1]:6379']) {
      expect(() => followMaster(env(['a'], { REDIS_URL: url }))).toThrow('must be a name');
    }
  });
});

describe('the master', () => {
  it('is asked for on every connection, so a new one is found', async () => {
    let master: [string, number] = ['10.0.0.1', 6379];
    const from = env([await sentinel(() => master)]);
    expect(await resolve(from)).toEqual(['10.0.0.1', 4]);
    master = ['10.0.0.2', 6379];
    expect(await resolve(from)).toEqual(['10.0.0.2', 4]);
    expect(await resolve(from, true)).toEqual([{ address: '10.0.0.2', family: 4 }]);
  });
  it('is where a real client ends up, although nobody knows the name in REDIS_URL', async () => {
    // The fake server answers any other command with OK, so it can play the master too.
    const at = await sentinel(() => null);
    const port = Number(at.split(':')[1]);
    const from = env([await sentinel(() => ['127.0.0.1', port])], { REDIS_URL: `redis://bridge-redis.invalid:${port}` });
    const { createClient } = jest.requireActual<typeof import('redis')>('redis');
    const client = createClient({ url: from.REDIS_URL!, ...followMaster(from) });
    client.on('error', () => { /* fails the connect below */ });
    await client.connect();
    expect(await client.sendCommand(['PING'])).toBe('OK');
    client.destroy();
  });
  it('comes from the next sentinel when one is gone, silent or knows nothing', async () => {
    const good = await sentinel(() => ['10.0.0.3', 6379]);
    const from = env(['127.0.0.1:1', await sentinel(() => undefined), await sentinel(() => null), good]);
    expect(await currentMaster(jest.requireActual('redis'), from)).toEqual({ host: '10.0.0.3', port: 6379 });
  });
  it('is an error when nobody knows it, or when it listens somewhere else', async () => {
    await expect(resolve(env([await sentinel(() => null)]))).rejects.toThrow('no Redis sentinel knows the master');
    await expect(resolve(env([await sentinel(() => ['10.0.0.1', 7000])]))).rejects.toThrow('listens on 7000');
  });
});

describe('a master that no longer answers', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });
  function client(answer: () => Promise<unknown>) {
    const events = new EventEmitter();
    const c = Object.assign(events, {
      isReady: true,
      sendCommand: jest.fn(answer),
      destroy: jest.fn(() => { c.isReady = false; events.emit('end'); }),
      connect: jest.fn(async () => { c.isReady = true; }),
    });
    return c;
  }

  it('is left, again and again if need be', async () => {
    const c = client(() => new Promise(() => { /* silence */ }));
    leaveSilentMaster(c, env(['a']));
    await jest.advanceTimersByTimeAsync(7_100);
    expect(c.destroy).toHaveBeenCalledTimes(1);
    expect(c.connect).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(8_000);
    expect(c.connect).toHaveBeenCalledTimes(2);
  });
  it('is kept while it answers, even with an error', async () => {
    for (const answer of [async () => 'PONG', async () => { throw new Error('LOADING'); }]) {
      const c = client(answer);
      leaveSilentMaster(c, env(['a']));
      await jest.advanceTimersByTimeAsync(60_000);
      expect(c.sendCommand).toHaveBeenCalledTimes(30);
      expect(c.destroy).not.toHaveBeenCalled();
    }
  });
  it('is no longer watched once the client was closed, nor without sentinels', async () => {
    const c = client(async () => 'PONG');
    leaveSilentMaster(c, env(['a']));
    c.emit('end');
    leaveSilentMaster(c, {} as NodeJS.ProcessEnv);
    expect(jest.getTimerCount()).toBe(0);
  });
});
