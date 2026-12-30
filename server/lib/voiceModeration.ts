// server/lib/voiceModeration.ts — moderators silence or remove someone in a call (directive 13: host and moderator
// controls; every action permission-restricted).
//
// A server mute is kept for the call (key below, four hours at most) so the person cannot simply publish again;
// their microphone producer is closed at once on every node. Screen sharing and camera are not touched by a mute.
// Removing someone from a call ends their voice session there; they may join again unless something else stops it.
import { cache } from './redisAdapter';

const MUTE_TTL_S = 4 * 60 * 60;
const key = (channelId: string, userId: string): string => `voice:server-mute:${channelId}:${userId}`;

export async function setServerMuted(channelId: string, userId: string, muted: boolean): Promise<void> {
  if (muted) await cache.setAuthoritative(key(channelId, userId), { at: Date.now() }, MUTE_TTL_S);
  else await cache.delAuthoritative(key(channelId, userId));
}

/** Throws when the shared store cannot be read, so a caller refuses rather than letting a muted person speak. */
export async function isServerMuted(channelId: string, userId: string): Promise<boolean> {
  return (await cache.getAuthoritative(key(channelId, userId))) != null;
}
