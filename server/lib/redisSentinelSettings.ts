// What REDIS_SENTINELS and its companions say. Read before anything else is loaded (env.ts), so it loads nothing itself.
import { isIP } from 'node:net';

export interface Endpoint { host: string; port: number }

function endpoint(text: string): Endpoint {
  const at = text.trim().match(/^(?:\[([0-9a-fA-F:]+)\]|([A-Za-z0-9._-]+))(?::(\d{1,5}))?$/);
  const host = at?.[1] ?? at?.[2];
  const port = Number(at?.[3] ?? 26_379);
  if (!host || port < 1 || port > 65_535) throw new Error('REDIS_SENTINELS must be a list of host:port');
  return { host, port };
}

/** The sentinels to ask, or null when this Redis has none. */
export function sentinelsOf(env: NodeJS.ProcessEnv = process.env): { nodes: Endpoint[]; master: string; password?: string } | null {
  const list = env.REDIS_SENTINELS?.trim();
  if (!list) return null;
  const master = env.REDIS_SENTINEL_MASTER?.trim() || 'mymaster';
  if (!/^[A-Za-z0-9._-]+$/.test(master)) throw new Error('REDIS_SENTINEL_MASTER is not a name');
  return { nodes: list.split(',').map(endpoint), master, ...(env.REDIS_SENTINEL_PASSWORD ? { password: env.REDIS_SENTINEL_PASSWORD } : {}) };
}

/** The name in REDIS_URL that stands for the master, and the port every Redis server listens on. */
export function redisName(env: NodeJS.ProcessEnv = process.env): Endpoint {
  const url = new URL(env.REDIS_URL ?? '');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Node looks nothing up when it already has an address, and the sentinels would never be asked.
  if (isIP(host)) throw new Error('With REDIS_SENTINELS the host in REDIS_URL must be a name, not an address');
  return { host, port: Number(url.port || 6379) };
}
