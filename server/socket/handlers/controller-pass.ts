// server/socket/handlers/controller-pass.ts
//
// Controller Pass signaling: a viewer asks to control the game that a member of the SAME voice room shares, and the
// host's explicit approval is recorded and delivered. The server never sees or relays input: packets are for the peer
// transport and are gated on the host (rust/bridge-controller-pass, client/staging/bridge-core/controller-pass).
//
// What this module guarantees:
//   · identity: user ids come from the authenticated connections (`user:<id>` is joined by the server only), never
//     from the payload;
//   · membership: both ends must be in `voice:<channelId>` now, read across all nodes. That room covers P2P and SFU
//     voice; the P2P roster in voice.ts does not list SFU participants;
//   · consent: a grant is delivered only for a live request that this viewer made to this host;
//   · uniqueness: per channel, one controller per host and one host per controller, across nodes (a lock on the
//     channel's record; with Redis configured but unavailable the operation fails instead of using local state);
//   · expiry: requests live 30 s, grants at most 5 min; leaving the voice room or disconnecting ends both.
// Off unless CONTROLLER_PASS_ENABLED=true: transport, native input and physical-device acceptance are still open.

import type { HandlerSocket, HandlerServer } from '../handler-contracts';
import { isolateSocketHandler } from '../handlerIsolation';
import { cache } from '../../lib/redisAdapter';
import logger from '../../lib/logger';

export const REQUEST_TTL_MS = 30_000;
export const MIN_GRANT_MS = 1_000;
export const MAX_GRANT_MS = 5 * 60_000;
// Longer than anything stored in the record; every read also drops expired entries.
const RECORD_TTL_S = 10 * 60;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

interface RoomPeer { id: string; rooms: Set<string> }
/** Server surface used here; the real Socket.IO server satisfies it. */
export type ControllerPassServer = Omit<HandlerServer, 'in'> & {
  in(room: string): { fetchSockets(): Promise<RoomPeer[]> };
};

interface PassRequest { requestId: string; viewerSocketId: string; viewerUserId: string; hostUserId: string; expiresAt: number }
interface PassGrant extends PassRequest { grantId: string; hostSocketId: string }
interface PassRecord { requests: PassRequest[]; grants: PassGrant[] }
type EndReason = 'revoked' | 'released' | 'left';

export function controllerPassEnabled(): boolean {
  return process.env.CONTROLLER_PASS_ENABLED === 'true';
}

const id = (value: unknown): value is string => typeof value === 'string' && ID.test(value);

async function mutate<T>(channelId: string, fn: (record: PassRecord, now: number) => T): Promise<T> {
  const key = `controlpass:room:${channelId}`;
  return cache.withKeyLock(key, async () => {
    const now = Date.now();
    const stored = await cache.getAuthoritative<PassRecord>(key);
    const record: PassRecord = {
      requests: (stored?.requests ?? []).filter(r => r.expiresAt > now),
      grants: (stored?.grants ?? []).filter(g => g.expiresAt > now),
    };
    const result = fn(record, now);
    if (record.requests.length || record.grants.length) await cache.setAuthoritative(key, record, RECORD_TTL_S);
    else if (stored) await cache.delAuthoritative(key);
    return result;
  });
}

export function registerControllerPassHandlers(socket: HandlerSocket, io: ControllerPassServer, user: { _id: string }): void {
  const refuse = (channelId: string, requestId: string, code: string): void => {
    socket.emit('controlpass:refused', { channelId, requestId, code });
  };

  if (!controllerPassEnabled()) {
    socket.on('controlpass:request', isolateSocketHandler(socket, 'controlpass:request', (raw: unknown) => {
      const { channelId, requestId } = (raw ?? {}) as Record<string, unknown>;
      if (id(channelId) && id(requestId)) refuse(channelId, requestId, 'DISABLED');
    }));
    return;
  }

  // Channels where this connection may hold a request or a grant, so ordinary voice departures cost nothing.
  const touched = new Set<string>();
  const inRoom = (channelId: string): boolean => socket.rooms.has(`voice:${channelId}`);

  const sendEnded = (to: string, channelId: string, grantId: string, reason: EndReason): void => {
    io.to(to).emit('controlpass:ended', { channelId, grantId, reason });
  };

  /** Removes everything this connection holds in the channel and tells the other side. */
  async function endHere(channelId: string): Promise<void> {
    if (!touched.has(channelId)) return;
    try {
      const gone = await mutate(channelId, (record) => {
        const mine = record.grants.filter(g => g.hostSocketId === socket.id || g.viewerSocketId === socket.id);
        record.grants = record.grants.filter(g => !mine.includes(g));
        record.requests = record.requests.filter(r => r.viewerSocketId !== socket.id);
        return mine;
      });
      touched.delete(channelId);
      for (const g of gone) sendEnded(g.hostSocketId === socket.id ? g.viewerSocketId : g.hostSocketId, channelId, g.grantId, 'left');
    } catch (err) {
      // Leaving voice must still complete. The record expires on its own, and the host's gate ends the grant locally
      // when the peer disconnects.
      logger.warn({ event: 'controlpass.cleanup_failed', channelId, err }, '[controlpass] cleanup after voice departure failed');
    }
  }
  // Called through activityDetach.ts by every P2P and SFU voice departure.
  socket.leaveControllerPassForChannel = endHere;
  socket.on('disconnect', isolateSocketHandler(socket, 'disconnect', async () => {
    for (const channelId of [...touched]) await endHere(channelId);
  }));

  /** The payload with its channel, only while this connection is in that voice room. */
  function parse(raw: unknown): { channelId: string; body: Record<string, unknown> } | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const body = raw as Record<string, unknown>;
    return id(body.channelId) && inRoom(body.channelId) ? { channelId: body.channelId, body } : null;
  }
  const peersIn = (channelId: string): Promise<RoomPeer[]> => io.in(`voice:${channelId}`).fetchSockets();

  // Viewer → host: "may I control your game?" The host sees the authenticated viewer id.
  socket.on('controlpass:request', isolateSocketHandler(socket, 'controlpass:request', async (raw: unknown) => {
    const at = parse(raw);
    if (!at) return;
    const { channelId } = at;
    const { hostUserId, requestId } = at.body;
    if (!id(hostUserId) || !id(requestId)) return;
    if (hostUserId === user._id) { refuse(channelId, requestId, 'SELF'); return; }
    const hosts = (await peersIn(channelId)).filter(p => p.rooms.has(`user:${hostUserId}`));
    if (!hosts.length) { refuse(channelId, requestId, 'HOST_NOT_IN_ROOM'); return; }
    touched.add(channelId);
    const code = await mutate(channelId, (record, now) => {
      if (record.grants.some(g => g.hostUserId === hostUserId)) return 'HOST_BUSY';
      if (record.grants.some(g => g.viewerUserId === user._id)) return 'ALREADY_CONTROLLING';
      // One live request per connection; a new one replaces it.
      record.requests = record.requests.filter(r => r.viewerSocketId !== socket.id);
      record.requests.push({ requestId, viewerSocketId: socket.id, viewerUserId: user._id, hostUserId, expiresAt: now + REQUEST_TTL_MS });
      return null;
    });
    // A departure during the await ran its cleanup before this write: undo it.
    if (!inRoom(channelId)) { touched.add(channelId); await endHere(channelId); return; }
    if (code) { refuse(channelId, requestId, code); return; }
    for (const host of hosts) {
      io.to(host.id).emit('controlpass:requested', { channelId, requestId, viewerUserId: user._id, viewerSocketId: socket.id });
    }
  }));

  // Host → viewer: the host's session issued this grant after an explicit approval.
  socket.on('controlpass:grant', isolateSocketHandler(socket, 'controlpass:grant', async (raw: unknown) => {
    const at = parse(raw);
    if (!at) return;
    const { channelId } = at;
    const { requestId, viewerSocketId, grantId, ttlMs } = at.body;
    if (!id(requestId) || !id(viewerSocketId) || !id(grantId)) return;
    if (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < MIN_GRANT_MS || ttlMs > MAX_GRANT_MS) {
      refuse(channelId, requestId, 'BAD_LIFETIME');
      return;
    }
    if (!(await peersIn(channelId)).some(p => p.id === viewerSocketId)) { refuse(channelId, requestId, 'VIEWER_NOT_IN_ROOM'); return; }
    touched.add(channelId);
    const code = await mutate(channelId, (record, now) => {
      const request = record.requests.find(r =>
        r.requestId === requestId && r.viewerSocketId === viewerSocketId && r.hostUserId === user._id);
      if (!request) return 'NO_REQUEST';
      if (record.grants.some(g => g.hostUserId === user._id)) return 'ALREADY_GRANTED';
      if (record.grants.some(g => g.viewerUserId === request.viewerUserId)) return 'VIEWER_BUSY';
      record.requests = record.requests.filter(r => r !== request);
      record.grants.push({ ...request, grantId, hostSocketId: socket.id, expiresAt: now + ttlMs });
      return null;
    });
    if (!inRoom(channelId)) { touched.add(channelId); await endHere(channelId); return; }
    // On a refusal the host's client must revoke its local grant: only a recorded grant is valid.
    if (code) { refuse(channelId, requestId, code); return; }
    socket.emit('controlpass:recorded', { channelId, requestId, grantId });
    io.to(viewerSocketId).emit('controlpass:granted', { channelId, requestId, grantId, hostUserId: user._id, hostSocketId: socket.id, ttlMs });
  }));

  socket.on('controlpass:reject', isolateSocketHandler(socket, 'controlpass:reject', async (raw: unknown) => {
    const at = parse(raw);
    if (!at) return;
    const { requestId, viewerSocketId } = at.body;
    if (!id(requestId) || !id(viewerSocketId)) return;
    const found = await mutate(at.channelId, (record) => {
      const request = record.requests.find(r =>
        r.requestId === requestId && r.viewerSocketId === viewerSocketId && r.hostUserId === user._id);
      record.requests = record.requests.filter(r => r !== request);
      return request !== undefined;
    });
    if (found) io.to(viewerSocketId).emit('controlpass:rejected', { channelId: at.channelId, requestId });
  }));

  // The host ends control ('revoked'), or the controller hands it back ('released'). The grant id is required, so a
  // late message can never end a newer grant.
  socket.on('controlpass:end', isolateSocketHandler(socket, 'controlpass:end', async (raw: unknown) => {
    const at = parse(raw);
    if (!at || !id(at.body.grantId)) return;
    const { grantId } = at.body;
    const ended = await mutate(at.channelId, (record) => {
      const mine = record.grants.find(g => g.grantId === grantId && (g.hostSocketId === socket.id || g.viewerSocketId === socket.id));
      record.grants = record.grants.filter(g => g !== mine);
      return mine;
    });
    if (!ended) return;
    const reason: EndReason = ended.hostSocketId === socket.id ? 'revoked' : 'released';
    for (const to of [ended.hostSocketId, ended.viewerSocketId]) sendEnded(to, at.channelId, grantId, reason);
  }));

  // Host → controller: paused or resumed. Display only; the host's gate enforces it.
  socket.on('controlpass:state', isolateSocketHandler(socket, 'controlpass:state', async (raw: unknown) => {
    const at = parse(raw);
    if (!at || typeof at.body.paused !== 'boolean') return;
    const grant = await mutate(at.channelId, record => record.grants.find(g => g.hostSocketId === socket.id));
    if (grant) io.to(grant.viewerSocketId).emit('controlpass:state', { channelId: at.channelId, grantId: grant.grantId, paused: at.body.paused });
  }));
}
