// server/lib/presenceChoice.ts
//
// What a person chose about being seen, and what others may see of it. The settings (HTTP), the status event of the socket,
// connecting and disconnecting all come through here, one after the other for each account, so that two devices cannot leave
// the stored choice and the answer to "is this person there?" saying different things.
//
// Somebody who appears offline, by choice of status or by hiding, is offline everywhere: nothing is announced about them,
// not even that they are offline, since a second "offline" would tell that they had been here.

import { cache } from './redisAdapter';
import logger from './logger';
import { normalizeIntent, type Intent } from './presenceIntent';
import { Members, Users } from '../db/repositories';
import { getMembershipsCached, isUserOnline, markOffline, markOnline, setPresenceVisibility, trackSocket } from './presenceCache';
import {
  appearsOffline, normalizePresenceStatus, normalizePresenceVisibility, shownStatus, type PresenceStatus,
} from './userUtils';

type Row = Record<string, unknown>;
interface Room { emit(event: string, payload: unknown): unknown }
interface PresenceServer {
  to(room: string): Room;
  in?(room: string): { fetchSockets?(): Promise<unknown[]> };
}

/** The shared answer to "may others see this person?" could not be changed, so the choice was not taken over. */
export class PresenceUnavailableError extends Error {
  constructor(cause: unknown) {
    super('Presence coordination unavailable', { cause });
    this.name = 'PresenceUnavailableError';
  }
}

function inTurn<T>(userId: string, work: () => Promise<T>): Promise<T> {
  return cache.withKeyLock(`presence-choice:${userId}`, work, { leaseSeconds: 10, waitMs: 5_000, retryMs: 10 });
}

async function show(userId: string, visible: boolean): Promise<void> {
  try { await setPresenceVisibility(userId, visible); }
  catch (error) {
    logger.warn({ userId, err: error, event: 'presence.choice.authority_unavailable' },
      visible ? 'Showing was stored but others do not see it until the shared state is back.' : 'Hiding was refused: the shared state cannot be reached.');
    throw new PresenceUnavailableError(error);
  }
}

async function tellOthers(io: PresenceServer | null | undefined, userId: string, row: Row, status: PresenceStatus): Promise<void> {
  if (!io) return;
  const memberships = await getMembershipsCached(userId, () => Members.findByUser(userId));
  const payload = { userId, status, statusText: row.statusText || '', statusEmoji: row.statusEmoji || '', intent: normalizeIntent(row.intent) };
  for (const room of new Set(memberships.map(m => `server:${m.serverId}`))) io.to(room).emit('user:status', payload);
}

/** The person's own devices show the same name and the same choice, whichever of them it was made on. */
export function tellOwnDevices(io: PresenceServer | null | undefined, userId: string, person: object): void {
  io?.to(`user:${userId}`).emit('me:changed', ownChoice(person));
}

export interface OwnChoice {
  displayName: string; presenceStatus: PresenceStatus; presenceVisibility: 'visible' | 'hidden';
  status: string; statusText: string; statusEmoji: string;
  intent: Intent | ''; statusExpiresAt: number | null;
}

function ownChoice(person: object): OwnChoice {
  const row = person as Row;
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return {
    displayName: text(row.displayName) || text(row.username),
    presenceStatus: normalizePresenceStatus(row.presenceStatus),
    presenceVisibility: normalizePresenceVisibility(row.presenceVisibility),
    status: text(row.status) || 'offline',
    statusText: text(row.statusText),
    statusEmoji: text(row.statusEmoji),
    intent: normalizeIntent(row.intent),
    statusExpiresAt: typeof row.statusExpiresAt === 'number' && row.statusExpiresAt > 0 ? row.statusExpiresAt : null,
  };
}

async function isConnected(io: PresenceServer | null | undefined, userId: string): Promise<boolean> {
  try { return ((await io?.in?.(`user:${userId}`).fetchSockets?.()) ?? []).length > 0; }
  catch { return false; }
}

/**
 * Stores `patch` (which may hold other fields of the profile too) and lets others see what follows from it.
 *
 * Hiding goes first to the shared state and then to the database, showing the other way round: whatever fails in between,
 * the person is seen less than they chose, never more.
 */
export async function changePresence(
  userId: string, patch: Row, { io, connected }: { io?: PresenceServer | null; connected?: boolean } = {},
): Promise<{ status: PresenceStatus } | null> {
  return inTurn(userId, async () => {
    const before = await Users.findById(userId) as Row | null;
    if (!before) return null;
    const next: Row = { ...before, ...patch };
    const shown = !appearsOffline(next);
    const wasShown = !appearsOffline(before);
    const status = shownStatus(next);
    const here = connected ?? await isConnected(io, userId);

    if (!shown) await show(userId, false);
    // Not here: showing oneself again does not make one online. A status that was named is kept as before.
    if (here || !shown || 'presenceStatus' in patch) next.status = status;
    const changed = Object.fromEntries(Object.entries({ ...patch, status: next.status }).filter(([key, value]) => (before[key] ?? null) !== (value ?? null)));
    // (A missing column and null are the same thing: nothing is written to say so.)
    if (Object.keys(changed).length) await Users.update(userId, changed);
    if (shown) await show(userId, true);

    try {
      if (!shown) await markOffline(userId);
      else if (here) await markOnline(userId);
      if (shown ? here && Object.keys(changed).length : wasShown && (before.status ?? 'offline') !== 'offline') await tellOthers(io, userId, next, status);
      if (Object.keys(changed).length) tellOwnDevices(io, userId, next);
    } catch (error) {
      // What counts is stored and shared already; the next status or connection brings the rest.
      logger.warn({ userId, err: error, event: 'presence.choice.broadcast_failed' }, 'A changed presence could not be announced.');
    }
    return { status };
  });
}

/** A connection of this person came. Their choice is read now: the one read while signing in may have been changed since. */
export async function joinPresence(
  userId: string, socketId: string, stillThere: () => boolean = () => true,
): Promise<{ status: PresenceStatus; announce: boolean; own: OwnChoice }> {
  return inTurn(userId, async () => {
    const row = await Users.findById(userId) as Row | null;
    if (!row) throw new Error('The account of this connection is gone');
    const shown = !appearsOffline(row);
    await trackSocket(userId, socketId, shown);
    const status = shownStatus(row);
    const own = ownChoice({ ...row, status });
    if (!stillThere()) return { status, announce: false, own };
    // An "online" left over from before is put right for everybody; otherwise somebody who hides is not mentioned.
    const announce = shown || (row.status ?? 'offline') !== 'offline';
    try {
      if (row.status !== status) await Users.update(userId, { status });
      if (!shown) await markOffline(userId);
    } catch (error) {
      logger.warn({ userId, err: error, event: 'presence.join.store_failed' }, 'The status of a new connection could not be stored.');
    }
    return { status, announce, own };
  });
}

/** The last connection is gone. In turn as well: a connection that came meanwhile must not end up as "offline". */
export async function leavePresence(userId: string, io: PresenceServer): Promise<void> {
  await inTurn(userId, async () => {
    if (await isUserOnline(userId)) return;
    const row = await Users.findById(userId).catch(() => null) as Row | null;
    if (row && row.status === 'offline') return; // others never saw this person here
    try { await Users.update(userId, { status: 'offline' }); }
    catch (error) {
      logger.warn({ userId, event: 'socket.disconnect.offline_update_error', err: (error as Error).message }, 'Offline durum güncellenemedi.');
    }
    const memberships = await getMembershipsCached(userId, () => Members.findByUser(userId).catch(() => []));
    for (const m of memberships) io.to(`server:${m.serverId}`).emit('user:status', { userId, status: 'offline' });
  });
}

/**
 * "Do not disturb": what others write or call does not ring on any device. It waits in the inbox and counts as unread.
 * Reminders the person set for themselves still come. Unreadable means not chosen: a message lost is worse than a sound.
 */
export async function wantsQuiet(userId: string): Promise<boolean> {
  try { return (await Users.findById(userId) as Row | null)?.presenceStatus === 'dnd'; }
  catch { return false; }
}
