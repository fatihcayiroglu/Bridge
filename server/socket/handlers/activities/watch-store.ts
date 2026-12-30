// Authoritative Watch Together session store (Round 9, Birim 2).
// draw-store ile aynı mimari: REDIS_URL yapılandırıldığında koordinasyon için
// Redis zorunludur; aksi hâlde yalnız açık tek-düğüm/dev/test modunda süreç
// yerel Map kullanılır.
import { cache, isRedisAvailable } from '../../../lib/redisAdapter';
import logger from '../../../lib/logger';
import type { WatchQueueItem, WatchSession } from './watch-together';

const KEY_PREFIX = 'wt:session:';
const SESSION_TTL_SECONDS = 6 * 60 * 60;
const REDIS_CONFIGURED = Boolean(process.env.REDIS_URL);

/** Yerel tek-düğüm/test aynası (çizim drawSessions sözleşmesiyle aynı). */
export const watchSessions = new Map<string, WatchSession>();

type StoredParticipant = { userId: string; displayName: string };
type StoredSession = Omit<WatchSession, 'participants'> & {
  participants: Array<[socketId: string, participant: StoredParticipant]>;
};

function unavailable(op: string): Error {
  return new Error(`Redis watch-session coordination unavailable during ${op}`);
}

function encode(session: WatchSession): StoredSession {
  return {
    sessionId: session.sessionId,
    channelId: session.channelId,
    videoId: session.videoId,
    playing: session.playing,
    positionMs: session.positionMs,
    updatedAt: session.updatedAt,
    revision: session.revision,
    participants: [...session.participants.entries()].map(([socketId, p]) => [socketId, { userId: p.userId, displayName: p.displayName }]),
    hostSocketId: session.hostSocketId,
    createdAt: session.createdAt,
    queue: session.queue.map((q) => ({ ...q })),
    handedOver: session.handedOver,
  };
}

/** A session kept before the queue existed has none. */
function decodeQueue(value: unknown): WatchQueueItem[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError('Invalid persisted watch queue');
  return value.map((q) => {
    if (!q || typeof q !== 'object' || typeof q.id !== 'string' || typeof q.videoId !== 'string' ||
        typeof q.addedBy !== 'string' || typeof q.addedByName !== 'string') throw new TypeError('Invalid persisted watch queue item');
    return { id: q.id, videoId: q.videoId, addedBy: q.addedBy, addedByName: q.addedByName };
  });
}

function decode(value: unknown, expectedChannelId: string): WatchSession {
  if (!value || typeof value !== 'object') throw new TypeError('Invalid persisted watch session');
  const raw = value as Partial<StoredSession>;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId || raw.channelId !== expectedChannelId ||
      (raw.videoId !== null && typeof raw.videoId !== 'string') ||
      typeof raw.playing !== 'boolean' ||
      typeof raw.positionMs !== 'number' || !Number.isFinite(raw.positionMs) ||
      typeof raw.updatedAt !== 'number' || !Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0 ||
      typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0 ||
      !Array.isArray(raw.participants) ||
      typeof raw.hostSocketId !== 'string' ||
      typeof raw.createdAt !== 'number' || !Number.isSafeInteger(raw.createdAt) || raw.createdAt < 0) {
    throw new TypeError('Invalid persisted watch session');
  }
  const participants = new Map<string, { userId: string; displayName: string }>();
  for (const item of raw.participants) {
    if (!Array.isArray(item) || typeof item[0] !== 'string' ||
        !item[1] || typeof item[1].userId !== 'string' || typeof item[1].displayName !== 'string') {
      throw new TypeError('Invalid persisted watch participant');
    }
    participants.set(item[0], { userId: item[1].userId, displayName: item[1].displayName });
  }
  return {
    sessionId: raw.sessionId!,
    channelId: expectedChannelId,
    videoId: raw.videoId ?? null,
    playing: raw.playing!,
    positionMs: raw.positionMs!,
    updatedAt: raw.updatedAt!,
    revision: raw.revision!,
    participants,
    hostSocketId: raw.hostSocketId!,
    createdAt: raw.createdAt!,
    queue: decodeQueue(raw.queue),
    handedOver: raw.handedOver === true,
  };
}

export const watchStore = {
  async get(channelId: string): Promise<WatchSession | null> {
    if (isRedisAvailable()) {
      let raw: unknown;
      try {
        raw = await cache.getAuthoritative<StoredSession>(`${KEY_PREFIX}${channelId}`);
      } catch (err) {
        logger.warn({ err, channelId, event: 'watch.store.get_failed' }, '[watch-together] Redis read failed');
        if (REDIS_CONFIGURED) throw err;
        return watchSessions.get(channelId) ?? null;
      }
      // Bozuk paylaşılmış durum bir otorite/bütünlük arızasıdır; boş yerel
      // tuvale asla sıfırlanmaz (draw-store sözleşmesiyle aynı).
      return raw === null ? null : decode(raw, channelId);
    } else if (REDIS_CONFIGURED) {
      throw unavailable('get');
    }
    return watchSessions.get(channelId) ?? null;
  },

  async set(channelId: string, session: WatchSession): Promise<void> {
    if (session.channelId !== channelId) throw new TypeError('Watch session/channel mismatch');
    if (isRedisAvailable()) {
      try {
        await cache.setAuthoritative(`${KEY_PREFIX}${channelId}`, encode(session), SESSION_TTL_SECONDS);
        return;
      } catch (err) {
        logger.warn({ err, channelId, event: 'watch.store.set_failed' }, '[watch-together] Redis write failed');
        if (REDIS_CONFIGURED) throw err;
      }
    } else if (REDIS_CONFIGURED) {
      throw unavailable('set');
    }
    watchSessions.set(channelId, session);
  },

  async del(channelId: string): Promise<void> {
    if (isRedisAvailable()) {
      try {
        await cache.delAuthoritative(`${KEY_PREFIX}${channelId}`);
        return;
      } catch (err) {
        logger.warn({ err, channelId, event: 'watch.store.delete_failed' }, '[watch-together] Redis delete failed');
        if (REDIS_CONFIGURED) throw err;
      }
    } else if (REDIS_CONFIGURED) {
      throw unavailable('delete');
    }
    watchSessions.delete(channelId);
  },

  async withLock<T>(channelId: string, fn: () => Promise<T>): Promise<T> {
    if (!channelId || channelId.length > 256) throw new TypeError('Invalid watch channel id');
    return cache.withKeyLock(`watch-session:${channelId}`, fn, { leaseSeconds: 5, waitMs: 2_000, retryMs: 10 });
  },
};
