// server/lib/redisSentinel.ts
//
// Redis with automatic failover. Without REDIS_SENTINELS nothing changes: REDIS_URL names the one server.
//
// With it, the host in REDIS_URL is only a name; every time a client connects, the sentinels are asked which server is
// the master now. A client whose master is gone therefore reaches the new one on its next attempt, with all that
// redisAdapter.ts and sfuRegistry.ts already do about broken connections (deadlines, failing closed, recovery).
//
//   REDIS_URL=redis://:password@bridge-redis:6379     every Redis server listens on this port
//   REDIS_SENTINELS=10.0.0.1:26379,10.0.0.2:26379,10.0.0.3:26379
//   REDIS_SENTINEL_MASTER=mymaster
//   REDIS_SENTINEL_PASSWORD=...                        only when the sentinels ask for one

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { tryRequire } from './_optional-require';
import logger from './logger';
import { redisName, sentinelsOf, type Endpoint } from './redisSentinelSettings';

interface SentinelClient {
  connect(): Promise<unknown>;
  sendCommand(args: string[]): Promise<unknown>;
  destroy(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}
type SentinelModule = { createClient(options: Record<string, unknown>): SentinelClient };

const ASK_TIMEOUT_MS = 1_000;

async function ask(library: SentinelModule, node: Endpoint, master: string, password?: string): Promise<Endpoint | null> {
  const client = library.createClient({
    ...(password ? { password } : {}),
    socket: { host: node.host, port: node.port, connectTimeout: ASK_TIMEOUT_MS, reconnectStrategy: false },
  });
  client.on('error', () => { /* the caller asks the next one */ });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        await client.connect();
        const answer = await client.sendCommand(['SENTINEL', 'get-master-addr-by-name', master]);
        if (!Array.isArray(answer) || answer.length !== 2) return null;
        const [host, port] = [String(answer[0]), Number(answer[1])];
        return host && Number.isInteger(port) ? { host, port } : null;
      })(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('sentinel timeout')), ASK_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    try { client.destroy(); } catch { /* it never connected */ }
  }
}

/** The master the sentinels know now. The first one that answers is believed, as every Sentinel client does. */
export async function currentMaster(library: SentinelModule, env: NodeJS.ProcessEnv = process.env): Promise<Endpoint> {
  const sentinels = sentinelsOf(env);
  if (!sentinels) throw new Error('REDIS_SENTINELS is not set');
  for (const node of sentinels.nodes) {
    try {
      const master = await ask(library, node, sentinels.master, sentinels.password);
      if (master) return master;
    } catch { /* gone or cut off: the others may still know */ }
  }
  throw new Error('no Redis sentinel knows the master');
}

/** The options with which `createClient` follows the master; none without sentinels. */
export function followMaster(env: NodeJS.ProcessEnv = process.env): { maintNotifications?: 'disabled'; socket?: { lookup: LookupFunction } } {
  if (!sentinelsOf(env)) return {};
  const library = tryRequire<SentinelModule>('redis');
  if (!library) return {};
  const expected = redisName(env).port;
  let last = '';
  const find = async (): Promise<{ address: string; family: number }> => {
    const master = await currentMaster(library, env);
    if (master.port !== expected) throw new Error(`the Redis master listens on ${master.port}, REDIS_URL says ${expected}`);
    const family = isIP(master.host);
    const found = family ? { address: master.host, family } : await dnsLookup(master.host);
    if (last && last !== found.address) logger.warn({ event: 'redis.master_changed' }, '[Redis] The sentinels name another master.');
    last = found.address;
    return found;
  };
  const lookup: LookupFunction = (_name, options, callback) => {
    find().then(
      found => (options.all ? callback(null, [found]) : callback(null, found.address, found.family)),
      (err: Error) => callback(err, '', 0),
    );
  };
  // Notices of Redis Enterprise, which has no sentinels. To ask for them the client would look the name up itself.
  return { maintNotifications: 'disabled', socket: { lookup } };
}

const PING_EVERY_MS = 2_000;
const PING_TIMEOUT_MS = 5_000;

interface WatchedClient {
  readonly isReady: boolean;
  sendCommand(args: string[]): Promise<unknown>;
  connect(): Promise<unknown>;
  destroy(): void;
  on(event: 'end', listener: () => void): unknown;
}

/**
 * Leaves a server that no longer answers. When its machine is gone, or the process hangs, the connection itself stays:
 * nothing would make the client ask for the new master. Only with sentinels, since without them there is no other server.
 * `destroy` and `connect` keep the subscriptions of the client. Ends when somebody else closes the client.
 */
export function leaveSilentMaster(client: unknown, env: NodeJS.ProcessEnv = process.env): void {
  if (!sentinelsOf(env)) return;
  const watched = client as WatchedClient;
  let asking = false;
  let leaving = false;
  const ask = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silent = await Promise.race([
      watched.sendCommand(['PING']).then(() => false, () => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), PING_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
    if (!silent || !watched.isReady) return;
    logger.warn({ event: 'redis.master_silent' }, '[Redis] The server does not answer; asking the sentinels again.');
    leaving = true;
    watched.destroy();
    leaving = false;
    await watched.connect();
  };
  const timer = setInterval(() => {
    if (asking || !watched.isReady) return;
    asking = true;
    ask().catch(() => { /* its error event has told */ }).finally(() => { asking = false; });
  }, PING_EVERY_MS);
  timer.unref();
  watched.on('end', () => { if (!leaving) clearInterval(timer); });
}
