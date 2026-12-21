import logger from './logger';

/**
 * Re-checks open sockets after a write that can take access away, for callers that have no
 * Socket.IO handle (AutoMod, raid holds, repositories' callers). `liveMembership` registers the
 * implementation when Socket.IO starts; this module stays free of the media stack.
 */
export interface LiveAccessChange {
  /** Check only this member's sockets. Omit when the write affects many members. */
  userId?: string;
  /** These channels were deleted: evict everyone from them without a permission lookup. */
  deletedChannelIds?: readonly string[];
}
type Recheck = (serverId: string, change: LiveAccessChange) => Promise<unknown>;

let recheck: Recheck | null = null;

export function registerLiveAccessRecheck(implementation: Recheck | null): void {
  recheck = implementation;
}

/** Runs in the background: a slow or failed check must not fail the write that already happened. */
export function recheckLiveAccess(serverId: string, change: LiveAccessChange = {}): void {
  void recheck?.(serverId, change).catch(err => {
    logger.error({ err, serverId, event: 'socket.live_access_recheck.failed' }, 'Live access recheck failed.');
  });
}
