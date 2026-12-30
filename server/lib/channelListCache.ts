import { cache } from './redisAdapter';

export function channelListKey(serverId: string): string { return `channels:list:${serverId}`; }

/** Every write that changes what `GET /servers/:sid/channels` returns calls this. */
export async function invalidateChannelList(serverId: string): Promise<void> {
  try { await cache.del(channelListKey(serverId)); } catch { /* cache is optional */ }
}
